//! The OTLP relay: the browser posts its spans here, and the server forwards
//! them to the OTLP endpoint with the credentials the browser never sees.
//!
//! It exists only while tracing is on. It accepts OTLP/HTTP trace exports,
//! protobuf or JSON, of at most [`MAX_BODY_BYTES`], from the page's own
//! origin, at most [`MAX_PER_CLIENT_PER_MINUTE`] a minute from one client
//! address and [`MAX_PER_MINUTE`] a minute in total. It decides all of that
//! from the headers, before it reads the body. It does not read the spans.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::to_bytes;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use secrecy::ExposeSecret;
use url::Url;

use super::ExportSettings;
use super::http::client_address;

/// Where the browser posts its spans. Same origin as the API, outside the
/// versioned `/api/v1` contract. A neutral name on purpose: ad and tracker
/// blockers drop requests to paths like `/otel/` and `/v1/traces`.
pub const RELAY_PATH: &str = "/api/relay";

/// The largest export the relay accepts.
const MAX_BODY_BYTES: usize = 1024 * 1024;

/// Exports accepted per minute from one client address. One traced tab
/// exports every five seconds, so twelve a minute.
const MAX_PER_CLIENT_PER_MINUTE: u32 = 30;

/// Exports accepted per minute, from all clients together: what the OTLP
/// endpoint gets at most, however many addresses post.
const MAX_PER_MINUTE: u32 = 120;

/// Client addresses counted at once. One more evicts the address whose
/// minute began first, so the table cannot grow without limit.
const MAX_CLIENTS: usize = 1024;

/// The span the limits count over.
const WINDOW: Duration = Duration::from_mins(1);

/// How long one forwarded export may take.
const FORWARD_TIMEOUT: Duration = Duration::from_secs(10);

/// Forwards browser span exports to the OTLP endpoint.
#[derive(Debug)]
pub struct Relay {
    client: reqwest::Client,
    traces_url: String,
    /// Marked sensitive, so they never show in debug output.
    headers: HeaderMap,
    limiter: Mutex<Limiter>,
}

/// The exports counted since `started`, for at most [`WINDOW`].
#[derive(Debug)]
struct Counted {
    started: Instant,
    count: u32,
}

impl Counted {
    fn new(now: Instant) -> Self {
        Self {
            started: now,
            count: 0,
        }
    }

    /// Counts one export if that keeps the window within `limit`.
    fn admit(&mut self, now: Instant, limit: u32) -> bool {
        if now.duration_since(self.started) >= WINDOW {
            *self = Self::new(now);
        }
        let admitted = self.count < limit;
        if admitted {
            self.count += 1;
        }
        admitted
    }
}

/// The relay's two limits: per client address, and for all together.
#[derive(Debug)]
struct Limiter {
    all: Counted,
    /// At most [`MAX_CLIENTS`]. `None` is every request without an address.
    clients: HashMap<Option<IpAddr>, Counted>,
}

impl Limiter {
    fn new(now: Instant) -> Self {
        Self {
            all: Counted::new(now),
            clients: HashMap::new(),
        }
    }

    /// Counts one export from `client`, unless the client or all clients
    /// together are at their limit.
    fn admit(&mut self, client: Option<IpAddr>, now: Instant) -> bool {
        if self.clients.len() >= MAX_CLIENTS && !self.clients.contains_key(&client) {
            let oldest = self
                .clients
                .iter()
                .min_by_key(|(_, counted)| counted.started)
                .map(|(address, _)| *address);
            if let Some(oldest) = oldest {
                self.clients.remove(&oldest);
            }
        }
        self.clients
            .entry(client)
            .or_insert_with(|| Counted::new(now))
            .admit(now, MAX_PER_CLIENT_PER_MINUTE)
            && self.all.admit(now, MAX_PER_MINUTE)
    }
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
            limiter: Mutex::new(Limiter::new(Instant::now())),
        })
    }

    /// The relay's one route, [`RELAY_PATH`].
    pub fn routes(self: Arc<Self>) -> Router {
        Router::new()
            .route(RELAY_PATH, post(forward))
            .with_state(self)
    }

    /// Counts one export from `client` against the per-minute limits.
    fn admit(&self, client: Option<IpAddr>) -> bool {
        self.limiter
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .admit(client, Instant::now())
    }
}

