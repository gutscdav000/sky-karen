//! `GET /api/v1/aircraft/{icao24}/trace` against a mock ADSB.lol: the
//! response shape (validated against `contracts/api-v1.openapi.yaml`), the
//! cache, `fetched_at`, the stale paths with their `stale_reason`, the error
//! paths, the ADSB.lol entry in `/status`, and the live tail appended from
//! a fake live trail.
//!
//! The router is called in memory. The contract lives outside `server/`;
//! the hermetic Nix test build only sees `server/`, so the schema checks
//! skip there with a notice, as in `api_contract.rs`.

use std::num::{NonZeroU32, NonZeroUsize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use jiff::Timestamp;
use serde_json::{Value, json};
use tower::ServiceExt;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

use sky_karen::adsblol::{Client, Settings};
use sky_karen::api::{self, AppState, BuildInfo, LiveTrail, NotStarted, TraceCacheSettings};
use sky_karen::domain::{Heading, Icao24, Latitude, Longitude, Meters, MetersPerSecond, Position};
use sky_karen::live::{Sample, TrailPoint};
use sky_karen::net::BaseUrl;

const TWO_LEGS: &str = include_str!("fixtures/adsblol/trace_two_legs.json");
/// The fixture's first point; the others are offsets from it.
const FIXTURE_BASE: i64 = 1_797_391_805;
const UPSTREAM: &str = "/1/trace/full/3c6444";
const ENDPOINT: &str = "/api/v1/aircraft/3c6444/trace";

// ---- Contract ------------------------------------------------------------------

fn contracts_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../contracts")
}

/// The contract as JSON, or `None` (with a notice) if it is not present.
fn contract() -> Option<Value> {
    let path = contracts_dir().join("api-v1.openapi.yaml");
    let Ok(text) = std::fs::read_to_string(&path) else {
        eprintln!("skipping: contract not found at {}", path.display());
        return None;
    };
    Some(serde_norway::from_str(&text).expect("contract is valid YAML"))
}

/// Panics unless `instance` is a valid `components.schemas.<name>`.
fn assert_valid(name: &str, instance: &Value) {
    let Some(contract) = contract() else { return };
    let mut root = contract.as_object().expect("contract is a mapping").clone();
    root.insert(
        "$schema".into(),
        json!("https://json-schema.org/draft/2020-12/schema"),
    );
    root.insert("$ref".into(), json!(format!("#/components/schemas/{name}")));
    let validator = jsonschema::validator_for(&Value::Object(root)).expect("schema compiles");
    let errors: Vec<String> = validator
        .iter_errors(instance)
        .map(|e| format!("{} at {}", e, e.instance_path()))
        .collect();
    assert!(
        errors.is_empty(),
        "{instance} is not a valid {name}: {errors:#?}"
    );
}

