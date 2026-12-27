//! F-24: statistics of the global snapshot, and `GET /api/v1/stats`.
//!
//! The expected numbers are written out by hand, or come from the contract
//! fixture and the client's own taxonomy. The poll tests run the real
//! [`LiveService`] on tokio's paused clock with a scripted source: no
//! network, no credits.

use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode, header};
use http_body_util::BodyExt;
use jiff::{SignedDuration, Timestamp};
use serde_json::{Value, json};
use tower::ServiceExt;

use sky_karen::api::{self, AppState, BuildInfo, NotStarted};
use sky_karen::domain::{
    AircraftState, BoundingBox, Callsign, Icao24, Latitude, Longitude, Meters, MetersPerSecond,
    Position, Snapshot,
};
use sky_karen::enrichment::{AircraftDb, StaticData};
use sky_karen::live::governor::{Lane, Poll, PollKind};
use sky_karen::live::{
    Clock, LiveConfig, LiveData, LiveService, LockedData, StatesSource, StoreConfig, TrailConfig,
};
use sky_karen::opensky::{self, Area, StatesQuery};
use sky_karen::stats::{Category, LatestStats, StatsData, category_of, country_at};

const T0: i64 = 1_797_432_605;

fn at(seconds: i64) -> Timestamp {
    Timestamp::from_second(T0 + seconds).unwrap()
}

fn position(lat: f64, lon: f64) -> Position {
    Position {
        latitude: Latitude::from_degrees(lat).unwrap(),
        longitude: Longitude::from_degrees(lon).unwrap(),
    }
}

/// An airborne aircraft that reports only where it is.
fn state(hex: &str, callsign: &str, lat: f64, lon: f64) -> AircraftState {
    AircraftState {
        icao24: hex.parse().unwrap(),
        callsign: Callsign::new(callsign),
        origin_country: None,
        last_position_at: Some(at(-5)),
        last_contact_at: at(0),
        position: Some(position(lat, lon)),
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
    }
}

fn reporting(mut s: AircraftState, alt: Option<f64>, gs: f64, squawk: &str) -> AircraftState {
    s.barometric_altitude = alt.map(Meters);
    s.ground_speed = Some(MetersPerSecond(gs));
    s.squawk = squawk.parse().ok();
    s
}

/// The aircraft of `contracts/fixtures/v1/stats.json`.
fn fixture_sky() -> Vec<AircraftState> {
    let mut parked = reporting(state("a1b2c3", "", 50.04981, 8.57004), None, 0.0, "");
    parked.on_ground = true;
    let mut stale = reporting(
        state("111111", "DLH9", 50.0, 8.0),
        Some(12_000.0),
        300.0,
        "",
    );
    stale.last_position_at = Some(at(-10));
    let mut lost = state("222222", "DLH8", 0.0, 0.0);
    lost.position = None;
    vec![
        reporting(
            state("3c6444", "DLH4AB", 50.034_12, 8.560_21),
            Some(10_668.0),
            231.5,
            "1000",
        ),
        reporting(
            state("4ca1b2", "RYR12KP", 50.112_36, 8.682_21),
            Some(3_352.8),
            154.3,
            "2215",
        ),
        parked,
        reporting(
            state("ae1234", "RCH204", 39.1, -98.5),
            Some(9_448.8),
            220.0,
            "7700",
        ),
        reporting(
            state("a4d849", "AAL100", 52.2, -41.3),
            Some(11_277.6),
            257.2,
            "1000",
        ),
        reporting(state("a00001", "N1", 40.2, -100.4), None, 51.4, "1200"),
        stale,
        lost,
    ]
}

fn static_data() -> Arc<StaticData> {
    let aircraft = AircraftDb::parse(
        "3C6444;D-AIUA;A320;00;Airbus A320-214;;Lufthansa;\n\
         4CA1B2;EI-ABC;B738;00;Boeing 737-800;;Ryanair;\n\
         A1B2C3;N123AB;;;;;;\n\
         AE1234;00-0001;C17;10;C-17;;;\n\
         A4D849;N401AN;A321;00;Airbus A321;;American Airlines;\n\
         A00001;N1;C172;00;Cessna 172;;;\n"
            .as_bytes(),
    )
    .unwrap();
    Arc::new(StaticData {
        aircraft,
        ..StaticData::default()
    })
}

fn poll(lane: Lane) -> Poll {
    Poll {
        lane,
        query: StatesQuery::latest(Area::Global),
        kind: PollKind::Scheduled,
    }
}

