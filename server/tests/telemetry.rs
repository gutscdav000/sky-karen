//! The traced adapters, wired as `setup.rs` wires them when tracing is on,
//! export to an in-memory exporter: one `/live` request with a browser's
//! `traceparent` continues the browser's trace, and the OpenSky poll it
//! waited for is its own trace, linked from the store read.
//!
//! The span relay, against a Wiremock OTLP endpoint: who may post, how much,
//! and that a refused post's body is never read.

use std::future::Future;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode};
use http_body_util::{BodyExt, Full};
use jiff::Timestamp;
use opentelemetry::trace::{SpanId, TraceId, TracerProvider as _};
use opentelemetry::{KeyValue, Value};
use opentelemetry_sdk::trace::{InMemorySpanExporter, SdkTracerProvider, SpanData};
use tower::ServiceExt;
use tracing_subscriber::layer::SubscriberExt;

use sky_karen::api::{self, AppState, BuildInfo, NotStarted};
use sky_karen::domain::{AircraftState, Icao24, Latitude, Longitude, Position, Snapshot};
use sky_karen::live::governor::Poll;
use sky_karen::live::{LiveConfig, LiveService, StatesSource};
use sky_karen::opensky;
use sky_karen::telemetry::{
    ExportSettings, PollSpans, RELAY_PATH, Relay, TracedLiveData, TracedLiveFeed,
    TracedStatesSource, traced_router,
};
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const BROWSER_TRACE: &str = "0af7651916cd43dd8448eb211c80319c";
const BROWSER_SPAN: &str = "b7ad6b7169203331";

/// One fresh aircraft, at once.
struct OneAircraft;

impl StatesSource for OneAircraft {
    fn states(
        &self,
        _poll: &Poll,
    ) -> impl Future<Output = Result<Snapshot, opensky::Error>> + Send {
        let time = Timestamp::now();
        async move {
            Ok(Snapshot {
                time,
                states: vec![AircraftState {
                    icao24: Icao24::new(0x003c_6444).unwrap(),
                    callsign: None,
                    origin_country: None,
                    last_position_at: Some(time),
                    last_contact_at: time,
                    position: Some(Position {
                        latitude: Latitude::from_degrees(50.0).unwrap(),
                        longitude: Longitude::from_degrees(8.6).unwrap(),
                    }),
                    barometric_altitude: None,
                    geometric_altitude: None,
                    on_ground: false,
                    ground_speed: None,
                    true_track: None,
                    vertical_rate: None,
                    squawk: None,
                    special_purpose_indicator: false,
                    position_source: None,
                    category: None,
                }],
            })
        }
    }

    fn remaining_credits(&self) -> Option<u32> {
        Some(3996)
    }
}

fn named<'a>(spans: &'a [SpanData], name: &str) -> &'a SpanData {
    spans
        .iter()
        .find(|span| span.name == name)
        .unwrap_or_else(|| panic!("no span {name} in {:?}", names(spans)))
}

fn names(spans: &[SpanData]) -> Vec<&str> {
    spans.iter().map(|span| span.name.as_ref()).collect()
}

fn attribute<'a>(span: &'a SpanData, key: &str) -> Option<&'a Value> {
    span.attributes
        .iter()
        .find(|kv: &&KeyValue| kv.key.as_str() == key)
        .map(|kv| &kv.value)
}

#[tokio::test]
async fn a_live_request_continues_the_browser_trace_and_links_its_poll() {
    let exporter = InMemorySpanExporter::default();
    let provider = SdkTracerProvider::builder()
        .with_simple_exporter(exporter.clone())
        .build();
    let subscriber = tracing_subscriber::registry()
        .with(tracing_opentelemetry::layer().with_tracer(provider.tracer("test")));
    let _default = tracing::subscriber::set_default(subscriber);

    let spans = Arc::new(PollSpans::default());
    let source = TracedStatesSource::new(OneAircraft, Arc::clone(&spans));
    let service = Arc::new(
        LiveService::new(source, LiveConfig::default(), 7)
            .unwrap()
            .map_data(|inner| TracedLiveData::new(inner, Arc::clone(&spans))),
    );
    let polling = service.spawn();
    let feed = Arc::new(TracedLiveFeed::new(service.clone(), spans));
    let app = traced_router(api::routes(
        AppState::new(Arc::new(NotStarted), BuildInfo::from_crate()).with_live(feed),
    ));

    let request = Request::get("/api/v1/live")
        .header("x-viewer-id", "viewer-1")
        .header(
            "traceparent",
            format!("00-{BROWSER_TRACE}-{BROWSER_SPAN}-01"),
        )
        .body(Body::empty())
        .unwrap();
    let request = from_visitor("203.0.113.7", request);
    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    response.into_body().collect().await.unwrap();
    polling.abort();
    provider.force_flush().unwrap();
    let spans = exporter.get_finished_spans().unwrap();

    // The request continues the browser's trace, under the browser's span.
    let http = named(&spans, "GET /api/v1/live");
    assert_eq!(
        http.span_context.trace_id(),
        TraceId::from_hex(BROWSER_TRACE).unwrap()
    );
    assert_eq!(http.parent_span_id, SpanId::from_hex(BROWSER_SPAN).unwrap());
    assert_eq!(
        attribute(http, "http.response.status_code"),
        Some(&Value::I64(200))
    );
    assert_eq!(attribute(http, "live.full"), Some(&Value::Bool(true)));
    // The visitor's address, as Cloudflare names it.
    assert_eq!(
        attribute(http, "client.address"),
        Some(&Value::String("203.0.113.7".into()))
    );

    // The store reads are its children.
    let read = named(&spans, "store.read");
    assert_eq!(read.parent_span_id, http.span_context.span_id());
    assert_eq!(attribute(read, "epoch"), Some(&Value::I64(1)));

    // The poll is its own trace: live.poll, then the request and the ingest.
    let poll = named(&spans, "live.poll");
    assert_ne!(poll.span_context.trace_id(), http.span_context.trace_id());
    assert_eq!(
        attribute(poll, "lane"),
        Some(&Value::String("overview".into()))
    );
    for child in ["opensky.states", "store.ingest"] {
        let child = named(&spans, child);
        assert_eq!(child.parent_span_id, poll.span_context.span_id());
    }
    assert_eq!(
        attribute(named(&spans, "opensky.states"), "rows"),
        Some(&Value::I64(1))
    );

    // The read links to the poll that made the epoch it read.
    assert!(
        read.links
            .iter()
            .any(|link| link.span_context.span_id() == poll.span_context.span_id()),
        "store.read has no link to live.poll: {:?}",
        read.links
    );
}

