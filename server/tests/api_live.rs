//! `GET /api/v1/live` against `contracts/api-v1.openapi.yaml`.
//!
//! Each test fills a real [`AircraftStore`] from domain snapshots, puts it
//! behind a fake [`LiveFeed`] with a chosen status, and calls the router in
//! memory. Bodies are validated against the contract's `LiveResponse`
//! schema and compared with the shape of the `live-*.json` fixtures.
//!
//! As in `api_contract.rs`, the schema checks skip with a notice when the
//! contract is not present (the hermetic Nix test build).

use std::collections::BTreeSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use jiff::{SignedDuration, Timestamp};
use serde_json::{Value, json};
use tower::ServiceExt;

use sky_karen::api::{self, AppState, BuildInfo, LiveFeed, NoLiveData, NotStarted};
use sky_karen::domain::{
    AircraftState, BoundingBox, Callsign, Heading, Icao24, Latitude, Longitude, Meters,
    MetersPerSecond, Position, PositionSource, Snapshot,
};
use sky_karen::enrichment::{AircraftDb, AirportDb, RouteDbBuilder, RoutePlausibility, StaticData};
use sky_karen::live::governor::{Status, Tier};
use sky_karen::live::{AircraftStore, Intervals, LastFetch, LiveStatus, StoreConfig};

// ---- Contract helpers --------------------------------------------------------

fn contracts_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../contracts")
}

fn contract() -> Option<Value> {
    let path = contracts_dir().join("api-v1.openapi.yaml");
    let Ok(text) = std::fs::read_to_string(&path) else {
        eprintln!("skipping: contract not found at {}", path.display());
        return None;
    };
    Some(serde_norway::from_str(&text).expect("contract is valid YAML"))
}

fn fixture(name: &str) -> Option<Value> {
    let path = contracts_dir().join("fixtures/v1").join(name);
    let text = std::fs::read_to_string(path).ok()?;
    Some(serde_json::from_str(&text).expect("fixture is JSON"))
}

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