/// The live data as the server wires it, and the router that reads it.
struct Sky {
    data: Box<dyn LiveData>,
    app: axum::Router,
}

impl Sky {
    fn new() -> Self {
        let latest = Arc::new(LatestStats::default());
        let locked = LockedData::new(StoreConfig::default(), TrailConfig::default());
        Self {
            data: Box::new(StatsData::new(locked, static_data(), latest.clone())),
            app: router(latest),
        }
    }

    fn ingest(&self, lane: Lane, time: i64, states: Vec<AircraftState>) {
        let snapshot = Snapshot {
            time: at(time),
            states,
        };
        self.data.ingest(&poll(lane), &snapshot, at(time));
    }

    async fn stats(&self) -> Value {
        let (status, _, body) = get(&self.app, "/api/v1/stats", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }
}

fn router(latest: Arc<LatestStats>) -> axum::Router {
    api::router(AppState::new(Arc::new(NotStarted), BuildInfo::from_crate()).with_stats(latest))
}

async fn get(app: &axum::Router, path: &str, etag: Option<&str>) -> (StatusCode, HeaderMap, Value) {
    let mut request = Request::get(path);
    if let Some(etag) = etag {
        request = request.header(header::IF_NONE_MATCH, etag);
    }
    let response = app
        .clone()
        .oneshot(request.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let (status, headers) = (response.status(), response.headers().clone());
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let body = serde_json::from_slice(&body).unwrap_or(Value::Null);
    (status, headers, body)
}

fn count(items: &Value, id: &str) -> u64 {
    items
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == id)
        .unwrap()["count"]
        .as_u64()
        .unwrap()
}

// ---- Counts and distributions ------------------------------------------------

#[tokio::test]
async fn the_stats_of_a_known_sky_are_those_of_the_contract_fixture() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../contracts/fixtures/v1/stats.json");
    let Ok(text) = std::fs::read_to_string(&path) else {
        // The hermetic Nix build has no contract.
        eprintln!("skipping: {} not found", path.display());
        return;
    };
    let mut expected: Value = serde_json::from_str(&text).unwrap();
    let sky = Sky::new();
    // `111111` is only in the first snapshot, so the second finds it old.
    sky.ingest(Lane::Overview, -10, vec![fixture_sky().remove(6)]);
    let mut later = fixture_sky();
    later.remove(6);
    for s in &mut later {
        s.last_position_at = s
            .last_position_at
            .map(|t| t + SignedDuration::from_secs(60));
    }
    sky.ingest(Lane::Overview, 60, later);

    let mut body = sky.stats().await;
    assert_eq!(body["epoch"], 2);
    assert_eq!(body["snapshot_time"].as_f64(), Some(1_797_432_665.0));
    assert_eq!(body["status"], "stale", "NotStarted reports stale");
    for field in ["epoch", "server_time", "snapshot_time", "status"] {
        assert!(body[field].take() != Value::Null, "{field}");
        expected[field] = Value::Null;
    }
    // Compare numbers as f64: the fixture writes 10668, the server 10668.0.
    assert_eq!(numbers(body), numbers(expected));
}

fn numbers(value: Value) -> Value {
    match value {
        Value::Number(n) => json!(n.as_f64()),
        Value::Array(items) => items.into_iter().map(numbers).collect(),
        Value::Object(map) => map.into_iter().map(|(k, v)| (k, numbers(v))).collect(),
        other => other,
    }
}

/// `total`, `stale` and `without_position` of the last global snapshot.
async fn counted(sky: &Sky) -> [u64; 3] {
    let aircraft = &sky.stats().await["aircraft"];
    ["total", "stale", "without_position"].map(|key| aircraft[key].as_u64().unwrap())
}

/// `s` with a position of second `time`.
fn positioned_at(mut s: AircraftState, time: i64) -> AircraftState {
    s.last_position_at = Some(at(time));
    s
}

fn without_position(mut s: AircraftState) -> AircraftState {
    s.position = None;
    s
}