/// The leg rules the schema cannot express, as `contracts/scripts` checks
/// them for the fixtures.
fn assert_leg_invariants(body: &Value) {
    let server_time = body["server_time"].as_f64().unwrap();
    let legs = body["legs"].as_array().unwrap();
    let mut previous_end = i64::MIN;
    for (i, leg) in legs.iter().enumerate() {
        let t: Vec<i64> = leg["t"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect();
        for column in ["lat", "lon", "alt", "gs", "trk", "gnd"] {
            assert_eq!(leg[column].as_array().unwrap().len(), t.len(), "{column}");
        }
        assert!(t.windows(2).all(|w| w[0] < w[1]), "t increases: {t:?}");
        assert_eq!(leg["start"], t[0]);
        assert_eq!(leg["end"], t[t.len() - 1]);
        assert!(t[0] > previous_end, "legs do not overlap");
        previous_end = t[t.len() - 1];
        #[allow(clippy::cast_precision_loss)]
        let ongoing = i + 1 == legs.len() && server_time - previous_end as f64 <= 900.0;
        assert_eq!(leg["ongoing"], ongoing);
    }
}

// ---- Setup -----------------------------------------------------------------------

fn client(server: &MockServer, daily_limit: u32) -> Client {
    Client::new(Settings {
        api_base_url: Some(BaseUrl::parse(&server.uri()).unwrap()),
        daily_request_limit: NonZeroU32::new(daily_limit),
        ..Settings::default()
    })
    .unwrap()
}

fn app(client: Client, cache: TraceCacheSettings) -> axum::Router {
    api::router(
        AppState::new(Arc::new(NotStarted), BuildInfo::from_crate()).with_trace(client, cache),
    )
}

/// A live trail with fixed points, as the live service would keep them.
struct FakeTrail(Vec<TrailPoint>);

impl LiveTrail for FakeTrail {
    fn trail_after(&self, _icao24: Icao24, after: Timestamp) -> Vec<TrailPoint> {
        self.0
            .iter()
            .filter(|p| p.time_second() > after.as_second())
            .copied()
            .collect()
    }
}

/// An airborne live point `age_s` seconds before now.
fn live_point(age_s: i64) -> TrailPoint {
    TrailPoint::from_sample(&Sample {
        time: Timestamp::from_second(Timestamp::now().as_second() - age_s).unwrap(),
        position: Position {
            latitude: Latitude::from_degrees(48.123_456_7).unwrap(),
            longitude: Longitude::from_degrees(11.765_432_1).unwrap(),
        },
        barometric_altitude: Some(Meters(10_972.83)),
        geometric_altitude: Some(Meters(11_003.27)),
        on_ground: false,
        ground_speed: Some(MetersPerSecond(231.46)),
        true_track: Heading::from_degrees(121.36),
        vertical_rate: None,
    })
    .unwrap()
}

fn app_with_trail(
    client: Client,
    cache: TraceCacheSettings,
    trail: Vec<TrailPoint>,
) -> axum::Router {
    api::router(
        AppState::new(Arc::new(NotStarted), BuildInfo::from_crate())
            .with_trace(client, cache)
            .with_trail(Arc::new(FakeTrail(trail))),
    )
}

/// A cache whose traces expire at once, to reach the stale path.
fn expiring() -> TraceCacheSettings {
    TraceCacheSettings {
        ttl: Duration::ZERO,
        ..TraceCacheSettings::default()
    }
}

/// The fixture with its first point `age_s` seconds before now.
fn two_legs_ending(age_s: i64) -> String {
    let mut trace: Value = serde_json::from_str(TWO_LEGS).unwrap();
    let last_offset = 7500;
    trace["timestamp"] = json!(Timestamp::now().as_second() - last_offset - age_s);
    trace.to_string()
}

fn ok_json(body: String) -> ResponseTemplate {
    ResponseTemplate::new(200)
        .insert_header("content-type", "application/json")
        .set_body_string(body)
}

async fn mock(server: &MockServer, response: ResponseTemplate, times: u64) {
    Mock::given(method("GET"))
        .and(path(UPSTREAM))
        .respond_with(response)
        .expect(times)
        .mount(server)
        .await;
}

struct Reply {
    status: StatusCode,
    headers: axum::http::HeaderMap,
    body: Value,
}

impl Reply {
    fn f64(&self, field: &str) -> f64 {
        self.body[field]
            .as_f64()
            .unwrap_or_else(|| panic!("{field} is a number: {}", self.body))
    }

    fn header(&self, name: header::HeaderName) -> Option<&str> {
        self.headers.get(name).map(|v| v.to_str().unwrap())
    }
}

async fn get(app: &axum::Router, uri: &str) -> Reply {
    let request = Request::get(uri).body(Body::empty()).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    Reply {
        status,
        headers,
        body: serde_json::from_slice(&bytes).expect("body is JSON"),
    }
}

fn now_s() -> f64 {
    #[allow(clippy::cast_precision_loss)]
    let millis = Timestamp::now().as_millisecond() as f64;
    millis / 1000.0
}

fn assert_error(reply: &Reply, status: StatusCode, code: &str) {
    assert_eq!(reply.status, status, "{}", reply.body);
    assert_eq!(reply.body["error"]["code"], code);
    let schema = if status == StatusCode::SERVICE_UNAVAILABLE {
        "ErrorUnavailable"
    } else {
        "Error"
    };
    assert_valid(schema, &reply.body);
}

// ---- Tests -----------------------------------------------------------------------

#[tokio::test]
async fn a_trace_is_split_into_legs_and_matches_the_contract() {
    let server = MockServer::start().await;
    mock(&server, ok_json(two_legs_ending(60)), 1).await;
    let app = app(client(&server, 10), TraceCacheSettings::default());

    let before = now_s();
    let reply = get(&app, ENDPOINT).await;
    let after = now_s();

    assert_eq!(reply.status, StatusCode::OK, "{}", reply.body);
    assert_eq!(reply.header(header::CACHE_CONTROL), Some("max-age=300"));
    let body = &reply.body;
    assert_valid("TraceResponse", body);
    assert_leg_invariants(body);
    assert_eq!(body["v"], 1);
    assert_eq!(body["icao24"], "3c6444");
    assert_eq!(body["stale_reason"], Value::Null);
    // Fetched during this request, and no later than the response.
    let fetched_at = reply.f64("fetched_at");
    assert!(before <= fetched_at && fetched_at <= after, "{fetched_at}");
    assert!(fetched_at <= reply.f64("server_time"));
    assert_eq!(body["sources"], json!(["ADSB.lol"]));
    assert_eq!(body["attribution"], json!(["ADSB.lol"]));

    let legs = body["legs"].as_array().unwrap();
    assert_eq!(legs.len(), 2);
    let base = legs[0]["start"].as_i64().unwrap();
    let offsets = |leg: &Value| -> Vec<i64> {
        leg["t"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t.as_i64().unwrap() - base)
            .collect()
    };
    // The point at 295.9 s falls in the same second as 295.4 s: dropped.
    assert_eq!(offsets(&legs[0]), [0, 295, 3600]);
    assert_eq!(legs[0]["lat"], json!([40.47193, 40.61522, 46.52114]));
    assert_eq!(legs[0]["lon"], json!([-3.56264, -3.41077, 3.88012]));
    assert_eq!(legs[0]["alt"], json!([null, 1524.0, 11308.1]));
    assert_eq!(legs[0]["gs"], json!([0.0, 128.6, 236.1]));
    assert_eq!(legs[0]["trk"], json!([null, 38.2, 47.9]));
    assert_eq!(legs[0]["gnd"], json!([1, 0, 0]));
    assert_eq!(legs[0]["ongoing"], false);
    assert_eq!(offsets(&legs[1]), [7200, 7500]);
    assert_eq!(legs[1]["alt"], json!([null, 609.6]));
    assert_eq!(legs[1]["gs"], json!([7.2, 82.3]));
    assert_eq!(legs[1]["trk"], json!([250.3, 249.8]));
    assert_eq!(legs[1]["gnd"], json!([1, 0]));
    assert_eq!(legs[1]["ongoing"], true);
}

#[tokio::test]
async fn an_old_last_leg_is_not_ongoing() {
    let server = MockServer::start().await;
    mock(&server, ok_json(TWO_LEGS.to_owned()), 1).await;
    let app = app(client(&server, 10), TraceCacheSettings::default());

    let reply = get(&app, ENDPOINT).await;

    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.body["legs"][0]["start"], FIXTURE_BASE);
    assert_eq!(reply.body["legs"][1]["ongoing"], false);
    assert_leg_invariants(&reply.body);
}

