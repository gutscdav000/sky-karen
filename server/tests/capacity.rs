//! The cap on concurrent active sessions, over HTTP.
//!
//! The real [`LiveService`] runs behind the router with a scripted OpenSky
//! and a scripted ADSB.lol that count their calls. No network, no credits.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use jiff::{SignedDuration, Timestamp};
use serde_json::{Value, json};
use tower::ServiceExt;

use sky_karen::adsblol::{self, Trace, TraceSpan};
use sky_karen::api::{self, AppState, BuildInfo, TraceCacheSettings, TraceSource};
use sky_karen::domain::{AircraftState, Icao24, Latitude, Longitude, Position, Snapshot};
use sky_karen::live::governor::Poll;
use sky_karen::live::{Clock, LiveConfig, LiveService, StatesSource};
use sky_karen::opensky;

/// The default cap.
const LIMIT: usize = 100;
/// The default lease: the governor's idle timeout at the full rate.
const LEASE: Duration = Duration::from_secs(90);
const TRACE: &str = "/api/v1/aircraft/3c6444/trace";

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

/// Answers every poll at once with one aircraft, and counts the polls.
struct FakeOpenSky {
    clock: TokioClock,
    polls: Arc<AtomicUsize>,
}

impl StatesSource for FakeOpenSky {
    fn states(
        &self,
        _poll: &Poll,
    ) -> impl Future<Output = Result<Snapshot, opensky::Error>> + Send {
        self.polls.fetch_add(1, Ordering::SeqCst);
        let time = self.clock.now();
        std::future::ready(Ok(Snapshot {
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
        }))
    }

    fn remaining_credits(&self) -> Option<u32> {
        None
    }
}

/// Knows no trace, and counts the requests.
struct FakeAdsbLol(Arc<AtomicUsize>);

impl TraceSource for FakeAdsbLol {
    fn trace(
        &self,
        _icao24: Icao24,
        _span: TraceSpan,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Trace>, adsblol::Error>> + Send + '_>> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Box::pin(std::future::ready(Ok(None)))
    }

    fn daily_request_limit(&self) -> u32 {
        500
    }

    fn remaining_requests(&self) -> u32 {
        500
    }
}

struct Server {
    app: axum::Router,
    task: tokio::task::JoinHandle<()>,
    polls: Arc<AtomicUsize>,
    traces: Arc<AtomicUsize>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct Reply {
    status: StatusCode,
    retry_after: Option<u64>,
    body: Value,
}

impl Reply {
    fn code(&self) -> &str {
        self.body["error"]["code"].as_str().unwrap_or("")
    }

    fn assert_at_capacity(&self) {
        assert_eq!(self.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(self.code(), "at_capacity", "{}", self.body);
        let retry = self.retry_after.expect("a Retry-After header");
        assert!(retry >= 5, "a retry after {retry} s is a tight loop");
        assert_eq!(self.body["error"]["retry_after_s"], json!(retry));
    }

    /// Not a capacity answer: waiting does not help this session.
    fn assert_session_released(&self) {
        assert_eq!(self.status, StatusCode::CONFLICT, "{}", self.body);
        assert_eq!(self.code(), "session_released", "{}", self.body);
        assert_eq!(self.retry_after, None);
    }
}

impl Server {
    fn start() -> Self {
        let clock = TokioClock {
            origin: "2026-12-30T12:00:00Z".parse().unwrap(),
            start: tokio::time::Instant::now(),
        };
        let polls = Arc::new(AtomicUsize::new(0));
        let traces = Arc::new(AtomicUsize::new(0));
        let source = FakeOpenSky {
            clock: clock.clone(),
            polls: polls.clone(),
        };
        let live =
            Arc::new(LiveService::with_clock(source, LiveConfig::default(), 7, clock).unwrap());
        let task = live.spawn();
        let state = AppState::new(live.clone(), BuildInfo::from_crate())
            .with_live(live)
            .with_trace(FakeAdsbLol(traces.clone()), TraceCacheSettings::default());
        Self {
            app: api::router(state),
            task,
            polls,
            traces,
        }
    }

    async fn send(&self, method: &str, path: &str, id: Option<&str>) -> Reply {
        let mut request = Request::builder().method(method).uri(path);
        if let Some(id) = id {
            request = request.header("x-viewer-id", id);
        }
        let request = request.body(Body::empty()).unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let retry_after = response
            .headers()
            .get(header::RETRY_AFTER)
            .map(|v| v.to_str().unwrap().parse().unwrap());
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        Reply {
            status,
            retry_after,
            body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        }
    }

