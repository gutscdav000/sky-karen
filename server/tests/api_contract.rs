//! The HTTP API against `contracts/api-v1.openapi.yaml`.
//!
//! The router is called in memory (`tower::ServiceExt::oneshot`), and every
//! response body is validated against the contract's JSON schemas, which
//! are read from the repository at test time.
//!
//! The contract lives outside `server/`. The hermetic Nix test build only
//! sees `server/`, so these schema checks skip there with a notice; `just ci`
//! (run in CI from a full checkout) always runs them.

use std::io::Read;
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use axum::response::IntoResponse;
use http_body_util::BodyExt;
use serde_json::{Map, Value, json};
use tower::ServiceExt;

use sky_karen::api::{
    self, ApiError, AppState, BuildInfo, LiveFlight, LiveLookup, NotStarted, RateLimiter,
    RateLimits, live_meta,
};
use sky_karen::domain::{Callsign, Icao24, Latitude, Longitude, Position};
use sky_karen::enrichment::{AircraftDb, AirportDb, RouteDbBuilder, RoutePlausibility, StaticData};
use sky_karen::live::governor::{Status, Tier};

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

fn fixture(name: &str) -> Value {
    let path = contracts_dir().join("fixtures/v1").join(name);
    let text = std::fs::read_to_string(&path).expect("fixture exists");
    serde_json::from_str(&text).expect("fixture is JSON")
}

/// Errors from validating `instance` against `components.schemas.<name>`.
///
/// The whole `OpenAPI` document is the root schema, so `$ref`s such as
/// `#/components/schemas/Icao24` resolve inside it. `OpenAPI` 3.1 schemas
/// are JSON Schema 2020-12.
fn schema_errors(contract: &Value, name: &str, instance: &Value) -> Vec<String> {
    assert!(
        contract["components"]["schemas"].get(name).is_some(),
        "no schema {name} in the contract"
    );
    let mut root = contract.as_object().expect("contract is a mapping").clone();
    root.insert(
        "$schema".into(),
        json!("https://json-schema.org/draft/2020-12/schema"),
    );
    root.insert("$ref".into(), json!(format!("#/components/schemas/{name}")));
    let validator = jsonschema::validator_for(&Value::Object(root)).expect("schema compiles");
    validator
        .iter_errors(instance)
        .map(|e| format!("{} at {}", e, e.instance_path()))
        .collect()
}

fn assert_invalid(contract: &Value, name: &str, instance: &Value) {
    let errors = schema_errors(contract, name, instance);
    assert_ne!(errors.len(), 0, "{instance} should not be a valid {name}");
}

fn assert_valid(contract: &Value, name: &str, instance: &Value) {
    let errors = schema_errors(contract, name, instance);
    assert!(
        errors.is_empty(),
        "{instance} is not a valid {name}: {errors:#?}"
    );
}

/// The object keys of `value`, recursively, as dotted paths. Array items are
/// described by their first element, if any.
fn key_paths(value: &Value, prefix: &str, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                let path = format!("{prefix}{key}");
                out.push(path.clone());
                key_paths(child, &format!("{path}."), out);
            }
        }
        Value::Array(items) => {
            if let Some(first) = items.first() {
                key_paths(first, &format!("{prefix}[]."), out);
            }
        }
        _ => {}
    }
}

fn top_and_nested_keys(value: &Value) -> Vec<String> {
    let mut out = Vec::new();
    // Budgets are empty before the governor starts; compare everything else.
    let mut value = value.clone();
    if let Some(map) = value.as_object_mut() {
        map.insert("budgets".into(), Value::Array(Vec::new()));
    }
    key_paths(&value, "", &mut out);
    out.sort();
    out
}

fn app() -> axum::Router {
    api::router(
        AppState::new(Arc::new(NotStarted), BuildInfo::from_crate())
            .with_aircraft(
                Arc::new(static_data()),
                Arc::new(FakeLive),
                RoutePlausibility::default(),
            )
            .with_rate_limit(RateLimiter::new(RateLimits::default())),
    )
}