#[tokio::test]
async fn a_cached_trace_spends_no_second_request() {
    let server = MockServer::start().await;
    mock(&server, ok_json(TWO_LEGS.to_owned()), 1).await;
    let client = client(&server, 10);
    let app = app(client.clone(), TraceCacheSettings::default());

    let first = get(&app, ENDPOINT).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let second = get(&app, ENDPOINT).await;

    assert_eq!(second.status, StatusCode::OK);
    assert_eq!(second.body["legs"], first.body["legs"]);
    assert_eq!(second.body["stale_reason"], Value::Null);
    // A cache hit reports when the trace was fetched, not when it was asked.
    assert_eq!(second.body["fetched_at"], first.body["fetched_at"]);
    // Compare whole milliseconds: subtracting two f64 Unix times can leave
    // a 50 ms gap as 0.04999...
    let gap_ms = ((second.f64("server_time") - second.f64("fetched_at")) * 1000.0).round();
    assert!(gap_ms >= 50.0, "gap was {gap_ms} ms");
    assert_valid("TraceResponse", &second.body);
    assert_eq!(client.remaining_requests(), 9);
}

#[tokio::test]
async fn concurrent_requests_share_one_upstream_request() {
    let server = MockServer::start().await;
    let slow = ok_json(TWO_LEGS.to_owned()).set_delay(Duration::from_millis(200));
    mock(&server, slow, 1).await;
    let client = client(&server, 10);
    let app = app(client.clone(), TraceCacheSettings::default());

    let replies = tokio::join!(
        get(&app, ENDPOINT),
        get(&app, ENDPOINT),
        get(&app, ENDPOINT),
        get(&app, ENDPOINT),
    );

    for reply in [replies.0, replies.1, replies.2, replies.3] {
        assert_eq!(reply.status, StatusCode::OK);
        assert_eq!(reply.body["legs"].as_array().unwrap().len(), 2);
    }
    assert_eq!(client.remaining_requests(), 9);
}

