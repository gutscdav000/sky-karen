//! The OTLP relay: the browser posts its spans here, and the server forwards
//! them to the OTLP endpoint with the credentials the browser never sees.
//!
//! It exists only while tracing is on. It accepts OTLP/HTTP trace exports,
//! protobuf or JSON, of at most [`MAX_BODY_BYTES`], from the page's own
//! origin, at most [`MAX_PER_MINUTE`] a minute. It does not read the spans.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use secrecy::ExposeSecret;
use url::Url;

use super::ExportSettings;

/// Where the browser posts its spans. Same origin as the API, outside the
/// versioned `/api/v1` contract. A neutral name on purpose: ad and tracker
/// blockers drop requests to paths like `/otel/` and `/v1/traces`.
pub const RELAY_PATH: &str = "/api/relay";

/// The largest export the relay accepts.
const MAX_BODY_BYTES: usize = 1024 * 1024;

/// Exports accepted per minute, from all browsers together. One traced tab
/// exports every few seconds.
const MAX_PER_MINUTE: u32 = 120;

/// How long one forwarded export may take.
const FORWARD_TIMEOUT: Duration = Duration::from_secs(10);

/// Forwards browser span exports to the OTLP endpoint.
#[derive(Debug)]
pub struct Relay {
    client: reqwest::Client,
    traces_url: String,
    /// Marked sensitive, so they never show in debug output.
    headers: HeaderMap,
    window: Mutex<(Instant, u32)>,
}

impl Relay {
    /// A relay to the endpoint and with the headers of `settings`. Headers
    /// whose name or value is not valid HTTP are left out.
    ///
    /// # Errors
    ///
    /// The `reqwest` error if the HTTP client cannot be built.
    pub fn new(settings: &ExportSettings) -> Result<Self, reqwest::Error> {
        let mut headers = HeaderMap::new();
        for (name, value) in &settings.headers {
            let (Ok(name), Ok(mut value)) = (
                HeaderName::try_from(name.as_str()),
                HeaderValue::try_from(value.expose_secret()),
            ) else {
                tracing::warn!(header = %name, "OTLP header is not valid HTTP; the relay leaves it out");
                continue;
            };
            value.set_sensitive(true);
            headers.insert(name, value);
        }
        Ok(Self {
            client: reqwest::Client::builder()
                .timeout(FORWARD_TIMEOUT)
                .build()?,
            traces_url: settings.traces_url(),
            headers,
            window: Mutex::new((Instant::now(), 0)),
        })
    }

    /// The relay's one route, [`RELAY_PATH`].
    pub fn routes(self: Arc<Self>) -> Router {
        Router::new()
            .route(RELAY_PATH, post(forward))
            .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
            .with_state(self)
    }

    /// Counts one export against the per-minute limit.
    fn admit(&self) -> bool {
        let mut window = self.window.lock().unwrap_or_else(PoisonError::into_inner);
        let now = Instant::now();
        if now.duration_since(window.0) >= Duration::from_mins(1) {
            *window = (now, 0);
        }
        window.1 += 1;
        window.1 <= MAX_PER_MINUTE
    }
}