#[tokio::test]
async fn each_aircraft_is_counted_once() {
    let sky = Sky::new();
    let a = || positioned_at(state("000001", "", 0.0, 0.0), 0);
    sky.ingest(Lane::Overview, 0, vec![a()]);
    assert_eq!(counted(&sky).await, [1, 0, 0]);
    // Its last position is still fresh: it counts, and is not left out too.
    sky.ingest(Lane::Overview, 10, vec![without_position(a())]);
    assert_eq!(counted(&sky).await, [1, 0, 0]);
    // The same aircraft with an old position: left out, for one reason.
    sky.ingest(Lane::Overview, 90, vec![without_position(a())]);
    assert_eq!(counted(&sky).await, [0, 1, 0]);
    // After the retention time no position is known.
    sky.ingest(Lane::Overview, 700, vec![without_position(a())]);
    assert_eq!(counted(&sky).await, [0, 0, 1]);
}

#[tokio::test]
async fn an_aircraft_first_seen_with_an_old_position_is_stale() {
    let sky = Sky::new();
    let old = positioned_at(state("000001", "", 0.0, 0.0), 0);
    let lost = without_position(state("000002", "", 0.0, 0.0));
    // Repeated rows of one address are one aircraft.
    let rows = vec![
        without_position(old.clone()),
        old.clone(),
        old,
        lost.clone(),
        lost,
    ];
    sky.ingest(Lane::Overview, 100, rows);
    assert_eq!(counted(&sky).await, [0, 1, 1]);
}

#[tokio::test]
async fn unknown_values_are_in_no_extreme_and_no_band() {
    let sky = Sky::new();
    let mut parked = reporting(state("000003", "", 0.0, 0.0), Some(4_000.0), 400.0, "");
    parked.on_ground = true;
    let nan = reporting(state("000004", "", 0.0, 0.0), Some(f64::NAN), -1.0, "");
    let known = reporting(state("000002", "", 0.0, 0.0), Some(100.0), 60.0, "");
    let blank = state("000001", "", 0.0, 0.0);
    sky.ingest(Lane::Overview, 0, vec![blank, known, parked, nan]);
    let body = sky.stats().await;
    for list in ["highest", "fastest"] {
        let ids: Vec<_> = body[list].as_array().unwrap().iter().collect();
        assert_eq!(ids.len(), 1, "{list}: {ids:?}");
        assert_eq!(ids[0]["icao24"], "000002", "{list}");
    }
    assert_eq!(body["altitude"]["unknown"], 2);
    assert_eq!(body["speed"]["known"], 2);
    assert_eq!(body["speed"]["unknown"], 2);
    assert_eq!(body["types"]["unknown"], 4);
    assert_eq!(body["operators"]["unknown"], 3, "airborne only");
    assert_eq!(count(&body["categories"], "unknown"), 4);
    assert_eq!(body["emergencies"]["unknown"], 4);
}

#[tokio::test]
async fn a_band_holds_its_lower_end() {
    let sky = Sky::new();
    // 10,000 ft is 3,048 m, 40,000 ft is 12,192 m; below sea level is low.
    let states = [-30.0, 3_047.0, 3_048.0, 12_191.0, 12_192.0]
        .iter()
        .enumerate()
        .map(|(i, alt)| {
            let s = state(&format!("00000{i}"), "", 0.0, 0.0);
            reporting(s, Some(*alt), 60.0, "")
        })
        .collect();
    sky.ingest(Lane::Overview, 0, states);
    let bands = &sky.stats().await["altitude"]["bands"];
    let counts: Vec<u64> = bands
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["count"].as_u64().unwrap())
        .collect();
    assert_eq!(counts, [0, 2, 1, 0, 1, 1]);
}

#[test]
fn the_taxonomy_answers_as_the_client_does() {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/stats/taxonomy-cases.json")).unwrap();
    let ids: Vec<&str> = Category::ALL.iter().map(|c| c.as_str()).collect();
    assert_eq!(json!(ids), fixture["categories"]);
    let cases = fixture["cases"].as_array().unwrap();
    assert!(cases.len() > 300);
    for case in cases {
        let icao24: Icao24 = case[0].as_str().unwrap().parse().unwrap();
        let category = category_of(icao24, case[1].as_str(), case[2].as_str());
        assert_eq!(category.as_str(), case[3], "{case}");
    }
}

#[test]
fn countries_come_from_the_position() {
    for (lat, lon, country) in [
        (50.03, 8.57, Some("Germany")),
        (39.1, -98.5, Some("United States of America")),
        (-33.9, 151.0, Some("Australia")),
        (-17.8, 178.0, Some("Fiji")),
        (67.0, 179.0, Some("Russia")),
        (66.5, -174.0, Some("Russia")),
        (62.0, 100.0, Some("Russia")),
        (52.2, -41.3, None),
        (0.0, 0.0, None),
        (-90.0, -180.0, Some("Antarctica")),
        (90.0, 180.0, None),
    ] {
        assert_eq!(country_at(position(lat, lon)), country, "{lat}, {lon}");
    }
}