#[tokio::test]
async fn without_a_traceparent_a_request_starts_its_own_trace() {
    let exporter = InMemorySpanExporter::default();
    let provider = SdkTracerProvider::builder()
        .with_simple_exporter(exporter.clone())
        .build();
    let subscriber = tracing_subscriber::registry()
        .with(tracing_opentelemetry::layer().with_tracer(provider.tracer("test")));
    let _default = tracing::subscriber::set_default(subscriber);
    let app = traced_router(api::routes(AppState::new(
        Arc::new(NotStarted),
        BuildInfo::from_crate(),
    )));

    let mut request = Request::get("/api/v1/status")
        // Not through the local proxy: ignored, the connection's counts.
        .header("cf-connecting-ip", "203.0.113.7")
        .body(Body::empty())
        .unwrap();
    request
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([192, 0, 2, 1], 5000))));
    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    // The request span ends with the body.
    response.into_body().collect().await.unwrap();
    provider.force_flush().unwrap();
    let spans = exporter.get_finished_spans().unwrap();

    let http = named(&spans, "GET /api/v1/status");
    assert_eq!(http.parent_span_id, SpanId::INVALID);
    assert!(http.span_context.is_valid());
    assert_eq!(
        attribute(http, "client.address"),
        Some(&Value::String("192.0.2.1".into()))
    );
}

/// An OTLP endpoint that accepts every export, and a relay to it.
async fn relay_to_stub() -> (MockServer, Router) {
    let otlp = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/otlp/v1/traces"))
        .respond_with(ResponseTemplate::new(200))
        .mount(&otlp)
        .await;
    let relay = Relay::new(&ExportSettings {
        endpoint: format!("{}/otlp", otlp.uri()).parse().unwrap(),
        headers: vec![("Authorization".into(), "Basic stub".to_owned().into())],
        sample_ratio: 1.0,
    })
    .unwrap();
    (otlp, Arc::new(relay).routes())
}

/// A span export to `Host: sky.example` with these extra headers.
fn export(headers: &[(&str, &str)], body: Body) -> Request<Body> {
    let mut request = Request::post(RELAY_PATH)
        .header("host", "sky.example")
        .header("content-type", "application/json");
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    request.body(body).unwrap()
}

/// `request` from the visitor at `ip`, as Cloudflare and then Caddy on this
/// machine pass it on.
fn from_visitor(ip: &str, mut request: Request<Body>) -> Request<Body> {
    let headers = request.headers_mut();
    headers.insert("cf-connecting-ip", ip.parse().unwrap());
    headers.insert("x-forwarded-for", "173.245.48.9".parse().unwrap());
    request
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 5000))));
    request
}

/// The page's own export, for the visitor at `ip`.
fn export_from(ip: &str) -> Request<Body> {
    let headers = [("sec-fetch-site", "same-origin")];
    from_visitor(ip, export(&headers, Body::from("{}")))
}

async fn status(relay: &Router, request: Request<Body>) -> StatusCode {
    relay.clone().oneshot(request).await.unwrap().status()
}

async fn forwarded(otlp: &MockServer) -> usize {
    otlp.received_requests().await.unwrap().len()
}

/// A body that records whether anyone read it.
fn watched_body(bytes: &'static [u8]) -> (Body, Arc<AtomicBool>) {
    let read = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&read);
    let body = Full::new(Bytes::from_static(bytes)).map_frame(move |frame| {
        flag.store(true, Ordering::SeqCst);
        frame
    });
    (Body::new(body), read)
}