/// A tiny in-memory copy of the static sources, holding the aircraft and
/// airports of the contract fixtures `aircraft.json` and
/// `aircraft-no-route.json`.
fn static_data() -> StaticData {
    let aircraft = AircraftDb::parse(
        "3C6444;D-AIUA;A320;00;Airbus A320-214;;Lufthansa;\n\
         A1B2C3;N123AB;;;;;;\n"
            .as_bytes(),
    )
    .unwrap();
    let mut routes = RouteDbBuilder::default();
    routes
        .add(
            "Callsign,Code,Number,AirlineCode,AirportCodes\n\
             DLH4AB,DLH,4,DLH,EDDF-LEMD\n"
                .as_bytes(),
            Path::new("routes.csv"),
        )
        .unwrap();
    let mut airports = AirportDb::default();
    airports
        .add(
            "Code,Name,ICAO,IATA,Location,CountryISO2,Latitude,Longitude,AltitudeFeet\n\
             EDDF,Frankfurt am Main Airport,EDDF,FRA,Frankfurt,DE,50.033333,8.570556,364\n\
             LEMD,Adolfo Suárez Madrid–Barajas Airport,LEMD,MAD,Madrid,ES,40.471926,-3.56264,1998\n"
                .as_bytes(),
            Path::new("airports.csv"),
        )
        .unwrap();
    StaticData {
        aircraft,
        routes: routes.build(),
        airports,
    }
}

fn position(lat: f64, lon: f64) -> Position {
    Position {
        latitude: Latitude::from_degrees(lat).unwrap(),
        longitude: Longitude::from_degrees(lon).unwrap(),
    }
}

/// Stands in for the live store: `3c6444` flies `DLH4AB` over France, and
/// `abcdef` is live but unknown to the aircraft database.
struct FakeLive;

impl LiveLookup for FakeLive {
    fn current(&self, icao24: Icao24) -> Option<LiveFlight> {
        match icao24.to_string().as_str() {
            "3c6444" => Some(LiveFlight {
                callsign: Callsign::new("DLH4AB  "),
                position: Some(position(46.0, 3.0)),
            }),
            "abcdef" => Some(LiveFlight {
                callsign: None,
                position: None,
            }),
            _ => None,
        }
    }
}

/// `body` without `sources`, which names this server's real sources rather
/// than the fixture's examples.
fn without_sources(body: &Value) -> Value {
    let mut body = body.clone();
    body.as_object_mut().unwrap().remove("sources");
    body
}

fn sorted_keys(value: &Value) -> Vec<String> {
    let mut keys = Vec::new();
    key_paths(value, "", &mut keys);
    keys.sort();
    keys
}

struct Reply {
    status: StatusCode,
    headers: axum::http::HeaderMap,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).expect("body is JSON")
    }

    fn header(&self, name: header::HeaderName) -> Option<&str> {
        self.headers.get(name).map(|v| v.to_str().unwrap())
    }
}

async fn call(request: Request<Body>) -> Reply {
    let response = app().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    Reply {
        status,
        headers,
        body: body.to_vec(),
    }
}

async fn get(path: &str) -> Reply {
    call(Request::get(path).body(Body::empty()).unwrap()).await
}

#[test]
fn the_validator_accepts_the_fixtures_and_rejects_a_broken_one() {
    let Some(contract) = contract() else { return };
    let status = fixture("status.json");
    assert_valid(&contract, "StatusResponse", &status);
    assert_valid(&contract, "AircraftResponse", &fixture("aircraft.json"));
    assert_valid(
        &contract,
        "AircraftResponse",
        &fixture("aircraft-no-route.json"),
    );
    assert_valid(&contract, "Error", &fixture("error-not_found.json"));
    assert_valid(&contract, "Error", &fixture("error-bad_request.json"));
    let trace = fixture("trace.json");
    assert_valid(&contract, "TraceResponse", &trace);
    for name in [
        "trace-stale-budget.json",
        "trace-stale-upstream.json",
        "trace-live-tail.json",
    ] {
        assert_valid(&contract, "TraceResponse", &fixture(name));
    }
    for name in [
        "error-upstream_unavailable.json",
        "error-budget_exhausted.json",
    ] {
        assert_valid(&contract, "ErrorUnavailable", &fixture(name));
    }

    // Negative controls: the validator really checks nested refs and enums.
    let mut broken = status.clone();
    broken["status"] = json!("not_started");
    assert_invalid(&contract, "StatusResponse", &broken);
    let mut broken = status;
    broken["intervals"]["overview_s"] = json!(0);
    assert_invalid(&contract, "StatusResponse", &broken);
    let missing_retry = json!({"error": {"code": "budget_exhausted", "message": "x"}});
    assert_invalid(&contract, "ErrorUnavailable", &missing_retry);
    let mut broken = trace.clone();
    broken["legs"] = json!([]);
    assert_invalid(&contract, "TraceResponse", &broken);
    let mut broken = trace.clone();
    broken["legs"][0]["trk"][1] = json!(360);
    assert_invalid(&contract, "TraceResponse", &broken);
    let mut broken = trace.clone();
    broken["stale_reason"] = json!("stale");
    assert_invalid(&contract, "TraceResponse", &broken);
    let mut broken = trace;
    broken
        .as_object_mut()
        .expect("trace is an object")
        .remove("fetched_at");
    assert_invalid(&contract, "TraceResponse", &broken);
}