    async fn live(&self, id: &str) -> Reply {
        self.send("GET", "/api/v1/live", Some(id)).await
    }

    async fn release(&self, id: &str) {
        let reply = self.send("DELETE", "/api/v1/session", Some(id)).await;
        assert_eq!(reply.status, StatusCode::NO_CONTENT, "{}", reply.body);
    }

    /// Admits `s0` to `s{n-1}`.
    async fn admit(&self, n: usize) {
        for i in 0..n {
            assert_eq!(self.live(&format!("s{i}")).await.status, StatusCode::OK);
        }
    }

    /// The `sessions` object of `/status`.
    async fn sessions(&self) -> Value {
        let status = self.send("GET", "/api/v1/status", None).await.body;
        status["sessions"].clone()
    }
}

#[tokio::test(start_paused = true)]
async fn the_101st_session_is_rejected_and_admitted_ones_continue() {
    let server = Server::start();
    server.admit(LIMIT).await;
    server.live("one-more").await.assert_at_capacity();
    for i in 0..LIMIT {
        let reply = server.live(&format!("s{i}")).await;
        assert_eq!(reply.status, StatusCode::OK, "s{i} was admitted before");
    }
}

/// The page's own check is not the limit: each protected endpoint checks.
#[tokio::test(start_paused = true)]
async fn no_protected_endpoint_serves_a_rejected_session_or_calls_upstream() {
    let server = Server::start();
    server.admit(LIMIT).await;
    let polls = server.polls.load(Ordering::SeqCst);
    for id in [Some("one-more"), Some("not a valid id"), None] {
        for path in ["/api/v1/live", "/api/v1/aircraft/3c6444", TRACE] {
            server.send("GET", path, id).await.assert_at_capacity();
        }
    }
    assert_eq!(server.polls.load(Ordering::SeqCst), polls);
    assert_eq!(server.traces.load(Ordering::SeqCst), 0);

    let admitted = server.send("GET", TRACE, Some("s1")).await;
    assert_eq!(admitted.code(), "not_found", "s1 reaches ADSB.lol");
    assert_eq!(server.traces.load(Ordering::SeqCst), 1);
    // Health checks need no session.
    let status = server.send("GET", "/api/v1/status", None).await;
    assert_eq!(status.status, StatusCode::OK);
}

/// Real threads and a real clock: requests race for the slots.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_requests_never_admit_more_than_the_limit() {
    let server = Arc::new(Server::start());
    // The first snapshot, so that every admitted request is a 200.
    assert_eq!(server.live("s0").await.status, StatusCode::OK);
    let requests: Vec<_> = (0..3 * LIMIT)
        .map(|i| {
            let server = server.clone();
            tokio::spawn(async move { server.live(&format!("s{i}")).await })
        })
        .collect();
    let mut admitted = 0;
    for request in requests {
        let reply = request.await.unwrap();
        if reply.status == StatusCode::OK {
            admitted += 1;
        } else {
            reply.assert_at_capacity();
        }
    }
    assert_eq!(admitted, LIMIT);
    assert_eq!(server.sessions().await["active"], LIMIT);
}

#[tokio::test(start_paused = true)]
async fn a_release_frees_one_slot_however_often_it_is_sent() {
    let server = Server::start();
    server.admit(LIMIT).await;
    for _ in 0..3 {
        server.release("s0").await;
    }
    server.release("never-admitted").await;
    assert_eq!(server.sessions().await["active"], LIMIT - 1);

    assert_eq!(server.live("next").await.status, StatusCode::OK);
    // Back in the foreground, the page must be admitted again, as a new session.
    server.live("s0-again").await.assert_at_capacity();
    server.release("next").await;
    assert_eq!(server.live("s0-again").await.status, StatusCode::OK);
}

/// A request can be overtaken by the release its page sends later. It must
/// not take a slot for the page that has gone.
#[tokio::test(start_paused = true)]
async fn a_request_that_arrives_after_its_release_takes_no_slot() {
    let server = Server::start();
    server.admit(LIMIT).await;
    server.release("s0").await;
    let polls = server.polls.load(Ordering::SeqCst);
    for path in ["/api/v1/live", "/api/v1/aircraft/3c6444", TRACE] {
        server
            .send("GET", path, Some("s0"))
            .await
            .assert_session_released();
    }
    assert_eq!(server.traces.load(Ordering::SeqCst), 0);
    assert_eq!(server.polls.load(Ordering::SeqCst), polls);
    let sessions = server.sessions().await;
    assert_eq!(sessions["active"], LIMIT - 1);
    assert_eq!(sessions["rejected"], 0, "it was not turned away for room");

    // The slot is there for the page's new session.
    assert_eq!(server.live("s0-again").await.status, StatusCode::OK);
    // On a full server too, the old session is over, not waiting for a slot.
    server.live("s0").await.assert_session_released();
}

/// The delayed request can be the page's first one.
#[tokio::test(start_paused = true)]
async fn a_first_request_that_arrives_after_its_release_takes_no_slot() {
    let server = Server::start();
    server.release("s0").await;
    server.live("s0").await.assert_session_released();
    let sessions = server.sessions().await;
    assert_eq!(sessions["active"], 0);
    assert_eq!(sessions["released"], 0, "no slot was given back");
}

#[tokio::test(start_paused = true)]
async fn a_release_must_name_its_session() {
    let server = Server::start();
    for id in [None, Some("not a valid id")] {
        let reply = server.send("DELETE", "/api/v1/session", id).await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST);
    }
}