#[tokio::test]
async fn the_result_stays_small_for_a_full_sky() {
    let sky = Sky::new();
    let letters = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let states = (0..20_000_u32)
        .map(|i| {
            let letter = |n: u32| char::from(letters[(n % 26) as usize]);
            let callsign = format!("{}{}{}1", letter(i), letter(i / 26), letter(i / 676));
            let lat = f64::from(i % 160) - 80.0;
            let lon = f64::from(i % 350) - 175.0;
            let s = state(&format!("{i:06x}"), &callsign, lat, lon);
            reporting(s, Some(f64::from(i % 13_000)), f64::from(i % 300), "7600")
        })
        .collect();
    sky.ingest(Lane::Overview, 0, states);
    let body = sky.stats().await;
    assert_eq!(body["aircraft"]["total"], 20_000);
    let sum: u64 = body["categories"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["count"].as_u64().unwrap())
        .sum();
    assert_eq!(sum, 20_000);
    assert_eq!(body["operators"]["top"].as_array().unwrap().len(), 10);
    assert_eq!(body["countries"]["top"].as_array().unwrap().len(), 10);
    assert_eq!(body["highest"].as_array().unwrap().len(), 5);
    assert_eq!(body["emergencies"]["count"], 20_000);
    assert_eq!(
        body["emergencies"]["aircraft"].as_array().unwrap().len(),
        20
    );
    let size = body.to_string().len();
    assert!(size < 10_000, "{size} bytes");
}

// ---- The endpoint ------------------------------------------------------------

#[tokio::test]
async fn only_a_global_snapshot_changes_the_stats() {
    let sky = Sky::new();
    let (status, headers, body) = get(&sky.app, "/api/v1/stats", None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["error"]["code"], "upstream_unavailable");
    assert!(headers.contains_key(header::RETRY_AFTER));

    sky.ingest(Lane::Focus, 0, fixture_sky());
    let (status, _, _) = get(&sky.app, "/api/v1/stats", None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "a focus box only");

    sky.ingest(Lane::Overview, 1, fixture_sky());
    let first = sky.stats().await;
    sky.ingest(Lane::Focus, 2, vec![state("abcdef", "", 1.0, 1.0)]);
    let second = sky.stats().await;
    assert_eq!(first["aircraft"], second["aircraft"]);
    assert_eq!(first["snapshot_time"], second["snapshot_time"]);
    assert_eq!(first["epoch"], 2);
    assert_eq!(second["epoch"], 2);
}

#[tokio::test]
async fn an_unchanged_snapshot_is_304_and_a_query_is_400() {
    let sky = Sky::new();
    sky.ingest(Lane::Overview, 0, fixture_sky());
    let (_, headers, _) = get(&sky.app, "/api/v1/stats", None).await;
    assert_eq!(headers[header::CACHE_CONTROL], "no-cache");
    let etag = headers[header::ETAG].to_str().unwrap().to_owned();
    let (status, headers, body) = get(&sky.app, "/api/v1/stats", Some(&etag)).await;
    assert_eq!(status, StatusCode::NOT_MODIFIED);
    assert_eq!(headers[header::ETAG].to_str().unwrap(), etag);
    assert_eq!(body, Value::Null);

    sky.ingest(Lane::Overview, 30, fixture_sky());
    let (status, _, _) = get(&sky.app, "/api/v1/stats", Some(&etag)).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, body) = get(&sky.app, "/api/v1/stats?bbox=1,2,3,4", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"]["code"], "bad_request");
}

