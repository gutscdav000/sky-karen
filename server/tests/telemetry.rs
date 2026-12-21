//! The traced adapters, wired as `setup.rs` wires them when tracing is on,
//! export to an in-memory exporter: one `/live` request with a browser's
//! `traceparent` continues the browser's trace, and the OpenSky poll it
//! waited for is its own trace, linked from the store read.

use std::future::Future;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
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
    PollSpans, TracedLiveData, TracedLiveFeed, TracedStatesSource, traced_router,
};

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
        .header("cf-connecting-ip", "203.0.113.7")
        .header(
            "traceparent",
            format!("00-{BROWSER_TRACE}-{BROWSER_SPAN}-01"),
        )
        .body(Body::empty())
        .unwrap();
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
        // Not an address: ignored, so the connection's address is used.
        .header("cf-connecting-ip", "not-an-ip")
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