/// The values of the contract's string enum `name`, sorted.
fn contract_enum(contract: &Value, name: &str) -> Vec<String> {
    let mut values: Vec<String> = contract["components"]["schemas"][name]["enum"]
        .as_array()
        .unwrap_or_else(|| panic!("the contract has no enum {name}"))
        .iter()
        .map(|v| v.as_str().expect("enum value is a string").to_owned())
        .collect();
    values.sort();
    values
}

#[test]
fn the_contract_lists_exactly_the_statuses_and_tiers_the_server_emits() {
    // A new variant must be added here, and so to the contract.
    const fn listed(status: Status, tier: Tier) {
        match status {
            Status::Ok | Status::Degraded | Status::Stale => {}
        }
        match tier {
            Tier::Full | Tier::Reduced | Tier::Low | Tier::Exhausted => {}
        }
    }
    listed(Status::Ok, Tier::Full);
    let Some(contract) = contract() else { return };

    let mut statuses = [Status::Ok, Status::Degraded, Status::Stale].map(|s| s.to_string());
    statuses.sort();
    assert_eq!(contract_enum(&contract, "LiveStatus"), statuses);

    let mut tiers: Vec<String> = [Tier::Full, Tier::Reduced, Tier::Low, Tier::Exhausted]
        .iter()
        .map(ToString::to_string)
        .chain([NotStarted::TIER.to_owned()])
        .collect();
    tiers.sort();
    assert_eq!(contract_enum(&contract, "GovernorTier"), tiers);

    // The schemas of both endpoints use the list.
    let mut status = fixture("status.json");
    let mut live = fixture("live-full.json");
    for tier in &tiers {
        status["governor"]["tier"] = json!(tier);
        assert_valid(&contract, "StatusResponse", &status);
        live["tier"] = json!(tier);
        assert_valid(&contract, "LiveResponse", &live);
    }
    status["governor"]["tier"] = json!("normal");
    assert_invalid(&contract, "StatusResponse", &status);
    live["tier"] = json!("normal");
    assert_invalid(&contract, "LiveResponse", &live);
    live.as_object_mut().expect("an object").remove("tier");
    assert_invalid(&contract, "LiveResponse", &live);
}

#[tokio::test]
async fn status_matches_the_contract() {
    let reply = get("/api/v1/status").await;

    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header(header::CACHE_CONTROL), Some("no-store"));
    assert_eq!(reply.header(header::CONTENT_TYPE), Some("application/json"));
    let body = reply.json();
    assert_eq!(body["status"], "stale");
    assert_eq!(body["governor"]["tier"], "not_started");
    assert_eq!(body["build"]["version"], env!("CARGO_PKG_VERSION"));

    let Some(contract) = contract() else { return };
    assert_valid(&contract, "StatusResponse", &body);
    assert_eq!(
        top_and_nested_keys(&body),
        top_and_nested_keys(&fixture("status.json")),
        "the status body has the same fields as the fixture"
    );
}