/// Posts from fresh addresses until the relay answers 429; how many it took.
async fn posts_until_refused(relay: &Router, address: impl Fn(u32) -> String) -> u32 {
    for sent in 0..1000 {
        if status(relay, export_from(&address(sent))).await == StatusCode::TOO_MANY_REQUESTS {
            return sent;
        }
    }
    panic!("the relay never answered 429");
}

#[tokio::test]
async fn the_relay_refuses_a_post_with_neither_origin_header() {
    let (otlp, relay) = relay_to_stub().await;
    // curl, a script: no `Sec-Fetch-Site`, no `Origin`.
    let request = export(&[], Body::from("{}"));
    assert_eq!(status(&relay, request).await, StatusCode::FORBIDDEN);
    assert_eq!(forwarded(&otlp).await, 0);
}

#[tokio::test]
async fn the_relay_forwards_the_page_own_posts() {
    let (otlp, relay) = relay_to_stub().await;
    let modern = export(&[("sec-fetch-site", "same-origin")], Body::from("{}"));
    assert_eq!(status(&relay, modern).await, StatusCode::OK);
    // A browser without `Sec-Fetch-Site`: `Origin` is this server's `Host`.
    let older = export(&[("origin", "https://sky.example")], Body::from("{}"));
    assert_eq!(status(&relay, older).await, StatusCode::OK);
    assert_eq!(forwarded(&otlp).await, 2);
}

#[tokio::test]
async fn the_relay_refuses_posts_from_another_site() {
    let (otlp, relay) = relay_to_stub().await;
    for headers in [
        [("sec-fetch-site", "cross-site")].as_slice(),
        &[("sec-fetch-site", "same-site")],
        &[("origin", "https://evil.example")],
        &[("origin", "null")],
        &[
            ("origin", "https://sky.example"),
            ("sec-fetch-site", "cross-site"),
        ],
    ] {
        let request = export(headers, Body::from("{}"));
        assert_eq!(
            status(&relay, request).await,
            StatusCode::FORBIDDEN,
            "{headers:?}"
        );
    }
    assert_eq!(forwarded(&otlp).await, 0);
}

#[tokio::test]
async fn one_client_at_its_limit_does_not_block_another() {
    let (otlp, relay) = relay_to_stub().await;
    let accepted = posts_until_refused(&relay, |_| "203.0.113.7".to_owned()).await;
    assert!(accepted > 0);
    // The first client stays refused; a second one is served.
    assert_eq!(
        status(&relay, export_from("203.0.113.7")).await,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        status(&relay, export_from("198.51.100.9")).await,
        StatusCode::OK
    );
    assert_eq!(
        forwarded(&otlp).await,
        usize::try_from(accepted).unwrap() + 1
    );
}

#[tokio::test]
async fn many_clients_together_stay_under_the_global_ceiling() {
    let (otlp, relay) = relay_to_stub().await;
    // Every post from a new address: no client is near its own limit.
    let accepted = posts_until_refused(&relay, |n| format!("10.1.{}.{}", n / 250, n % 250)).await;
    assert_eq!(
        status(&relay, export_from("198.51.100.9")).await,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(forwarded(&otlp).await, usize::try_from(accepted).unwrap());
}

#[tokio::test]
async fn a_refused_post_is_answered_without_reading_its_body() {
    let (otlp, relay) = relay_to_stub().await;

    let (body, read) = watched_body(b"{}");
    let cross_site = export(&[("sec-fetch-site", "cross-site")], body);
    assert_eq!(status(&relay, cross_site).await, StatusCode::FORBIDDEN);
    assert!(!read.load(Ordering::SeqCst), "a cross-site body was read");

    let accepted = posts_until_refused(&relay, |_| "203.0.113.7".to_owned()).await;
    let (body, read) = watched_body(b"{}");
    let over_limit = export(&[("sec-fetch-site", "same-origin")], body);
    let over_limit = from_visitor("203.0.113.7", over_limit);
    assert_eq!(
        status(&relay, over_limit).await,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert!(!read.load(Ordering::SeqCst), "an over-limit body was read");
    assert_eq!(forwarded(&otlp).await, usize::try_from(accepted).unwrap());
}

#[tokio::test]
async fn the_relay_refuses_a_body_over_its_cap() {
    let (otlp, relay) = relay_to_stub().await;
    // One byte over 1 MiB, with and without a declared length.
    let too_large = vec![b' '; 1024 * 1024 + 1];
    let declared = export(
        &[
            ("sec-fetch-site", "same-origin"),
            ("content-length", "1048577"),
        ],
        Body::from(too_large.clone()),
    );
    assert_eq!(
        status(&relay, declared).await,
        StatusCode::PAYLOAD_TOO_LARGE
    );
    let undeclared = export(
        &[("sec-fetch-site", "same-origin")],
        Body::new(Full::new(Bytes::from(too_large)).map_frame(|frame| frame)),
    );
    assert_eq!(
        status(&relay, undeclared).await,
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert_eq!(forwarded(&otlp).await, 0);
}