/// Sorted object keys, recursively; arrays are described by their first item.
fn shape(value: &Value) -> Vec<String> {
    fn walk(value: &Value, prefix: &str, out: &mut Vec<String>) {
        match value {
            Value::Object(map) => {
                for (key, child) in map {
                    // `meta` is keyed by address: describe its values only.
                    let key = if prefix == "meta." { "*" } else { key };
                    let path = format!("{prefix}{key}");
                    out.push(path.clone());
                    walk(child, &format!("{path}."), out);
                }
            }
            Value::Array(items) => {
                if let Some(first) = items.first() {
                    walk(first, &format!("{prefix}[]."), out);
                }
            }
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk(value, "", &mut out);
    out.sort();
    out.dedup();
    out
}

/// The body is a valid `LiveResponse` with the fixture's top-level and
/// column fields, and every column has as many items as `upd.id`.
fn assert_live_body(body: &Value, fixture_name: &str) {
    assert_valid("LiveResponse", body);
    let rows = body["upd"]["id"].as_array().unwrap().len();
    for (name, column) in body["upd"].as_object().unwrap() {
        assert_eq!(column.as_array().unwrap().len(), rows, "column {name}");
    }
    for id in body["meta"].as_object().unwrap().keys() {
        assert!(
            body["upd"]["id"].as_array().unwrap().contains(&json!(id)),
            "meta key {id} is in upd.id"
        );
    }
    let Some(fixture) = fixture(fixture_name) else {
        return;
    };
    let top = |v: &Value| {
        let mut keys: Vec<String> = v.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        keys
    };
    assert_eq!(
        top(body),
        top(&fixture),
        "top-level fields of {fixture_name}"
    );
    assert_eq!(
        top(&body["upd"]),
        top(&fixture["upd"]),
        "columns of {fixture_name}"
    );
    if !body["meta"].as_object().unwrap().is_empty() {
        let meta_shape: Vec<String> = shape(body)
            .into_iter()
            .filter(|k| k.starts_with("meta."))
            .collect();
        let fixture_meta: Vec<String> = shape(&fixture)
            .into_iter()
            .filter(|k| k.starts_with("meta."))
            .collect();
        assert_eq!(meta_shape, fixture_meta, "meta entries of {fixture_name}");
    }
}

// ---- Domain fixtures ---------------------------------------------------------

/// The first snapshot's time, as in `live-full.json`.
const T0: i64 = 1_797_432_608;

fn at(seconds: i64) -> Timestamp {
    Timestamp::from_second(T0 + seconds).unwrap()
}

fn icao(hex: &str) -> Icao24 {
    hex.parse().unwrap()
}

fn position(lat: f64, lon: f64) -> Position {
    Position {
        latitude: Latitude::from_degrees(lat).unwrap(),
        longitude: Longitude::from_degrees(lon).unwrap(),
    }
}

/// One airborne aircraft reporting its position `age` seconds before `time`.
fn state(hex: &str, callsign: Option<&str>, time: i64, lat: f64, lon: f64) -> AircraftState {
    AircraftState {
        icao24: icao(hex),
        callsign: callsign.and_then(Callsign::new),
        origin_country: None,
        last_position_at: Some(at(time)),
        last_contact_at: at(time),
        position: Some(position(lat, lon)),
        barometric_altitude: Some(Meters(10_668.0)),
        geometric_altitude: None,
        on_ground: false,
        ground_speed: Some(MetersPerSecond(231.5)),
        true_track: Heading::from_degrees(271.2),
        vertical_rate: Some(MetersPerSecond(0.0)),
        squawk: None,
        special_purpose_indicator: false,
        position_source: Some(PositionSource::AdsB),
        category: None,
    }
}

fn snapshot(time: i64, states: Vec<AircraftState>) -> Snapshot {
    Snapshot {
        time: at(time),
        states,
    }
}

/// `3c6444` is an A320 flying DLH4AB (Frankfurt-Madrid); `a1b2c3` has a
/// registration only.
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
             LEMD,Madrid Barajas,LEMD,MAD,Madrid,ES,40.471926,-3.56264,1998\n"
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

// ---- Fake feed ---------------------------------------------------------------

/// A store the test fills, a status the test sets, and a record of every
/// registered viewer.
struct TestFeed {
    store: RwLock<AircraftStore>,
    status: Mutex<LiveStatus>,
    viewers: Mutex<Vec<(String, BoundingBox, Option<Position>)>>,
    follows: Mutex<Vec<(String, BTreeSet<Icao24>)>>,
}

impl TestFeed {
    /// A feed whose store drops an aircraft 60 s after its last position.
    fn new() -> Arc<Self> {
        Self::with_retention(60)
    }

    fn with_retention(seconds: i64) -> Arc<Self> {
        Arc::new(Self {
            store: RwLock::new(AircraftStore::new(StoreConfig {
                retention: SignedDuration::from_secs(seconds),
                ..StoreConfig::default()
            })),
            status: Mutex::new(live_status(at(0), Status::Ok, 30)),
            viewers: Mutex::new(Vec::new()),
            follows: Mutex::new(Vec::new()),
        })
    }

    fn ingest(&self, snapshot: &Snapshot) {
        self.store.write().unwrap().ingest(snapshot);
    }

    fn set_status(&self, status: LiveStatus) {
        *self.status.lock().unwrap() = status;
    }

    fn viewers(&self) -> Vec<(String, BoundingBox, Option<Position>)> {
        self.viewers.lock().unwrap().clone()
    }
}

impl LiveFeed for TestFeed {
    fn register(&self, id: String, view: BoundingBox, selected: Option<Position>) {
        self.viewers.lock().unwrap().push((id, view, selected));
    }

    fn live_status(&self) -> LiveStatus {
        self.status.lock().unwrap().clone()
    }

    fn with_store(&self, read: &mut dyn FnMut(&AircraftStore)) {
        read(&self.store.read().unwrap());
    }

    fn follow(&self, id: String, aircraft: BTreeSet<Icao24>) {
        self.follows.lock().unwrap().push((id, aircraft));
    }

    fn follow_interval(&self) -> SignedDuration {
        SignedDuration::from_mins(5)
    }
}

fn live_status(now: Timestamp, status: Status, next_poll_s: u32) -> LiveStatus {
    LiveStatus {
        server_time: now,
        status,
        governor_status: status,
        tier: Tier::Full,
        budgets: Vec::new(),
        last_fetch: LastFetch::default(),
        intervals: Intervals {
            overview: SignedDuration::from_secs(next_poll_s.into()),
            focus: None,
        },
        next_poll_s,
        epoch: 0,
        viewers: 0,
    }
}

fn app(feed: &Arc<TestFeed>) -> axum::Router {
    api::router(
        AppState::new(Arc::new(NotStarted), BuildInfo::from_crate())
            .with_aircraft(
                Arc::new(static_data()),
                Arc::new(NoLiveData),
                RoutePlausibility::default(),
            )
            .with_live(feed.clone()),
    )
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

async fn send(app: &axum::Router, request: Request<Body>) -> Reply {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    Reply {
        status,
        headers,
        body: body.to_vec(),
    }
}

async fn get(app: &axum::Router, path: &str) -> Reply {
    send(app, Request::get(path).body(Body::empty()).unwrap()).await
}

fn ids(body: &Value) -> Vec<&str> {
    body["upd"]["id"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect()
}

/// The first snapshot: three aircraft around Frankfurt, as in
/// `live-full.json`. `3c6444` is over France so its route is plausible.
fn first_snapshot() -> Snapshot {
    let mut on_ground = state("a1b2c3", None, -9, 50.049_81, 8.570_04);
    on_ground.on_ground = true;
    on_ground.ground_speed = Some(MetersPerSecond(0.0));
    on_ground.true_track = None;
    on_ground.vertical_rate = None;
    on_ground.barometric_altitude = None;
    let mut mlat = state("4ca1b2", Some("RYR12KP"), -7, 50.112_36, 8.682_21);
    mlat.position_source = Some(PositionSource::Mlat);
    snapshot(
        0,
        vec![
            state("3c6444", Some("DLH4AB  "), -15, 46.0, 3.0),
            mlat,
            on_ground,
        ],
    )
}

// ---- Tests -------------------------------------------------------------------

#[tokio::test]
async fn a_full_snapshot_matches_the_contract() {
    let feed = TestFeed::new();
    feed.ingest(&first_snapshot());
    let app = app(&feed);

    let reply = get(&app, "/api/v1/live").await;

    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header(header::CACHE_CONTROL), Some("no-cache"));
    assert_eq!(reply.header(header::CONTENT_TYPE), Some("application/json"));
    assert!(reply.header(header::ETAG).unwrap().starts_with("\"1-"));
    let body = reply.json();
    assert_live_body(&body, "live-full.json");
    assert_eq!(body["v"], 1);
    assert_eq!(body["epoch"], 1);
    assert_eq!(body["full"], true);
    assert_eq!(body["status"], "ok");
    assert_eq!(body["next_poll_s"], 30);
    assert_eq!(body["attribution"], json!(["OpenSky Network"]));
    assert_eq!(body["server_time"], json!(T0));
    assert_eq!(ids(&body), ["3c6444", "4ca1b2", "a1b2c3"]);
    let upd = &body["upd"];
    assert_eq!(upd["cs"], json!(["DLH4AB", "RYR12KP", null]));
    assert_eq!(upd["t"], json!([T0 - 15, T0 - 7, T0 - 9]));
    assert_eq!(upd["lat"], json!([46, 50.11236, 50.04981]));
    assert_eq!(upd["alt"], json!([10668, 10668, null]));
    assert_eq!(upd["trk"], json!([271.2, 271.2, null]));
    assert_eq!(upd["gnd"], json!([0, 0, 1]));
    assert_eq!(upd["src"], json!([0, 2, 0]));
    assert_eq!(upd["stale"], json!([0, 0, 0]));
    assert_eq!(
        body["meta"],
        json!({"3c6444": {"type": "A320", "from": "EDDF", "to": "LEMD"}}),
        "only aircraft with metadata get an entry"
    );
    assert_eq!(body["rm"], json!([]));
}

#[tokio::test]
async fn a_delta_holds_changes_removals_and_new_metadata_only() {
    let feed = TestFeed::new();
    feed.ingest(&snapshot(
        0,
        vec![
            state("4ca1b2", Some("RYR12KP"), -5, 50.1, 8.6),
            state("a1b2c3", None, -5, 50.0, 8.5),
        ],
    ));
    let app = app(&feed);
    assert_eq!(get(&app, "/api/v1/live").await.status, StatusCode::OK);

    // 90 s later: 4ca1b2 is gone past the 60 s retention, 3c6444 is new,
    // a1b2c3 moved.
    feed.ingest(&snapshot(
        90,
        vec![
            state("3c6444", Some("DLH4AB"), 85, 46.0, 3.0),
            state("a1b2c3", None, 85, 50.01, 8.5),
        ],
    ));
    feed.set_status(live_status(at(90), Status::Ok, 30));
    let delta = get(&app, "/api/v1/live?since=1").await;

    assert_eq!(delta.status, StatusCode::OK);
    let body = delta.json();
    assert_live_body(&body, "live-delta.json");
    assert_eq!(body["full"], false);
    assert_eq!(body["epoch"], 2);
    assert_eq!(ids(&body), ["3c6444", "a1b2c3"]);
    assert_eq!(body["rm"], json!(["4ca1b2"]));
    assert_eq!(
        body["meta"],
        json!({"3c6444": {"type": "A320", "from": "EDDF", "to": "LEMD"}}),
        "metadata for the new aircraft only"
    );

    // 3c6444 moves on with the same metadata: no meta entry.
    feed.ingest(&snapshot(
        120,
        vec![state("3c6444", Some("DLH4AB"), 118, 45.98, 2.98)],
    ));
    feed.set_status(live_status(at(120), Status::Ok, 30));
    let body = get(&app, "/api/v1/live?since=2").await.json();
    assert_live_body(&body, "live-delta.json");
    assert_eq!(ids(&body), ["3c6444"]);
    assert_eq!(body["meta"], json!({}));
    assert_eq!(body["rm"], json!([]));

    // Nothing changed since the current epoch: an empty delta.
    let body = get(&app, "/api/v1/live?since=3").await.json();
    assert_eq!(body["full"], false);
    assert_eq!(ids(&body), Vec::<&str>::new());
}

/// `state` with the transponder code `code`.
fn squawking(mut state: AircraftState, code: &str) -> AircraftState {
    state.squawk = Some(code.parse().unwrap());
    state
}

#[tokio::test]
async fn the_squawk_is_reported_or_null() {
    let feed = TestFeed::new();
    feed.ingest(&snapshot(
        0,
        vec![
            squawking(state("3c6444", Some("DLH4AB"), -5, 50.0, 8.5), "7700"),
            squawking(state("3c66b1", Some("DLH9KM"), -5, 50.1, 8.4), "7600"),
            squawking(state("400f01", Some("BAW27X"), -5, 50.3, 8.9), "7500"),
            squawking(state("4ca1b2", Some("RYR12KP"), -5, 50.1, 8.6), "0021"),
            state("a1b2c3", None, -5, 50.0, 8.5),
        ],
    ));

    let body = get(&app(&feed), "/api/v1/live").await.json();

    assert_live_body(&body, "live-emergency.json");
    assert_eq!(
        body["upd"]["sq"],
        json!(["7700", "7600", "7500", "0021", null]),
        "four digits, leading zeros kept"
    );
}

#[tokio::test]
async fn a_code_change_without_a_new_position_is_in_the_next_delta() {
    let feed = TestFeed::new();
    let aircraft = || state("3c6444", Some("DLH4AB"), -5, 50.0, 8.5);
    feed.ingest(&snapshot(0, vec![squawking(aircraft(), "1000")]));
    let app = app(&feed);

    // Later contact, same position report: only the code is new.
    let mut later = squawking(aircraft(), "7700");
    later.last_contact_at = at(9);
    feed.ingest(&snapshot(10, vec![later]));

    let body = get(&app, "/api/v1/live?since=1").await.json();
    assert_eq!(body["full"], false);
    assert_eq!(ids(&body), ["3c6444"]);
    assert_eq!(body["upd"]["sq"], json!(["7700"]));
    assert_eq!(body["upd"]["t"], json!([T0 - 5]));
}

#[tokio::test]
async fn since_outside_the_kept_window_gets_a_full_snapshot() {
    let feed = TestFeed::new();
    for i in 0..14 {
        let lon = 3.0 + 0.01 * f64::from(i);
        let time = i64::from(i) * 10;
        feed.ingest(&snapshot(
            time,
            vec![state("3c6444", Some("DLH4AB"), time - 1, 46.0, lon)],
        ));
    }
    feed.set_status(live_status(at(130), Status::Ok, 30));
    let app = app(&feed);

    for since in [0, 1, 15, 1_000] {
        let body = get(&app, &format!("/api/v1/live?since={since}"))
            .await
            .json();
        assert_eq!(body["full"], true, "since={since}");
        assert_eq!(body["epoch"], 14);
        assert_live_body(&body, "live-full.json");
    }
    // 12 epochs back is still a delta.
    let body = get(&app, "/api/v1/live?since=2").await.json();
    assert_eq!(body["full"], false);
}

#[tokio::test]
async fn a_matching_etag_gets_304_until_the_epoch_changes() {
    let feed = TestFeed::new();
    feed.ingest(&first_snapshot());
    let app = app(&feed);
    let first = get(&app, "/api/v1/live?bbox=-10,40,20,55").await;
    let etag = first.header(header::ETAG).unwrap().to_owned();

    let conditional = |path: &str, tag: &str| {
        Request::get(path)
            .header(header::IF_NONE_MATCH, tag)
            .body(Body::empty())
            .unwrap()
    };
    let not_modified = send(
        &app,
        conditional("/api/v1/live?bbox=-10,40,20,55&since=1", &etag),
    )
    .await;
    assert_eq!(not_modified.status, StatusCode::NOT_MODIFIED);
    assert_eq!(not_modified.header(header::ETAG), Some(etag.as_str()));
    assert_eq!(not_modified.body, Vec::<u8>::new());

    // Another view is another representation.
    let other_view = send(
        &app,
        conditional("/api/v1/live?bbox=0,40,20,55&since=1", &etag),
    )
    .await;
    assert_eq!(other_view.status, StatusCode::OK);
    // A status change is visible at once.
    feed.set_status(live_status(at(5), Status::Degraded, 60));
    let degraded = send(
        &app,
        conditional("/api/v1/live?bbox=-10,40,20,55&since=1", &etag),
    )
    .await;
    assert_eq!(degraded.status, StatusCode::OK);
    assert_eq!(degraded.json()["status"], "degraded");

    feed.set_status(live_status(at(30), Status::Ok, 30));
    feed.ingest(&snapshot(
        30,
        vec![state("3c6444", Some("DLH4AB"), 28, 46.1, 3.0)],
    ));
    let changed = send(
        &app,
        conditional("/api/v1/live?bbox=-10,40,20,55&since=1", &etag),
    )
    .await;
    assert_eq!(changed.status, StatusCode::OK);
    assert_ne!(changed.header(header::ETAG), Some(etag.as_str()));
}

#[tokio::test]
async fn old_positions_are_flagged_stale() {
    let feed = TestFeed::with_retention(600);
    feed.ingest(&snapshot(
        0,
        vec![
            state("3c6444", Some("DLH4AB"), -2, 46.0, 3.0),
            state("3c66b1", Some("DLH9KM"), -1, 50.0, 8.5),
        ],
    ));
    // The upstream stopped answering: 3c6444's position is now 225 s old.
    feed.ingest(&snapshot(
        200,
        vec![state("3c66b1", Some("DLH9KM"), 199, 50.0, 8.4)],
    ));
    feed.set_status(live_status(at(223), Status::Stale, 60));
    let app = app(&feed);

    let body = get(&app, "/api/v1/live").await.json();

    assert_live_body(&body, "live-full.json");
    assert_eq!(body["status"], "stale");
    assert_eq!(body["next_poll_s"], 60);
    assert_eq!(ids(&body), ["3c6444", "3c66b1"]);
    assert_eq!(body["upd"]["stale"], json!([1, 0]));
    if let Some(fixture) = fixture("live-stale.json") {
        assert_eq!(body["status"], fixture["status"]);
    }
}

#[tokio::test]
async fn a_degraded_service_says_so() {
    let feed = TestFeed::new();
    feed.ingest(&first_snapshot());
    feed.set_status(live_status(at(6), Status::Degraded, 120));
    let app = app(&feed);

    let body = get(&app, "/api/v1/live?bbox=-5,40,5,50").await.json();

    assert_live_body(&body, "live-degraded.json");
    assert_eq!(body["status"], "degraded");
    assert_eq!(body["next_poll_s"], 120);
    assert_eq!(ids(&body), ["3c6444"], "only the aircraft inside the box");
}

#[tokio::test]
async fn the_tier_is_reported_and_is_part_of_the_etag() {
    let feed = TestFeed::new();
    feed.ingest(&first_snapshot());
    let app = app(&feed);
    let full = get(&app, "/api/v1/live").await;
    assert_eq!(full.json()["tier"], "full");

    // Slower polling to save credits is not a failure: the status stays
    // `ok` and the tier says why the polls are slower.
    for tier in [Tier::Reduced, Tier::Low] {
        let mut status = live_status(at(1), Status::Ok, 30);
        status.tier = tier;
        feed.set_status(status);

        let reply = get(&app, "/api/v1/live").await;

        let body = reply.json();
        assert_valid("LiveResponse", &body);
        assert_eq!(body["tier"], tier.to_string());
        assert_eq!(body["status"], "ok");
        assert_ne!(
            reply.header(header::ETAG),
            full.header(header::ETAG),
            "a client that holds the {tier} tier does not get 304 for another"
        );
    }
}

#[tokio::test]
async fn bbox_filters_and_sel_is_always_included() {
    let feed = TestFeed::new();
    feed.ingest(&first_snapshot());
    let app = app(&feed);

    // A box around Frankfurt; 3c6444 is over France, outside it.
    let body = get(&app, "/api/v1/live?bbox=8,49,9,51&sel=3c6444")
        .await
        .json();
    assert_live_body(&body, "live-full.json");
    assert_eq!(ids(&body), ["3c6444", "4ca1b2", "a1b2c3"]);
    let body = get(&app, "/api/v1/live?bbox=8,49,9,51").await.json();
    assert_eq!(ids(&body), ["4ca1b2", "a1b2c3"]);

    // In a delta, the selected aircraft is included even if unchanged,
    // with its metadata.
    feed.ingest(&snapshot(
        30,
        vec![state("4ca1b2", Some("RYR12KP"), 29, 50.2, 8.7)],
    ));
    let body = get(&app, "/api/v1/live?bbox=8,49,9,51&since=1&sel=3c6444")
        .await
        .json();
    assert_live_body(&body, "live-delta.json");
    assert_eq!(ids(&body), ["3c6444", "4ca1b2"]);
    assert!(body["meta"].get("3c6444").is_some());
    let body = get(&app, "/api/v1/live?since=1&sel=3c6444").await.json();
    assert_eq!(ids(&body), ["3c6444", "4ca1b2"], "whole world, with sel");
    let body = get(&app, "/api/v1/live?since=1").await.json();
    assert_eq!(ids(&body), ["4ca1b2"], "whole world, no sel");
}

#[tokio::test]
async fn an_aircraft_leaving_the_box_is_removed_in_a_delta() {
    let feed = TestFeed::new();
    feed.ingest(&snapshot(
        0,
        vec![state("4ca1b2", Some("RYR12KP"), -1, 50.0, 8.99)],
    ));
    let app = app(&feed);
    assert_eq!(
        ids(&get(&app, "/api/v1/live?bbox=8,49,9,51").await.json()),
        ["4ca1b2"]
    );

    feed.ingest(&snapshot(
        30,
        vec![state("4ca1b2", Some("RYR12KP"), 29, 50.0, 9.05)],
    ));
    let body = get(&app, "/api/v1/live?bbox=8,49,9,51&since=1")
        .await
        .json();

    assert_live_body(&body, "live-delta.json");
    assert_eq!(ids(&body), Vec::<&str>::new());
    assert_eq!(body["rm"], json!(["4ca1b2"]));
}

#[tokio::test]
async fn every_request_registers_its_viewer() {
    let feed = TestFeed::new();
    feed.ingest(&first_snapshot());
    let app = app(&feed);

    get(&app, "/api/v1/live?bbox=8,49,9,51&sel=3c6444").await;
    send(
        &app,
        Request::get("/api/v1/live")
            .header("X-Viewer-Id", "tab-42")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    // An invalid id falls back to the hash.
    send(
        &app,
        Request::get("/api/v1/live")
            .header("X-Viewer-Id", "not valid!")
            .body(Body::empty())
            .unwrap(),
    )
    .await;

    let viewers = feed.viewers();
    assert_eq!(viewers.len(), 3);
    let (id, view, selected) = &viewers[0];
    assert!(id.starts_with("h:"), "{id}");
    assert_eq!(*view, BoundingBox::new(49.0, 8.0, 51.0, 9.0).unwrap());
    assert_eq!(*selected, Some(position(46.0, 3.0)));
    assert_eq!(viewers[1].0, "v:tab-42");
    assert_eq!(
        viewers[1].1,
        BoundingBox::new(-90.0, -180.0, 90.0, 180.0).unwrap()
    );
    assert_eq!(viewers[1].2, None);
    assert_eq!(viewers[2].0, viewers[0].0, "same client, same hash");
}

#[tokio::test]
async fn bad_queries_are_400_in_the_error_shape() {
    let feed = TestFeed::new();
    feed.ingest(&first_snapshot());
    let app = app(&feed);

    for query in [
        "time=1797432608",
        "t=5",
        "from=1&to=2",
        "zoom=3",
        "bbox=170,-10,-170,10",
        "bbox=1,2,3",
        "since=-1",
        "since=abc",
        "sel=3C6444",
        "since=1&since=2",
    ] {
        let reply = get(&app, &format!("/api/v1/live?{query}")).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{query}");
        let body = reply.json();
        assert_eq!(body["error"]["code"], "bad_request", "{query}");
        assert_valid("Error", &body);
    }
    let body = get(&app, "/api/v1/live?time=1797432608").await.json();
    if let Some(fixture) = fixture("error-bad_request.json") {
        assert_eq!(body, fixture, "the time parameter message is the fixture's");
    }
    assert_eq!(feed.viewers().len(), 0, "a rejected request is no viewer");
}

#[tokio::test]
async fn without_a_snapshot_the_answer_is_503() {
    let feed = TestFeed::new();
    let app = app(&feed);

    let cold = get(&app, "/api/v1/live").await;
    assert_eq!(cold.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(cold.header(header::RETRY_AFTER), Some("2"));
    let body = cold.json();
    assert_eq!(body["error"]["code"], "upstream_unavailable");
    assert_valid("ErrorUnavailable", &body);
    assert_eq!(
        feed.viewers().len(),
        1,
        "the viewer counts, so polling starts"
    );

    let mut failed = live_status(at(0), Status::Degraded, 30);
    failed.last_fetch.ok = Some(false);
    feed.set_status(failed);
    let reply = get(&app, "/api/v1/live").await;
    assert_eq!(reply.header(header::RETRY_AFTER), Some("30"));
    assert_eq!(reply.json()["error"]["code"], "upstream_unavailable");

    let mut exhausted = live_status(at(0), Status::Stale, 3600);
    exhausted.tier = Tier::Exhausted;
    feed.set_status(exhausted);
    let reply = get(&app, "/api/v1/live").await;
    assert_eq!(reply.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(reply.header(header::RETRY_AFTER), Some("3600"));
    let body = reply.json();
    assert_eq!(body["error"]["code"], "budget_exhausted");
    assert_valid("ErrorUnavailable", &body);
}

#[tokio::test]
async fn without_a_live_feed_the_answer_is_503() {
    let app = api::router(AppState::new(Arc::new(NotStarted), BuildInfo::from_crate()));
    let reply = get(&app, "/api/v1/live").await;
    assert_eq!(reply.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_valid("ErrorUnavailable", &reply.json());
}

#[tokio::test]
async fn live_is_gzipped_when_the_client_accepts_it() {
    let feed = TestFeed::new();
    feed.ingest(&first_snapshot());
    let app = app(&feed);

    let reply = send(
        &app,
        Request::get("/api/v1/live")
            .header(header::ACCEPT_ENCODING, "gzip")
            .body(Body::empty())
            .unwrap(),
    )
    .await;

    assert_eq!(reply.header(header::CONTENT_ENCODING), Some("gzip"));
    let mut text = String::new();
    flate2::read::GzDecoder::new(reply.body.as_slice())
        .read_to_string(&mut text)
        .unwrap();
    let body: Value = serde_json::from_str(&text).unwrap();
    assert_live_body(&body, "live-full.json");
}

#[tokio::test]
async fn whole_world_bodies_are_shared_but_server_time_is_fresh() {
    let feed = TestFeed::new();
    feed.ingest(&first_snapshot());
    let app = app(&feed);

    let first = get(&app, "/api/v1/live").await.json();
    feed.set_status(live_status(at(1), Status::Ok, 30));
    let second = get(&app, "/api/v1/live").await.json();

    assert_eq!(first["upd"], second["upd"]);
    assert_eq!(first["meta"], second["meta"]);
    assert_eq!(first["server_time"], json!(T0));
    assert_eq!(second["server_time"], json!(T0 + 1));
}

// ---- B-8: a slow poller and an aircraft leaving the box -----------------------

/// Whether a client that applies `body` stops showing `id`: a delta lists it
/// in `rm`, a full snapshot leaves it out of `upd`.
fn stops_showing(body: &Value, id: &str) -> bool {
    if body["full"] == json!(true) {
        !ids(body).contains(&id)
    } else {
        body["rm"].as_array().unwrap().contains(&json!(id))
    }
}

/// B-8: the viewer saw the aircraft inside its box, then `gap` upstream
/// samples arrive, all outside the box, before the viewer polls again.
async fn poll_after_leaving_the_box(gap: i64) -> Value {
    let feed = TestFeed::with_retention(600);
    feed.ingest(&snapshot(
        0,
        vec![state("4ca1b2", Some("RYR12KP"), -1, 50.0, 8.99)],
    ));
    let app = app(&feed);
    let first = get(&app, "/api/v1/live?bbox=8,49,9,51").await.json();
    assert_eq!(ids(&first), ["4ca1b2"]);
    assert_eq!(first["epoch"], 1);

    // Eastwards at about 140 m/s, one sample every 30 s.
    for step in 1..=gap {
        #[allow(clippy::cast_precision_loss)]
        let lon = 0.06f64.mul_add(step as f64, 8.99);
        feed.ingest(&snapshot(
            30 * step,
            vec![state("4ca1b2", Some("RYR12KP"), 30 * step - 1, 50.0, lon)],
        ));
    }
    feed.set_status(live_status(at(30 * gap), Status::Ok, 30));
    let body = get(&app, "/api/v1/live?bbox=8,49,9,51&since=1")
        .await
        .json();
    assert_live_body(
        &body,
        if body["full"] == json!(true) {
            "live-full.json"
        } else {
            "live-delta.json"
        },
    );
    body
}

#[tokio::test]
async fn an_aircraft_leaving_the_box_is_removed_whatever_the_poll_gap() {
    let mut ghosts = Vec::new();
    for gap in [1, 2, 3, 4, 10, 12, 13] {
        let body = poll_after_leaving_the_box(gap).await;
        assert_eq!(ids(&body), Vec::<&str>::new(), "gap {gap}: {body}");
        if !stops_showing(&body, "4ca1b2") {
            ghosts.push(format!(
                "gap {gap}: full={} rm={}",
                body["full"], body["rm"]
            ));
        }
    }
    assert!(
        ghosts.is_empty(),
        "the client keeps showing 4ca1b2 after it left the box:\n{}",
        ghosts.join("\n")
    );
}

#[tokio::test]
async fn an_aircraft_whose_track_restarts_outside_the_box_is_removed() {
    let feed = TestFeed::with_retention(600);
    feed.ingest(&snapshot(
        0,
        vec![state("4ca1b2", Some("RYR12KP"), -1, 50.0, 8.5)],
    ));
    let app = app(&feed);
    let first = get(&app, "/api/v1/live?bbox=8,49,9,51").await.json();
    assert_eq!(ids(&first), ["4ca1b2"]);

    // Two positions 250 km away are rejected as implausible: nothing changes.
    for step in 1..=2 {
        feed.ingest(&snapshot(
            30 * step,
            vec![state("4ca1b2", Some("RYR12KP"), 30 * step - 1, 50.0, 12.0)],
        ));
    }
    let body = get(&app, "/api/v1/live?bbox=8,49,9,51&since=1")
        .await
        .json();
    assert_eq!(body["epoch"], 3);
    assert_eq!(body["full"], false);
    assert_eq!(ids(&body), Vec::<&str>::new());
    assert_eq!(body["rm"], json!([]));

    // The third makes the store restart the track there, outside the box.
    feed.ingest(&snapshot(
        90,
        vec![state("4ca1b2", Some("RYR12KP"), 89, 50.0, 12.0)],
    ));
    let world = get(&app, "/api/v1/live").await.json();
    assert_eq!(
        world["upd"]["lon"][0].as_f64(),
        Some(12.0),
        "the track restarted"
    );
    let body = get(&app, "/api/v1/live?bbox=8,49,9,51&since=3")
        .await
        .json();

    assert_eq!(ids(&body), Vec::<&str>::new());
    assert!(
        stops_showing(&body, "4ca1b2"),
        "the client keeps showing 4ca1b2 after its track restarted outside the box: {body}"
    );
}

/// B-8: a delta for a viewer three epochs behind would have to name every
/// updated aircraft outside the box in `rm`. The box's full snapshot is
/// smaller: about 3.5 kB against 93 kB with 10,000 aircraft tracked.
#[tokio::test]
async fn a_bbox_viewer_too_far_behind_gets_a_full_snapshot_not_a_long_rm() {
    let fleet = |step: i64| -> Vec<AircraftState> {
        let mut states = vec![state("4ca1b2", Some("RYR12KP"), 30 * step - 1, 50.0, 8.5)];
        for i in 0..20 {
            #[allow(clippy::cast_precision_loss)]
            let lon = 0.01f64.mul_add(step as f64, -100.0);
            states.push(state(
                &format!("a000{i:02x}"),
                None,
                30 * step - 1,
                40.0 + f64::from(i),
                lon,
            ));
        }
        states
    };
    let feed = TestFeed::with_retention(600);
    for step in 0..4 {
        feed.ingest(&snapshot(30 * step, fleet(step)));
    }
    feed.set_status(live_status(at(90), Status::Ok, 30));
    let app = app(&feed);

    // Two epochs behind: every aircraft still holds the position it had.
    let body = get(&app, "/api/v1/live?bbox=8,49,9,51&since=2")
        .await
        .json();
    assert_eq!(body["full"], false);
    assert_eq!(ids(&body), ["4ca1b2"]);
    assert_eq!(body["rm"], json!([]));

    // Three epochs behind, with the store keeping three positions.
    let body = get(&app, "/api/v1/live?bbox=8,49,9,51&since=1")
        .await
        .json();
    assert_live_body(&body, "live-full.json");
    assert_eq!(body["full"], true);
    assert_eq!(ids(&body), ["4ca1b2"]);
    assert_eq!(body["rm"], json!([]));

    // Without a box nothing leaves it: the whole-world delta stays a delta.
    let body = get(&app, "/api/v1/live?since=1").await.json();
    assert_eq!(body["full"], false);
    assert_eq!(body["upd"]["id"].as_array().unwrap().len(), 21);
}

// ---- /followed (F-21) --------------------------------------------------------

#[tokio::test]
async fn followed_returns_only_the_named_aircraft_and_renews_the_lease() {
    let feed = TestFeed::new();
    feed.ingest(&first_snapshot());
    let app = app(&feed);

    let request = Request::get("/api/v1/followed?ids=a1b2c3,3c6444,ffffff,3c6444")
        .header("X-Viewer-Id", "page-1")
        .body(Body::empty())
        .unwrap();
    let reply = send(&app, request).await;

    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.header(header::CACHE_CONTROL), Some("no-store"));
    let body = reply.json();
    assert_live_body(&body, "followed.json");
    assert_eq!(
        ids(&body),
        ["3c6444", "a1b2c3"],
        "an absent one is left out"
    );
    assert_eq!(body["full"], true);
    assert_eq!(body["rm"], json!([]));
    assert_eq!(body["next_poll_s"], 300);
    assert_eq!(body["upd"]["gnd"], json!([0, 1]));
    assert_eq!(
        *feed.follows.lock().unwrap(),
        [(
            "v:page-1".to_owned(),
            BTreeSet::from([icao("3c6444"), icao("a1b2c3"), icao("ffffff")])
        )]
    );
    assert!(feed.viewers().is_empty(), "a follower is not a viewer");
}

#[tokio::test]
async fn an_empty_followed_list_releases_the_lease() {
    let feed = TestFeed::new();
    let app = app(&feed);
    let reply = get(&app, "/api/v1/followed?ids=").await;
    assert_eq!(reply.status, StatusCode::NO_CONTENT);
    assert_eq!(reply.body, [] as [u8; 0]);
    let follows = feed.follows.lock().unwrap();
    assert_eq!(follows.len(), 1);
    assert!(follows[0].1.is_empty());
}

#[tokio::test]
async fn followed_rejects_bad_queries_without_a_lease() {
    let feed = TestFeed::new();
    feed.ingest(&first_snapshot());
    let app = app(&feed);
    for query in [
        "",
        "?ids=3C6444",
        "?ids=3c644",
        "?ids=3c6444,",
        "?ids=3c6444&ids=a1b2c3",
        "?ids=3c6444&time=1",
        "?ids=000001,000002,000003,000004,000005,000006",
    ] {
        let reply = get(&app, &format!("/api/v1/followed{query}")).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{query}");
        assert_valid("Error", &reply.json());
    }
    assert!(feed.follows.lock().unwrap().is_empty());
}

#[tokio::test]
async fn followed_without_a_snapshot_is_unavailable() {
    let feed = TestFeed::new();
    let app = app(&feed);
    let reply = get(&app, "/api/v1/followed?ids=3c6444").await;
    assert_eq!(reply.status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(reply.header(header::RETRY_AFTER).is_some());
    assert_valid("ErrorUnavailable", &reply.json());
}
