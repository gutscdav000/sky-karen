//! ADSB.lol client behavior against a mock server: key handling, gzip bodies,
//! status mapping and the daily request budget. Uses only the public API.

use std::io::Write;
use std::num::NonZeroU32;
use std::time::Duration;

use flate2::Compression;
use flate2::write::GzEncoder;
use sky_karen::adsblol::{ApiKey, Client, Error, Settings, TraceSpan};
use sky_karen::domain::Icao24;
use sky_karen::net::BaseUrl;
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const TRACE: &str = include_str!("fixtures/adsblol/trace_full.json");
const FULL_PATH: &str = "/1/trace/full/ad53ce";

fn aircraft() -> Icao24 {
    "ad53ce".parse().unwrap()
}

fn client(server: &MockServer, key: Option<&str>) -> Client {
    Client::new(Settings {
        api_key: key.map(|key| ApiKey::parse(key).unwrap()),
        api_base_url: Some(base_url(server)),
        ..Settings::default()
    })
    .unwrap()
}

fn base_url(server: &MockServer) -> BaseUrl {
    BaseUrl::parse(&server.uri()).unwrap()
}

/// The fixture as ADSB.lol sends it: gzip-encoded whatever the request asked.
fn gzipped_trace() -> ResponseTemplate {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(TRACE.as_bytes()).unwrap();
    ResponseTemplate::new(200)
        .insert_header("content-type", "application/json")
        .insert_header("content-encoding", "gzip")
        .set_body_bytes(encoder.finish().unwrap())
}

async fn respond(server: &MockServer, route: &str, response: ResponseTemplate) {
    Mock::given(method("GET"))
        .and(path(route))
        .respond_with(response)
        .mount(server)
        .await;
}

#[tokio::test]
async fn full_trace_sends_the_key_and_decodes_a_gzip_body() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path(FULL_PATH))
        .and(header("x-api-key", "test-key"))
        .respond_with(gzipped_trace())
        .expect(1)
        .mount(&server)
        .await;

    let trace = client(&server, Some("test-key"))
        .trace(aircraft(), TraceSpan::Full)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(trace.icao24, aircraft());
    assert_eq!(trace.points.len(), 8);
    assert_eq!(trace.legs().count(), 2);
}

#[tokio::test]
async fn recent_trace_uses_the_recent_path() {
    let server = MockServer::start().await;
    respond(&server, "/1/trace/recent/ad53ce", gzipped_trace()).await;

    let trace = client(&server, None)
        .trace(aircraft(), TraceSpan::Recent)
        .await
        .unwrap();
    assert!(trace.is_some());
}

#[tokio::test]
async fn without_a_key_no_key_header_is_sent() {
    let server = MockServer::start().await;
    respond(&server, FULL_PATH, gzipped_trace()).await;

    client(&server, None)
        .trace(aircraft(), TraceSpan::Full)
        .await
        .unwrap();
    let requests = server.received_requests().await.unwrap();
    assert_eq!(requests.len(), 1);
    assert!(!requests[0].headers.contains_key("x-api-key"));
}

#[tokio::test]
async fn not_found_means_no_trace() {
    let server = MockServer::start().await;
    respond(&server, FULL_PATH, ResponseTemplate::new(404)).await;

    let trace = client(&server, None)
        .trace(aircraft(), TraceSpan::Full)
        .await
        .unwrap();
    assert_eq!(trace, None);
}

#[tokio::test]
async fn a_rejected_key_is_reported_without_retrying() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(401).set_body_string("invalid api key"))
        .expect(1)
        .mount(&server)
        .await;

    let error = client(&server, Some("wrong"))
        .trace(aircraft(), TraceSpan::Full)
        .await
        .unwrap_err();
    assert!(matches!(error, Error::InvalidApiKey), "{error:?}");
}

