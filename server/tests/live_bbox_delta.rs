//! B-8: a viewer with a `bbox` that polls slowly must still be told when an
//! aircraft leaves its box.
//!
//! The real [`LiveService`] runs behind the router, on tokio's paused clock,
//! with a scripted states source: one aircraft flying east out of the box.
//! A second viewer keeps the poll loop going while the first one is slow.
//! No network, no credits.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use jiff::{SignedDuration, Timestamp};
use serde_json::{Value, json};
use tower::ServiceExt;

use sky_karen::api::{self, AppState, BuildInfo, NotStarted};
use sky_karen::domain::{AircraftState, Icao24, Latitude, Longitude, Position, Snapshot};
use sky_karen::live::governor::Poll;
use sky_karen::live::{Clock, LiveConfig, LiveService, StatesSource};
use sky_karen::opensky;

const AIRCRAFT: &str = "3c6444";
/// West, south, east, north. The aircraft starts just inside the east edge.
const BBOX: &str = "8,49,9,51";
const START_LON: f64 = 8.95;
/// About 200 m/s at 50° north.
const LON_PER_SECOND: f64 = 0.0028;

/// Wall time from tokio's clock, so it follows paused time.
#[derive(Clone)]
struct TokioClock {
    origin: Timestamp,
    start: tokio::time::Instant,
}

impl Clock for TokioClock {
    fn now(&self) -> Timestamp {
        self.origin + SignedDuration::try_from(self.start.elapsed()).unwrap()
    }
}

/// One aircraft flying east along 50° north, reported where it is now.
struct Eastbound {
    clock: TokioClock,
}

impl StatesSource for Eastbound {
    fn states(
        &self,
        _poll: &Poll,
    ) -> impl Future<Output = Result<Snapshot, opensky::Error>> + Send {
        let clock = self.clock.clone();
        async move {
            let time = clock.now();
            let elapsed = clock.start.elapsed().as_secs_f64();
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
                        longitude: Longitude::from_degrees(
                            LON_PER_SECOND.mul_add(elapsed, START_LON),
                        )
                        .unwrap(),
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
        None
    }
}

struct Live {
    app: axum::Router,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Live {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn start() -> Live {
    let clock = TokioClock {
        origin: "2026-12-19T12:00:00Z".parse().unwrap(),
        start: tokio::time::Instant::now(),
    };
    let source = Eastbound {
        clock: clock.clone(),
    };
    let service =
        Arc::new(LiveService::with_clock(source, LiveConfig::default(), 7, clock).unwrap());
    let task = service.spawn();
    let app = api::router(
        AppState::new(Arc::new(NotStarted), BuildInfo::from_crate()).with_live(service),
    );
    Live { app, task }
}

async fn live(app: &axum::Router, viewer: &str, query: &str) -> Value {
    let request = Request::get(format!("/api/v1/live{query}"))
        .header("x-viewer-id", viewer)
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let json = serde_json::from_slice(&body).unwrap_or(Value::Null);
    assert_eq!(status, StatusCode::OK, "{json}");
    json
}

fn shows(body: &Value, id: &str) -> bool {
    body["upd"]["id"].as_array().unwrap().contains(&json!(id))
}

/// The slow viewer sees the aircraft in its box, then at least `gap`
/// upstream snapshots arrive before it polls again with `since`. Returns the
/// real gap in epochs and that second response.
async fn slow_poll(gap: u64) -> (u64, Value) {
    let service = start();
    let app = &service.app;

    let first = live(app, "slow", &format!("?bbox={BBOX}")).await;
    assert!(shows(&first, AIRCRAFT), "it starts inside the box: {first}");
    let seen = first["epoch"].as_u64().unwrap();

    // Another viewer keeps the server polling OpenSky.
    let mut epoch = seen;
    for _ in 0..200 {
        if epoch >= seen + gap {
            break;
        }
        let body = live(app, "keeper", "").await;
        epoch = body["epoch"].as_u64().unwrap();
        let wait = body["next_poll_s"].as_u64().unwrap();
        tokio::time::sleep(Duration::from_secs(wait)).await;
    }

    let world = live(app, "keeper", "").await;
    let lon = world["upd"]["lon"][0].as_f64().unwrap();
    assert!(lon > 9.0, "it has left the box: lon {lon}");

    let body = live(app, "slow", &format!("?bbox={BBOX}&since={seen}")).await;
    (body["epoch"].as_u64().unwrap() - seen, body)
}

#[tokio::test(start_paused = true)]
async fn a_slow_viewer_is_told_that_the_aircraft_left_its_box() {
    let mut ghosts = Vec::new();
    for gap in [1, 3, 4, 10] {
        let (epochs, body) = slow_poll(gap).await;
        assert!(epochs >= gap, "{epochs} epochs passed, wanted {gap}");
        assert!(!shows(&body, AIRCRAFT), "gap {gap}: {body}");
        let told = if body["full"] == json!(true) {
            true
        } else {
            body["rm"].as_array().unwrap().contains(&json!(AIRCRAFT))
        };
        if !told {
            ghosts.push(format!(
                "after {epochs} upstream snapshots: full={} rm={}",
                body["full"], body["rm"]
            ));
        }
    }
    assert!(
        ghosts.is_empty(),
        "the slow viewer keeps showing {AIRCRAFT} after it left the box:\n{}",
        ghosts.join("\n")
    );
}