/// A crash or a lost network sends no release.
#[tokio::test(start_paused = true)]
async fn a_silent_session_loses_its_slot_when_its_lease_ends() {
    let server = Server::start();
    server.admit(LIMIT).await;
    tokio::time::sleep(LEASE / 2).await;
    for _ in 0..3 {
        assert_eq!(server.live("s0").await.status, StatusCode::OK);
    }
    server.live("next").await.assert_at_capacity();

    tokio::time::sleep(LEASE / 2).await;
    let sessions = server.sessions().await;
    assert_eq!(sessions["active"], 1, "only s0 renewed: {sessions}");
    assert_eq!(sessions["expired"], LIMIT - 1);
    assert_eq!(server.live("next").await.status, StatusCode::OK);
}

/// The totals depend on when the release arrives, not on who read them
/// before. A session that only asked for details is no viewer, so nothing
/// else wakes the server when its lease ends.
#[tokio::test(start_paused = true)]
async fn a_release_after_the_lease_ended_counts_as_expired() {
    let details = "/api/v1/aircraft/3c6444";
    let just_after = LEASE + Duration::from_secs(1);
    for (wait, status_first, released, expired) in [
        (LEASE / 2, false, 1, 0),
        (LEASE / 2, true, 1, 0),
        (just_after, false, 0, 1),
        (just_after, true, 0, 1),
    ] {
        let server = Server::start();
        server.send("GET", details, Some("s0")).await;
        tokio::time::sleep(wait).await;
        if status_first {
            server.sessions().await;
        }
        server.release("s0").await;
        assert_eq!(
            server.sessions().await,
            json!({
                "limit": LIMIT, "active": 0, "admitted": 1,
                "released": released, "expired": expired, "rejected": 0,
            }),
            "released after {wait:?}, status read first: {status_first}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn requests_of_one_tab_share_a_slot_and_tabs_do_not() {
    let server = Server::start();
    for _ in 0..5 {
        server.live("tab-1").await;
        server.send("GET", TRACE, Some("tab-1")).await;
    }
    server.live("tab-2").await;
    assert_eq!(server.sessions().await["active"], 2);
    server.release("tab-1").await;
    assert_eq!(server.sessions().await["active"], 1);
}

#[tokio::test(start_paused = true)]
async fn status_counts_sessions_without_naming_them() {
    let server = Server::start();
    server.admit(LIMIT).await;
    server.live("rejected-id").await;
    server.live("rejected-id").await;
    server.release("s7").await;
    let sessions = server.sessions().await;
    assert_eq!(
        sessions,
        json!({
            "limit": LIMIT, "active": LIMIT - 1, "admitted": LIMIT,
            "released": 1, "expired": 0, "rejected": 2,
        })
    );
}

/// The registry is in memory: after a restart the pages that still poll are
/// admitted again, up to the limit.
#[tokio::test(start_paused = true)]
async fn after_a_restart_sessions_are_admitted_again_up_to_the_limit() {
    let before = Server::start();
    before.admit(LIMIT).await;
    drop(before);
    let after = Server::start();
    after.admit(LIMIT).await;
    after.live("one-more").await.assert_at_capacity();
}

/// Hidden tabs release: the server stops polling for them at once.
#[tokio::test(start_paused = true)]
async fn after_the_last_release_the_server_stops_polling() {
    let server = Server::start();
    server.admit(1).await;
    server.release("s0").await;
    let polls = server.polls.load(Ordering::SeqCst);
    tokio::time::sleep(LEASE).await;
    assert_eq!(server.polls.load(Ordering::SeqCst), polls);
}