async fn forward(State(relay): State<Arc<Relay>>, headers: HeaderMap, body: Bytes) -> Response {
    if !same_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(content_type) = headers
        .get(header::CONTENT_TYPE)
        .filter(|value| is_otlp(value))
        .cloned()
    else {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    };
    if !relay.admit() {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let sent = relay
        .client
        .post(&relay.traces_url)
        .headers(relay.headers.clone())
        .header(header::CONTENT_TYPE, content_type)
        .body(body)
        .send()
        .await;
    match sent {
        Ok(upstream) => {
            let status = upstream.status();
            if !status.is_success() {
                tracing::warn!(%status, "OTLP endpoint rejected a browser span export");
            }
            let content_type = upstream.headers().get(header::CONTENT_TYPE).cloned();
            let body = upstream.bytes().await.unwrap_or_default();
            let mut response = (status, body).into_response();
            if let Some(content_type) = content_type {
                response
                    .headers_mut()
                    .insert(header::CONTENT_TYPE, content_type);
            }
            response
        }
        Err(error) => {
            // Without the URL: it is not secret, but the error is enough.
            tracing::warn!(error = %error.without_url(), "could not forward browser spans");
            StatusCode::BAD_GATEWAY.into_response()
        }
    }
}

/// OTLP/HTTP's two encodings.
fn is_otlp(content_type: &HeaderValue) -> bool {
    let essence = content_type
        .to_str()
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim();
    essence.eq_ignore_ascii_case("application/x-protobuf")
        || essence.eq_ignore_ascii_case("application/json")
}

/// Whether the post comes from the page itself, so another site cannot post
/// through the relay. A browser says so in `Sec-Fetch-Site`, which a page
/// cannot set, and which stays `same-origin` behind a dev proxy that rewrites
/// `Host`. Without it (an older browser), `Origin` must be this server's own
/// `Host`. A request with neither is not from a cross-site page and passes.
fn same_origin(headers: &HeaderMap) -> bool {
    if let Some(site) = headers.get("sec-fetch-site") {
        return site.as_bytes().eq_ignore_ascii_case(b"same-origin");
    }
    let Some(origin) = headers.get(header::ORIGIN) else {
        return true;
    };
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok());
    let origin_host = origin
        .to_str()
        .ok()
        .and_then(|o| Url::parse(o).ok())
        .and_then(|url| {
            let host = url.host_str()?.to_owned();
            Some(match url.port() {
                Some(port) => format!("{host}:{port}"),
                None => host,
            })
        });
    matches!((origin_host, host), (Some(o), Some(h)) if o.eq_ignore_ascii_case(h))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(HeaderName, &str)]) -> HeaderMap {
        pairs
            .iter()
            .map(|(name, value)| (name.clone(), HeaderValue::from_str(value).unwrap()))
            .collect()
    }

    #[test]
    fn only_the_page_origin_may_post() {
        // Neither `Sec-Fetch-Site` nor `Origin`: not a browser's post.
        assert!(!same_origin(&headers(&[(header::HOST, "localhost:5173")])));
        assert!(same_origin(&headers(&[
            (header::HOST, "localhost:5173"),
            (header::ORIGIN, "http://localhost:5173"),
        ])));
        assert!(!same_origin(&headers(&[
            (header::HOST, "localhost:5173"),
            (header::ORIGIN, "https://evil.example"),
        ])));
        assert!(!same_origin(&headers(&[(
            header::ORIGIN,
            "http://localhost:5173"
        )])));
    }

    #[test]
    fn sec_fetch_site_decides_when_the_browser_sends_it() {
        let site = HeaderName::from_static("sec-fetch-site");
        // Behind the Vite proxy: Host is the server's, Origin the page's.
        assert!(same_origin(&headers(&[
            (header::HOST, "127.0.0.1:8080"),
            (header::ORIGIN, "http://localhost:5173"),
            (site.clone(), "same-origin"),
        ])));
        for other in ["same-site", "cross-site", "none"] {
            assert!(!same_origin(&headers(&[
                (header::HOST, "localhost:5173"),
                (header::ORIGIN, "http://localhost:5173"),
                (site.clone(), other),
            ])));
        }
    }

    #[test]
    fn only_otlp_bodies_pass() {
        let accepts = |value: &str| is_otlp(&HeaderValue::from_str(value).unwrap());
        assert!(accepts("application/x-protobuf"));
        assert!(accepts("application/json; charset=utf-8"));
        assert!(!accepts("text/plain"));
    }

    #[test]
    fn the_rate_limit_counts_every_export() {
        let relay = Relay::new(&ExportSettings {
            endpoint: Url::parse("http://127.0.0.1:1/otlp").unwrap(),
            headers: vec![("Authorization".into(), "Basic x".to_owned().into())],
            sample_ratio: 1.0,
        })
        .unwrap();
        assert!((0..MAX_PER_MINUTE).all(|_| relay.admit()));
        assert!(!relay.admit());
        assert!(
            format!("{:?}", relay.headers).contains("Sensitive"),
            "{:?}",
            relay.headers
        );
    }
}