/// What any delivery of the statistics relies on, by poll or by push: see
/// "Delivery" in `src/stats/mod.rs`.
#[test]
fn one_immutable_value_replaces_the_last_per_global_snapshot() {
    let latest = Arc::new(LatestStats::default());
    let locked = LockedData::new(StoreConfig::default(), TrailConfig::default());
    let data = StatsData::new(locked, static_data(), latest.clone());
    let ingest = |lane, time| {
        let states = fixture_sky();
        let snapshot = Snapshot {
            time: at(time),
            states,
        };
        data.ingest(&poll(lane), &snapshot, at(time)).epoch
    };
    ingest(Lane::Focus, 0);
    assert!(latest.get().is_none(), "nothing to deliver yet");

    let epoch = ingest(Lane::Overview, 1);
    let first = latest.get().unwrap();
    assert_eq!((first.epoch, first.snapshot_time), (epoch, at(1)));
    ingest(Lane::Focus, 2);
    assert!(
        Arc::ptr_eq(&first, &latest.get().unwrap()),
        "no new event for a focus poll or a read"
    );

    let kept = first.as_ref().clone();
    let epoch = ingest(Lane::Overview, 3);
    let second = latest.get().unwrap();
    assert_eq!((second.epoch, second.snapshot_time), (epoch, at(3)));
    assert!(second.epoch > first.epoch, "the key orders the values");
    assert_eq!(*first, kept, "a slow reader keeps a whole value");
}

// ---- Upstream requests ---------------------------------------------------------

#[derive(Clone)]
struct TokioClock(tokio::time::Instant);

impl Clock for TokioClock {
    fn now(&self) -> Timestamp {
        at(0) + SignedDuration::try_from(self.0.elapsed()).unwrap()
    }
}

/// Answers every poll at once and records it.
struct Recorder {
    clock: TokioClock,
    polls: Arc<Mutex<Vec<(Timestamp, Poll)>>>,
}

impl StatesSource for Recorder {
    fn states(&self, poll: &Poll) -> impl Future<Output = Result<Snapshot, opensky::Error>> + Send {
        let time = self.clock.now();
        self.polls.lock().unwrap().push((time, *poll));
        let mut states = fixture_sky();
        for s in &mut states {
            s.last_position_at = Some(time);
        }
        async move { Ok(Snapshot { time, states }) }
    }

    fn remaining_credits(&self) -> Option<u32> {
        None
    }
}

/// Ten minutes with a viewer in the first five. With `dashboard`, `/stats` is
/// read every second, before the first viewer and after the last one too.
/// Returns every upstream poll and the last answer of `/stats`.
async fn session(viewer: bool, dashboard: bool) -> (Vec<(Timestamp, Poll)>, StatusCode, Value) {
    let clock = TokioClock(tokio::time::Instant::now());
    let polls = Arc::new(Mutex::new(Vec::new()));
    let source = Recorder {
        clock: clock.clone(),
        polls: polls.clone(),
    };
    let latest = Arc::new(LatestStats::default());
    let mut service = LiveService::with_clock(source, LiveConfig::default(), 7, clock).unwrap();
    if dashboard {
        service = service.map_data(|inner| StatsData::new(inner, static_data(), latest.clone()));
    }
    let service = Arc::new(service);
    let task = service.spawn();
    let app =
        api::router(AppState::new(service.clone(), BuildInfo::from_crate()).with_stats(latest));
    let germany = BoundingBox::new(47.0, 5.0, 55.0, 15.0).unwrap();
    let mut last = (StatusCode::OK, Value::Null);
    for second in 0..600 {
        if dashboard {
            let (status, _, body) = get(&app, "/api/v1/stats", None).await;
            last = (status, body);
        }
        if viewer && (5..300).contains(&second) && second % 10 == 0 {
            service.register_viewer("v", germany, Some(position(50.0, 8.6)));
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    task.abort();
    let polls = polls.lock().unwrap().clone();
    (polls, last.0, last.1)
}

#[tokio::test(start_paused = true)]
async fn the_dashboard_adds_and_moves_no_upstream_request() {
    let (without, _, _) = session(true, false).await;
    let (with, status, body) = session(true, true).await;
    assert!(without.len() > 20, "the session polls: {}", without.len());
    let offset = |polls: &[(Timestamp, Poll)]| -> Vec<(i64, Poll)> {
        polls
            .iter()
            .map(|(time, poll)| (time.as_second() - T0, *poll))
            .collect()
    };
    assert_eq!(offset(&with), offset(&without));
    // Five minutes after the last viewer: the old numbers, marked as old.
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["status"], "stale");
    let snapshot_time = body["snapshot_time"].as_f64().unwrap();
    let last_global = with
        .iter()
        .rfind(|(_, poll)| poll.lane == Lane::Overview)
        .unwrap();
    let polled = last_global.0.as_duration().as_secs_f64();
    assert!((snapshot_time - polled).abs() < 0.01);
}

#[tokio::test(start_paused = true)]
async fn a_dashboard_without_a_map_viewer_starts_no_poll() {
    let (polls, status, _) = session(false, true).await;
    assert_eq!(polls, []);
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
}