#[tokio::test]
async fn a_spent_budget_serves_the_cached_copy_with_its_reason() {
    let server = MockServer::start().await;
    mock(&server, ok_json(TWO_LEGS.to_owned()), 1).await;
    let app = app(client(&server, 1), expiring());

    let first = get(&app, ENDPOINT).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let stale = get(&app, ENDPOINT).await;

    assert_eq!(first.body["stale_reason"], Value::Null);
    assert_eq!(stale.status, StatusCode::OK);
    assert_eq!(stale.header(header::CACHE_CONTROL), Some("max-age=300"));
    assert_eq!(stale.body["stale_reason"], "budget_exhausted");
    assert_eq!(stale.body["legs"], first.body["legs"]);
    // The old copy keeps the time it was fetched.
    assert_eq!(stale.body["fetched_at"], first.body["fetched_at"]);
    assert!(stale.f64("server_time") > stale.f64("fetched_at"));
    assert_valid("TraceResponse", &stale.body);
}

#[tokio::test]
async fn a_spent_budget_without_a_cached_copy_is_503_until_the_window_ends() {
    let server = MockServer::start().await;
    mock(&server, ok_json(TWO_LEGS.to_owned()), 1).await;
    let app = app(client(&server, 1), TraceCacheSettings::default());
    assert_eq!(get(&app, ENDPOINT).await.status, StatusCode::OK);

    let reply = get(&app, "/api/v1/aircraft/a1b2c3/trace").await;

    assert_error(&reply, StatusCode::SERVICE_UNAVAILABLE, "budget_exhausted");
    // The budget window is aligned to the Unix epoch and lasts one day.
    let now = Timestamp::now().as_second();
    let window_end = (now / 86_400 + 1) * 86_400;
    let retry = reply.body["error"]["retry_after_s"].as_i64().unwrap();
    assert!((window_end - now - retry).abs() <= 2, "retry {retry}");
    assert_eq!(
        reply.header(header::RETRY_AFTER),
        Some(retry.to_string().as_str())
    );
}

#[tokio::test]
async fn an_upstream_failure_serves_the_cached_copy_with_its_reason_or_503() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path(UPSTREAM))
        .respond_with(ok_json(TWO_LEGS.to_owned()))
        .up_to_n_times(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path(UPSTREAM))
        .respond_with(ResponseTemplate::new(502).set_body_string("bad gateway"))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/1/trace/full/a1b2c3"))
        .respond_with(ResponseTemplate::new(500))
        .mount(&server)
        .await;
    let app = app(client(&server, 10), expiring());

    let first = get(&app, ENDPOINT).await;
    assert_eq!(first.body["stale_reason"], Value::Null);
    let stale = get(&app, ENDPOINT).await;
    assert_eq!(stale.status, StatusCode::OK);
    assert_eq!(stale.body["stale_reason"], "upstream_unavailable");
    assert_eq!(stale.body["fetched_at"], first.body["fetched_at"]);
    assert_eq!(stale.body["legs"], first.body["legs"]);
    assert_valid("TraceResponse", &stale.body);

    let reply = get(&app, "/api/v1/aircraft/a1b2c3/trace").await;
    assert_error(
        &reply,
        StatusCode::SERVICE_UNAVAILABLE,
        "upstream_unavailable",
    );
    assert_eq!(reply.header(header::RETRY_AFTER), Some("60"));
}

#[tokio::test]
async fn no_trace_is_404_and_is_cached_briefly() {
    let server = MockServer::start().await;
    mock(&server, ResponseTemplate::new(404), 1).await;
    let client = client(&server, 10);
    let app = app(client.clone(), TraceCacheSettings::default());

    for _ in 0..2 {
        let reply = get(&app, ENDPOINT).await;
        assert_error(&reply, StatusCode::NOT_FOUND, "not_found");
        assert_eq!(reply.header(header::CACHE_CONTROL), None);
    }
    assert_eq!(client.remaining_requests(), 9);
}

#[tokio::test]
async fn a_trace_without_points_is_404() {
    let server = MockServer::start().await;
    let mut empty: Value = serde_json::from_str(TWO_LEGS).unwrap();
    empty["trace"] = json!([]);
    mock(&server, ok_json(empty.to_string()), 1).await;
    let app = app(client(&server, 10), TraceCacheSettings::default());

    let reply = get(&app, ENDPOINT).await;

    assert_error(&reply, StatusCode::NOT_FOUND, "not_found");
}

#[tokio::test]
async fn query_parameters_and_bad_addresses_are_400_without_a_request() {
    let server = MockServer::start().await;
    mock(&server, ok_json(TWO_LEGS.to_owned()), 0).await;
    let app = app(client(&server, 10), TraceCacheSettings::default());

    for uri in [
        "/api/v1/aircraft/3c6444/trace?since=0",
        "/api/v1/aircraft/3c6444/trace?full",
        "/api/v1/aircraft/3C6444/trace",
        "/api/v1/aircraft/3c644/trace",
    ] {
        let reply = get(&app, uri).await;
        assert_error(&reply, StatusCode::BAD_REQUEST, "bad_request");
    }
}