#[tokio::test]
async fn unknown_routes_are_404_in_the_error_shape() {
    for path in [
        "/",
        "/api/v1/nope",
        "/api/v2/status",
        "/api/v1/status/extra",
    ] {
        let reply = get(path).await;

        assert_eq!(reply.status, StatusCode::NOT_FOUND, "{path}");
        assert_eq!(reply.header(header::RETRY_AFTER), None);
        let body = reply.json();
        assert_eq!(body["error"]["code"], "not_found", "{path}");
        if let Some(contract) = contract() {
            assert_valid(&contract, "Error", &body);
        }
    }
}

#[tokio::test]
async fn every_error_kind_matches_the_contract() {
    let retry = NonZeroU32::new(60).unwrap();
    let cases = [
        (
            ApiError::BadRequest("unknown query parameter: time".into()),
            "Error",
        ),
        (
            ApiError::NotFound("no aircraft with icao24 ffffff".into()),
            "Error",
        ),
        (
            ApiError::RateLimited {
                message: "too many requests".into(),
                retry_after_s: retry,
            },
            "ErrorRateLimited",
        ),
        (
            ApiError::UpstreamUnavailable {
                message: "OpenSky did not respond".into(),
                retry_after_s: retry,
            },
            "ErrorUnavailable",
        ),
        (
            ApiError::BudgetExhausted {
                message: "daily OpenSky credit budget is spent".into(),
                retry_after_s: retry,
            },
            "ErrorUnavailable",
        ),
    ];
    let contract = contract();
    for (error, schema) in cases {
        let code = error.code();
        let response = error.into_response();
        let retry_after = response
            .headers()
            .get(header::RETRY_AFTER)
            .map(|v| v.to_str().unwrap().to_owned());
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&bytes).unwrap();

        assert_eq!(body["error"]["code"], code);
        // The fixtures live next to the contract, so they skip with it.
        if contract.is_some() {
            let mut expected_keys = Vec::new();
            key_paths(
                &fixture(&format!("error-{code}.json")),
                "",
                &mut expected_keys,
            );
            expected_keys.sort();
            let mut keys = Vec::new();
            key_paths(&body, "", &mut keys);
            keys.sort();
            assert_eq!(keys, expected_keys, "{code} has the fixture's fields");
        }

        if schema == "Error" {
            assert_eq!(retry_after, None);
        } else {
            assert_eq!(retry_after.as_deref(), Some("60"));
            assert_eq!(body["error"]["retry_after_s"], 60);
        }
        if let Some(contract) = &contract {
            assert_valid(contract, schema, &body);
        }
    }
}

#[tokio::test]
async fn responses_are_gzipped_when_the_client_accepts_it() {
    let reply = call(
        Request::get("/api/v1/status")
            .header(header::ACCEPT_ENCODING, "gzip")
            .body(Body::empty())
            .unwrap(),
    )
    .await;

    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header(header::CONTENT_ENCODING), Some("gzip"));
    let mut text = String::new();
    flate2::read::GzDecoder::new(reply.body.as_slice())
        .read_to_string(&mut text)
        .unwrap();
    let body: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(body["governor"]["tier"], "not_started");

    let plain = get("/api/v1/status").await;
    assert_eq!(plain.header(header::CONTENT_ENCODING), None);
}

#[tokio::test]
async fn serve_answers_on_a_socket_and_stops_on_shutdown() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn(api::serve(listener, app(), async {
        let _ = stopped.await;
    }));

    let response = reqwest::get(format!("http://{addr}/api/v1/status"))
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let body: Map<String, Value> =
        serde_json::from_slice(&response.bytes().await.unwrap()).unwrap();
    assert!(body.contains_key("server_time"));

    stop.send(()).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), server)
        .await
        .expect("server stops after the shutdown signal")
        .unwrap()
        .unwrap();
    assert!(
        tokio::net::TcpStream::connect(addr).await.is_err(),
        "the port is closed after shutdown"
    );
}