/// Refuses from the headers alone, and only then reads the body: a refused
/// post costs the server no more than its headers.
async fn forward(State(relay): State<Arc<Relay>>, request: Request) -> Response {
    let headers = request.headers();
    if !same_origin(headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(content_type) = headers
        .get(header::CONTENT_TYPE)
        .filter(|value| is_otlp(value))
        .cloned()
    else {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    };
    let declared_bytes = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok());
    if declared_bytes.is_some_and(|bytes| bytes > MAX_BODY_BYTES) {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let peer = request.extensions().get::<ConnectInfo<SocketAddr>>();
    if !relay.admit(client_address(headers, peer)) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    // Fails when the body is over the cap whatever it declared, or when the
    // client went away, and then nobody reads the answer.
    let Ok(body) = to_bytes(request.into_body(), MAX_BODY_BYTES).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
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
/// `Host`. A browser sends `Origin` with every `POST` a page makes, so a
/// request with neither header is not the page (curl, a script) and fails.
fn same_origin(headers: &HeaderMap) -> bool {
    if let Some(site) = headers.get("sec-fetch-site") {
        return site.as_bytes().eq_ignore_ascii_case(b"same-origin");
    }
    let Some(origin) = headers.get(header::ORIGIN) else {
        return false;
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

    fn address(n: u32) -> IpAddr {
        IpAddr::from(n.to_be_bytes())
    }

    #[test]
    fn each_client_has_its_own_limit() {
        let now = Instant::now();
        let mut limiter = Limiter::new(now);
        assert!((0..MAX_PER_CLIENT_PER_MINUTE).all(|_| limiter.admit(Some(address(1)), now)));
        assert!(!limiter.admit(Some(address(1)), now));
        // Another client, and the requests without an address, still pass.
        assert!(limiter.admit(Some(address(2)), now));
        assert!(limiter.admit(None, now));
        // A minute later the first client passes again.
        assert!(!limiter.admit(Some(address(1)), now + Duration::from_secs(59)));
        assert!(limiter.admit(Some(address(1)), now + WINDOW));
    }

    #[test]
    fn all_clients_together_stay_under_the_global_limit() {
        let now = Instant::now();
        let mut limiter = Limiter::new(now);
        assert!((0..MAX_PER_MINUTE).all(|n| limiter.admit(Some(address(n)), now)));
        assert!(!limiter.admit(Some(address(MAX_PER_MINUTE)), now));
        assert!(limiter.admit(Some(address(MAX_PER_MINUTE)), now + WINDOW));
    }

    #[test]
    fn the_client_table_stays_within_its_cap() {
        let start = Instant::now();
        let mut limiter = Limiter::new(start);
        let clients = u32::try_from(MAX_CLIENTS).unwrap();
        for n in 0..clients + 100 {
            limiter.admit(Some(address(n)), start + Duration::from_millis(n.into()));
            assert!(limiter.clients.len() <= MAX_CLIENTS);
        }
        assert_eq!(limiter.clients.len(), MAX_CLIENTS);
        // The addresses whose minute began first made room for the last.
        assert!(!limiter.clients.contains_key(&Some(address(0))));
        assert!(limiter.clients.contains_key(&Some(address(100))));
        assert!(limiter.clients.contains_key(&Some(address(clients + 99))));
    }

    #[test]
    fn the_secret_headers_stay_out_of_debug_output() {
        let relay = Relay::new(&ExportSettings {
            endpoint: Url::parse("http://127.0.0.1:1/otlp").unwrap(),
            headers: vec![("Authorization".into(), "Basic x".to_owned().into())],
            sample_ratio: 1.0,
        })
        .unwrap();
        assert!(
            format!("{:?}", relay.headers).contains("Sensitive"),
            "{:?}",
            relay.headers
        );
    }
}
