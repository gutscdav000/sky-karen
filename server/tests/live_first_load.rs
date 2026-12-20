//! B-1: the first `/live` request after the service sat idle must get live
//! data, not the snapshot from before the idle time.
//!
//! The real [`LiveService`] runs behind the router, on tokio's paused clock,
//! with a scripted states source that answers after one second. No network,
//! no credits.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use jiff::{SignedDuration, Timestamp};
use serde_json::Value;
use tower::ServiceExt;

use sky_karen::api::{self, AppState, BuildInfo, NotStarted};
use sky_karen::domain::{AircraftState, Icao24, Latitude, Longitude, Position, Snapshot};
use sky_karen::live::governor::Poll;
use sky_karen::live::{Clock, LiveConfig, LiveService, StatesSource};
use sky_karen::opensky;

/// How long the scripted OpenSky takes to answer.
const OPENSKY_LATENCY: Duration = Duration::from_secs(1);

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

/// One aircraft whose position is as new as the poll, after a delay.
struct SlowOpenSky {
    clock: TokioClock,
}

impl StatesSource for SlowOpenSky {
    fn states(
        &self,
        _poll: &Poll,
    ) -> impl Future<Output = Result<Snapshot, opensky::Error>> + Send {
        let clock = self.clock.clone();
        async move {
            tokio::time::sleep(OPENSKY_LATENCY).await;
            let time = clock.now();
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
    let source = SlowOpenSky {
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

async fn live(app: &axum::Router, viewer: &str) -> (StatusCode, Value) {
    let request = Request::get("/api/v1/live")
        .header("x-viewer-id", viewer)
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let json = serde_json::from_slice(&body).unwrap_or(Value::Null);
    (status, json)
}

/// Seconds between the response's `server_time` and its newest position.
fn data_age_s(body: &Value) -> f64 {
    let newest = body["upd"]["t"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t.as_f64().unwrap())
        .fold(f64::NEG_INFINITY, f64::max);
    body["server_time"].as_f64().unwrap() - newest
}

/// Asks like the client: again after `retry_after_s` while the server has
/// no snapshot yet.
async fn first_data(app: &axum::Router, viewer: &str) -> Value {
    for _ in 0..10 {
        let (status, body) = live(app, viewer).await;
        if status == StatusCode::OK {
            return body;
        }
        let retry = body["error"]["retry_after_s"].as_u64().unwrap_or(2);
        tokio::time::sleep(Duration::from_secs(retry)).await;
    }
    panic!("no snapshot after ten requests");
}

#[tokio::test(start_paused = true)]
async fn the_first_request_after_idle_gets_fresh_data_not_the_old_snapshot() {
    let live_service = start();
    let app = &live_service.app;

    // A viewer watches for a minute, then leaves.
    let body = first_data(app, "first").await;
    assert_eq!(body["status"], "ok");
    tokio::time::sleep(Duration::from_secs(60)).await;
    let (status, _) = live(app, "first").await;
    assert_eq!(status, StatusCode::OK);

    // The service sits idle for ten minutes: no viewer, no polls.
    tokio::time::sleep(Duration::from_secs(600)).await;

    // A new page asks once. It must get the data its own request made the
    // server fetch, not the ten-minute-old snapshot marked stale.
    let (status, body) = live(app, "second").await;
    assert_eq!(status, StatusCode::OK);
    let next_poll_s = body["next_poll_s"].as_f64().unwrap();
    assert_eq!(
        body["status"],
        "ok",
        "the first response after idle says {}, with data {:.0} s old",
        body["status"],
        data_age_s(&body),
    );
    assert!(
        data_age_s(&body) <= next_poll_s,
        "the first response after idle has data {:.0} s old (poll interval {next_poll_s} s)",
        data_age_s(&body),
    );
}

#[tokio::test(start_paused = true)]
async fn the_very_first_request_waits_for_the_cold_start_poll() {
    let live_service = start();
    let (status, body) = live(&live_service.app, "first").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["status"], "ok");
    assert!(data_age_s(&body) <= OPENSKY_LATENCY.as_secs_f64());
}