#[tokio::test]
async fn quota_exceeded_reports_retry_after() {
    let server = MockServer::start().await;
    respond(
        &server,
        FULL_PATH,
        ResponseTemplate::new(429)
            .insert_header("Retry-After", "3600")
            .set_body_string("rate limit exceeded"),
    )
    .await;

    let error = client(&server, None)
        .trace(aircraft(), TraceSpan::Full)
        .await
        .unwrap_err();
    assert!(
        matches!(error, Error::RateLimited { retry_after: Some(d) } if d == Duration::from_secs(3600)),
        "{error:?}"
    );
}

#[tokio::test]
async fn quota_exceeded_without_retry_after_still_maps() {
    let server = MockServer::start().await;
    respond(&server, FULL_PATH, ResponseTemplate::new(429)).await;

    let error = client(&server, None)
        .trace(aircraft(), TraceSpan::Full)
        .await
        .unwrap_err();
    assert!(
        matches!(error, Error::RateLimited { retry_after: None }),
        "{error:?}"
    );
}

#[tokio::test]
async fn other_failures_keep_status_and_message() {
    let server = MockServer::start().await;
    respond(
        &server,
        FULL_PATH,
        ResponseTemplate::new(503).set_body_string("upstream unavailable"),
    )
    .await;

    let error = client(&server, None)
        .trace(aircraft(), TraceSpan::Full)
        .await
        .unwrap_err();
    assert!(
        matches!(&error, Error::Provider { status: 503, message } if message == "upstream unavailable"),
        "{error:?}"
    );
}

#[tokio::test]
async fn a_body_that_is_not_a_trace_is_a_decode_error() {
    let server = MockServer::start().await;
    respond(
        &server,
        FULL_PATH,
        ResponseTemplate::new(200).set_body_string("<html>maintenance</html>"),
    )
    .await;

    let error = client(&server, None)
        .trace(aircraft(), TraceSpan::Full)
        .await
        .unwrap_err();
    assert!(matches!(error, Error::Decode(_)), "{error:?}");
}

#[tokio::test]
async fn a_spent_budget_stops_requests_before_sending() {
    let server = MockServer::start().await;
    respond(&server, FULL_PATH, ResponseTemplate::new(404)).await;
    let client = Client::new(Settings {
        api_base_url: Some(base_url(&server)),
        daily_request_limit: NonZeroU32::new(2),
        ..Settings::default()
    })
    .unwrap();

    assert_eq!(client.remaining_requests(), 2);
    // A 404 still spends a request.
    client.trace(aircraft(), TraceSpan::Full).await.unwrap();
    client.trace(aircraft(), TraceSpan::Full).await.unwrap();
    assert_eq!(client.remaining_requests(), 0);

    let error = client.trace(aircraft(), TraceSpan::Full).await.unwrap_err();
    assert!(
        matches!(error, Error::BudgetExhausted { limit: 2, .. }),
        "{error:?}"
    );
    assert_eq!(server.received_requests().await.unwrap().len(), 2);
}

#[test]
fn default_budget_depends_on_the_key() {
    let keyless = Client::new(Settings::default()).unwrap();
    let keyed = Client::new(Settings {
        api_key: Some(ApiKey::parse("k").unwrap()),
        ..Settings::default()
    })
    .unwrap();
    assert_eq!(keyless.remaining_requests(), 500);
    assert_eq!(keyed.remaining_requests(), 1_000);
}

#[test]
fn the_key_never_appears_in_debug_output() {
    let key = ApiKey::parse("very-secret-key").unwrap();
    let settings = Settings {
        api_key: Some(key.clone()),
        ..Settings::default()
    };
    assert!(!format!("{settings:?}").contains("very-secret"));
    let client = Client::new(settings).unwrap();
    assert!(!format!("{key:?}").contains("very-secret"));
    assert!(!format!("{client:?}").contains("very-secret"));
}

#[test]
fn a_key_that_cannot_be_a_header_is_rejected() {
    assert!(ApiKey::parse("bad\nkey").is_err());
}