#[tokio::test]
async fn aircraft_with_a_route_matches_the_fixture() {
    let reply = get("/api/v1/aircraft/3c6444").await;

    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header(header::CACHE_CONTROL), Some("max-age=600"));
    assert_eq!(reply.header(header::CONTENT_TYPE), Some("application/json"));
    let body = reply.json();
    assert_eq!(
        body["sources"],
        json!([
            "OpenSky Network",
            "tar1090-db",
            "vradarserver standing-data"
        ])
    );

    // The fixtures live next to the contract, so they skip with it.
    let Some(contract) = contract() else { return };
    let expected = fixture("aircraft.json");
    assert_eq!(without_sources(&body), without_sources(&expected));
    assert_eq!(sorted_keys(&body), sorted_keys(&expected));
    assert_valid(&contract, "AircraftResponse", &body);
}

#[tokio::test]
async fn aircraft_without_a_route_matches_the_fixture() {
    let reply = get("/api/v1/aircraft/a1b2c3").await;

    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header(header::CACHE_CONTROL), Some("max-age=600"));
    let body = reply.json();
    assert_eq!(body["sources"], json!(["tar1090-db"]));

    // The fixtures live next to the contract, so they skip with it.
    let Some(contract) = contract() else { return };
    let expected = fixture("aircraft-no-route.json");
    assert_eq!(without_sources(&body), without_sources(&expected));
    assert_eq!(sorted_keys(&body), sorted_keys(&expected));
    assert_valid(&contract, "AircraftResponse", &body);
}

#[tokio::test]
async fn a_live_aircraft_unknown_to_the_database_is_found() {
    let reply = get("/api/v1/aircraft/abcdef").await;

    assert_eq!(reply.status, StatusCode::OK);
    let body = reply.json();
    assert_eq!(body["reg"], Value::Null);
    assert_eq!(body["route"], Value::Null);
    assert_eq!(body["sources"], json!(["OpenSky Network"]));
    if let Some(contract) = contract() {
        assert_valid(&contract, "AircraftResponse", &body);
    }
}

#[tokio::test]
async fn an_unknown_aircraft_is_404() {
    let reply = get("/api/v1/aircraft/ffffff").await;

    assert_eq!(reply.status, StatusCode::NOT_FOUND);
    assert_eq!(reply.header(header::CACHE_CONTROL), None);
    let body = reply.json();
    assert_eq!(body["error"]["code"], "not_found");
    if let Some(contract) = contract() {
        assert_valid(&contract, "Error", &body);
    }
}

#[tokio::test]
async fn a_malformed_icao24_is_400() {
    for path in [
        "/api/v1/aircraft/3C6444",
        "/api/v1/aircraft/3c644",
        "/api/v1/aircraft/3c64444",
        "/api/v1/aircraft/zzzzzz",
        "/api/v1/aircraft/3c%206444",
    ] {
        let reply = get(path).await;

        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{path}");
        let body = reply.json();
        assert_eq!(body["error"]["code"], "bad_request", "{path}");
        if let Some(contract) = contract() {
            assert_valid(&contract, "Error", &body);
        }
    }
}

#[tokio::test]
async fn aircraft_is_404_without_static_data() {
    let app = api::router(AppState::new(Arc::new(NotStarted), BuildInfo::from_crate()));
    let response = app
        .oneshot(
            Request::get("/api/v1/aircraft/3c6444")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
}

#[test]
fn live_meta_matches_the_contract() {
    let data = static_data();
    let check = RoutePlausibility::default();
    let icao = |hex: &str| hex.parse::<Icao24>().unwrap();
    let with_route = live_meta(
        &data,
        icao("3c6444"),
        Some("DLH4AB"),
        Some(position(46.0, 3.0)),
        &check,
    );
    let with_route = serde_json::to_value(with_route).unwrap();
    assert_eq!(
        with_route,
        json!({"type": "A320", "from": "EDDF", "to": "LEMD"})
    );
    let empty = serde_json::to_value(live_meta(&data, icao("a1b2c3"), None, None, &check)).unwrap();
    assert_eq!(empty, json!({"type": null, "from": null, "to": null}));

    let Some(contract) = contract() else { return };
    assert_valid(&contract, "LiveMeta", &with_route);
    assert_valid(&contract, "LiveMeta", &empty);
    let live = fixture("live-full.json");
    let fixture_meta = live["meta"].as_object().unwrap().values().next().unwrap();
    assert_eq!(sorted_keys(&with_route), sorted_keys(fixture_meta));
}