#[tokio::test]
async fn without_a_client_the_endpoint_is_503() {
    let app = api::router(AppState::new(Arc::new(NotStarted), BuildInfo::from_crate()));

    let reply = get(&app, ENDPOINT).await;

    assert_error(
        &reply,
        StatusCode::SERVICE_UNAVAILABLE,
        "upstream_unavailable",
    );
}

#[tokio::test]
async fn status_reports_the_adsblol_budget() {
    let server = MockServer::start().await;
    mock(&server, ok_json(TWO_LEGS.to_owned()), 1).await;
    let app = app(
        client(&server, 500),
        TraceCacheSettings {
            capacity: NonZeroUsize::MIN,
            ..TraceCacheSettings::default()
        },
    );
    get(&app, ENDPOINT).await;

    let reply = get(&app, "/api/v1/status").await;

    assert_eq!(reply.status, StatusCode::OK);
    assert_valid("StatusResponse", &reply.body);
    assert_eq!(
        reply.body["budgets"],
        json!([{"provider": "adsblol", "bucket": "trace", "remaining": null,
                "ledger_spent": 1, "ledger_limit": 500, "ledger_remaining": 499}])
    );
}

#[tokio::test]
async fn the_live_tail_extends_the_last_leg_and_matches_the_contract() {
    let server = MockServer::start().await;
    // ADSB.lol's last point is an hour old: alone, the last leg is not ongoing.
    mock(&server, ok_json(two_legs_ending(3600)), 1).await;
    // The first point is older than ADSB.lol's last: it is skipped.
    let trail = vec![live_point(4000), live_point(120), live_point(60)];
    let app = app_with_trail(client(&server, 10), TraceCacheSettings::default(), trail);

    let reply = get(&app, ENDPOINT).await;

    assert_eq!(reply.status, StatusCode::OK, "{}", reply.body);
    let body = &reply.body;
    assert_valid("TraceResponse", body);
    assert_leg_invariants(body);
    assert_eq!(body["sources"], json!(["ADSB.lol", "OpenSky Network"]));
    assert_eq!(body["attribution"], json!(["ADSB.lol", "OpenSky Network"]));
    assert_eq!(body["stale_reason"], Value::Null);
    let legs = body["legs"].as_array().unwrap();
    assert_eq!(legs.len(), 2);
    let last = &legs[1];
    assert_eq!(last["t"].as_array().unwrap().len(), 4);
    assert_eq!(last["ongoing"], true);
    assert_eq!(last["lat"][2], 48.12346);
    assert_eq!(last["lon"][3], 11.76543);
    // Geometric altitude wins, as for ADSB.lol points.
    assert_eq!(last["alt"][3], 11003.3);
    assert_eq!(last["gs"][3], 231.5);
    assert_eq!(last["trk"][3], 121.4);
    assert_eq!(last["gnd"][3], 0);
}

#[tokio::test]
async fn a_stale_copy_gets_the_live_tail_too() {
    let server = MockServer::start().await;
    mock(&server, ok_json(two_legs_ending(3600)), 1).await;
    let app = app_with_trail(client(&server, 1), expiring(), vec![live_point(30)]);

    let first = get(&app, ENDPOINT).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let stale = get(&app, ENDPOINT).await;

    assert_eq!(stale.status, StatusCode::OK);
    assert_eq!(stale.body["stale_reason"], "budget_exhausted");
    assert_eq!(stale.body["fetched_at"], first.body["fetched_at"]);
    assert_eq!(stale.body["legs"], first.body["legs"]);
    assert_eq!(stale.body["legs"][1]["ongoing"], true);
    assert_eq!(
        stale.body["attribution"],
        json!(["ADSB.lol", "OpenSky Network"])
    );
    assert_valid("TraceResponse", &stale.body);
    assert_leg_invariants(&stale.body);
}

#[tokio::test]
async fn the_live_tail_alone_never_makes_a_trace() {
    let server = MockServer::start().await;
    mock(&server, ResponseTemplate::new(404), 1).await;
    let app = app_with_trail(
        client(&server, 10),
        TraceCacheSettings::default(),
        vec![live_point(30)],
    );

    let reply = get(&app, ENDPOINT).await;

    assert_error(&reply, StatusCode::NOT_FOUND, "not_found");
}
