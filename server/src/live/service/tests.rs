//! Loop tests on tokio's paused clock, with a scripted states source. No
//! network, no credits.

use std::collections::{BTreeSet, VecDeque};
use std::time::Duration;

use super::*;
use crate::domain::{AircraftState, Icao24, Latitude, Longitude};
use crate::opensky::{Area, StatesQuery};

/// Wall time derived from tokio's clock, so it follows paused time.
struct TokioClock {
    origin: Timestamp,
    start: tokio::time::Instant,
}

impl Clock for TokioClock {
    fn now(&self) -> Timestamp {
        self.origin + SignedDuration::try_from(self.start.elapsed()).unwrap()
    }
}

#[derive(Debug, Clone, Copy)]
enum Reply {
    Ok {
        remaining: Option<u32>,
        delay_s: u64,
    },
    RateLimited {
        retry_after_s: Option<u64>,
    },
}

const OK: Reply = Reply::Ok {
    remaining: None,
    delay_s: 0,
};

#[derive(Debug, Clone, Copy)]
struct Call {
    /// Seconds after the test started.
    at_s: u64,
    query: StatesQuery,
}

#[derive(Default)]
struct Script {
    replies: VecDeque<Reply>,
    calls: Vec<Call>,
    remaining: Option<u32>,
    /// Polls of each lane in flight now, and the most ever: [global, region].
    active: [u32; 2],
    max_active: [u32; 2],
}

/// A states source that answers from a script; unscripted calls get [`OK`].
#[derive(Clone)]
struct Fake {
    script: Arc<Mutex<Script>>,
    clock: Arc<TokioClock>,
}

impl Fake {
    fn new(clock: Arc<TokioClock>, replies: &[Reply]) -> Self {
        let script = Script {
            replies: replies.iter().copied().collect(),
            ..Script::default()
        };
        Self {
            script: Arc::new(Mutex::new(script)),
            clock,
        }
    }

    fn calls(&self) -> Vec<Call> {
        self.script.lock().unwrap().calls.clone()
    }

    fn call_times(&self) -> Vec<u64> {
        self.calls().iter().map(|call| call.at_s).collect()
    }

    fn max_active(&self) -> [u32; 2] {
        self.script.lock().unwrap().max_active
    }
}

const fn slot(query: &StatesQuery) -> usize {
    match query.area {
        Area::Global => 0,
        Area::Region(_) => 1,
    }
}

impl StatesSource for Fake {
    fn states(&self, poll: &Poll) -> impl Future<Output = Result<Snapshot, opensky::Error>> + Send {
        let query = poll.query;
        let script = Arc::clone(&self.script);
        let now = self.clock.now();
        let at_s = self.clock.start.elapsed().as_secs();
        async move {
            let reply = {
                let mut script = script.lock().unwrap();
                script.calls.push(Call { at_s, query });
                let slot = slot(&query);
                script.active[slot] += 1;
                script.max_active[slot] = script.max_active[slot].max(script.active[slot]);
                script.replies.pop_front().unwrap_or(OK)
            };
            let result = match reply {
                Reply::Ok { remaining, delay_s } => {
                    tokio::time::sleep(Duration::from_secs(delay_s)).await;
                    if remaining.is_some() {
                        script.lock().unwrap().remaining = remaining;
                    }
                    Ok(snapshot(now))
                }
                Reply::RateLimited { retry_after_s } => Err(opensky::Error::RateLimited {
                    bucket: Bucket::States,
                    retry_after: retry_after_s.map(Duration::from_secs),
                }),
            };
            script.lock().unwrap().active[slot(&query)] -= 1;
            result
        }
    }

    fn remaining_credits(&self) -> Option<u32> {
        self.script.lock().unwrap().remaining
    }
}

/// One aircraft with a position as new as the snapshot.
fn snapshot(time: Timestamp) -> Snapshot {
    Snapshot {
        time,
        states: vec![AircraftState {
            icao24: Icao24::new(0x00ab_cdef).unwrap(),
            callsign: None,
            origin_country: None,
            last_position_at: Some(time),
            last_contact_at: time,
            position: Some(Position {
                latitude: Latitude::from_degrees(50.0).unwrap(),
                longitude: Longitude::from_degrees(8.0).unwrap(),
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
    }
}

/// Europe: too large for a 1-credit focus box, so the focus lane stays off.
fn europe() -> BoundingBox {
    BoundingBox::new(35.0, -10.0, 60.0, 30.0).unwrap()
}

fn frankfurt() -> Position {
    Position {
        latitude: Latitude::from_degrees(50.0).unwrap(),
        longitude: Longitude::from_degrees(8.6).unwrap(),
    }
}

struct Harness {
    service: Arc<LiveService<Fake>>,
    fake: Fake,
    task: JoinHandle<()>,
}

impl Drop for Harness {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn start(replies: &[Reply]) -> Harness {
    let clock = Arc::new(TokioClock {
        origin: "2026-12-16T12:00:00Z".parse().unwrap(),
        start: tokio::time::Instant::now(),
    });
    let fake = Fake::new(Arc::clone(&clock), replies);
    let service = LiveService::with_clock(
        fake.clone(),
        LiveConfig::default(),
        7,
        ArcClock(Arc::clone(&clock)),
    )
    .unwrap();
    let service = Arc::new(service);
    let task = service.spawn();
    Harness {
        service,
        fake,
        task,
    }
}

struct ArcClock(Arc<TokioClock>);

impl Clock for ArcClock {
    fn now(&self) -> Timestamp {
        self.0.now()
    }
}

async fn sleep_s(secs: u64) {
    tokio::time::sleep(Duration::from_secs(secs)).await;
}

/// Lets the loop run without moving the clock by more than a millisecond.
async fn settle() {
    tokio::time::sleep(Duration::from_millis(1)).await;
}

/// Keeps viewer "a" on `view` for `secs` seconds, seen every 10 s.
async fn watch(service: &LiveService<Fake>, view: BoundingBox, secs: u64) {
    for _ in 0..secs / 10 {
        service.register_viewer("a", view, None);
        sleep_s(10).await;
    }
}

#[tokio::test(start_paused = true)]
async fn without_viewers_nothing_is_requested() {
    let h = start(&[]);
    sleep_s(2 * 3600).await;

    assert!(h.fake.calls().is_empty());
    let status = h.service.status();
    assert_eq!(status.viewers, 0);
    assert_eq!(status.last_fetch, LastFetch::default());
    assert_eq!(status.status, Status::Stale, "no data yet");
}

#[tokio::test(start_paused = true)]
async fn the_first_viewer_gets_a_global_poll_at_once_and_it_is_ingested() {
    let h = start(&[Reply::Ok {
        remaining: Some(3996),
        delay_s: 0,
    }]);
    sleep_s(600).await; // the loop sleeps with nothing to do
    h.service.register_viewer("a", europe(), None);
    settle().await;

    let calls = h.fake.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].at_s, 600, "the viewer woke the loop");
    assert_eq!(calls[0].query.area, Area::Global);

    assert_eq!(h.service.epoch(), 1);
    assert_eq!(h.service.read_store(AircraftStore::len), 1);
    let status = h.service.status();
    assert_eq!(status.status, Status::Ok);
    assert_eq!(status.tier, Tier::Full);
    assert_eq!(status.last_fetch.ok, Some(true));
    assert!(status.last_fetch.success_at.is_some());
    assert_eq!(status.last_fetch.success_at, status.last_fetch.at);
    assert_eq!(status.budgets[0].remaining, Some(3996));
    assert_eq!(status.budgets[0].ledger_spent, 4);
    assert_eq!(status.budgets[0].ledger_remaining, 3996);
    assert_eq!(status.next_poll_s, 30);
    assert_eq!(status.intervals.focus, Some(SignedDuration::from_secs(10)));
}

#[tokio::test(start_paused = true)]
async fn each_ingest_feeds_the_thinned_trail() {
    let h = start(&[]);
    watch(&h.service, europe(), 300).await;
    settle().await;

    let icao24 = Icao24::new(0x00ab_cdef).unwrap();
    let origin: Timestamp = "2026-12-16T12:00:00Z".parse().unwrap();
    let trail: Vec<i64> = h
        .service
        .trail(icao24, Timestamp::MIN)
        .iter()
        .map(|p| p.time_second() - origin.as_second())
        .collect();
    // Overview polls every 30 s: kept once a minute, plus the newest point.
    let newest = h
        .service
        .read_store(|store| store.get(icao24).unwrap().newest().time);
    assert_eq!(trail.first(), Some(&0));
    assert_eq!(
        trail.last(),
        Some(&(newest.as_second() - origin.as_second()))
    );
    assert!(trail.windows(2).all(|w| w[1] - w[0] >= 30), "{trail:?}");
    assert!(trail.len() <= 300 / 60 + 2, "{trail:?}");
    assert_eq!(h.service.trail(icao24, newest), []);
    assert_eq!(h.service.trail(Icao24::new(1).unwrap(), Timestamp::MIN), []);
}

#[tokio::test(start_paused = true)]
async fn polls_follow_the_interval_and_stop_when_the_viewer_goes_idle() {
    let h = start(&[]);
    h.service.register_viewer("a", europe(), None);
    sleep_s(3600).await;

    // Seen once at 0 s; the 90 s idle timeout ends it before the 90 s poll.
    assert_eq!(h.fake.call_times(), [0, 30, 60]);
    assert_eq!(h.service.status().viewers, 0);
}

#[tokio::test(start_paused = true)]
async fn a_viewer_polling_every_next_poll_s_stays_counted_in_the_low_tier() {
    // The header says 500 credits remain: the low tier, one poll per 120 s.
    let h = start(&[Reply::Ok {
        remaining: Some(500),
        delay_s: 0,
    }]);
    for _ in 0..4 {
        h.service.register_viewer("a", europe(), None);
        sleep_s(119).await;
        let status = h.service.status();
        assert_eq!(status.tier, Tier::Low);
        assert_eq!(status.next_poll_s, 120);
        assert_eq!(status.viewers, 1, "the viewer is not idle between polls");
        // Saving credits is not a failure.
        assert_eq!(status.status, Status::Ok);
        sleep_s(1).await;
    }
    assert_eq!(h.fake.call_times(), [0, 120, 240, 360]);
}

#[tokio::test(start_paused = true)]
async fn a_selection_runs_the_focus_lane_beside_the_overview() {
    let h = start(&[]);
    h.service.register_viewer("a", europe(), Some(frankfurt()));
    settle().await;
    sleep_s(25).await;

    let calls = h.fake.calls();
    let at = |area_global: bool| -> Vec<u64> {
        calls
            .iter()
            .filter(|call| (call.query.area == Area::Global) == area_global)
            .map(|call| call.at_s)
            .collect()
    };
    assert_eq!(at(true), [0]);
    assert_eq!(at(false), [0, 10, 20]);
    assert!(
        calls
            .iter()
            .filter(|call| call.query.area != Area::Global)
            .all(|call| call.query.cost() == 1)
    );
}

#[tokio::test(start_paused = true)]
async fn a_lane_never_has_two_polls_in_flight() {
    // Each global poll takes 45 s, longer than the 30 s interval.
    let slow = Reply::Ok {
        remaining: None,
        delay_s: 45,
    };
    let h = start(&[slow; 5]);
    watch(&h.service, europe(), 200).await;

    assert_eq!(h.fake.max_active(), [1, 0]);
    assert_eq!(h.fake.call_times(), [0, 45, 90, 135, 180]);
}

#[tokio::test(start_paused = true)]
async fn a_429_pauses_the_lane_and_degrades_the_status() {
    let h = start(&[
        Reply::Ok {
            remaining: Some(3996),
            delay_s: 0,
        },
        Reply::RateLimited {
            retry_after_s: Some(120),
        },
    ]);
    watch(&h.service, europe(), 40).await;

    assert_eq!(h.fake.call_times(), [0, 30]);
    let status = h.service.status();
    assert_eq!(status.governor_status, Status::Degraded);
    assert_eq!(status.status, Status::Degraded);
    assert_eq!(status.last_fetch.ok, Some(false));

    watch(&h.service, europe(), 160).await;
    let times = h.fake.call_times();
    // Paused for Retry-After (120 s) plus 0 to 10 s of jitter.
    assert!(
        (150..=160).contains(&times[2]),
        "third poll at {} s",
        times[2]
    );
    assert_eq!(h.service.status().status, Status::Ok);
}

#[tokio::test(start_paused = true)]
async fn an_exhausted_budget_is_stale_and_only_probes_hourly() {
    // The header says 10 credits remain: below the 400 reserve.
    let h = start(&[Reply::Ok {
        remaining: Some(10),
        delay_s: 0,
    }]);
    watch(&h.service, europe(), 2 * 3600 + 30).await;

    let calls = h.fake.calls();
    assert_eq!(h.fake.call_times(), [0, 3600, 7200]);
    assert_eq!(calls[0].query.area, Area::Global);
    assert!(calls[1..].iter().all(|call| call.query.cost() == 1));
    let status = h.service.status();
    assert_eq!(status.tier, Tier::Exhausted);
    assert_eq!(status.status, Status::Stale);
    assert_eq!(status.governor_status, Status::Stale);
    assert_eq!(status.intervals.focus, None);
}

#[test]
fn status_is_stale_without_fresh_overview_data() {
    let now: Timestamp = "2026-12-16T12:00:00Z".parse().unwrap();
    let interval = SignedDuration::from_secs(30);
    let ago = |secs| Some(now - SignedDuration::from_secs(secs));

    assert_eq!(
        live_status(Status::Ok, interval, None, None, now),
        Status::Stale
    );
    assert_eq!(
        live_status(Status::Ok, interval, ago(60), Some(true), now),
        Status::Ok
    );
    assert_eq!(
        live_status(Status::Ok, interval, ago(61), Some(true), now),
        Status::Stale
    );
    assert_eq!(
        live_status(Status::Ok, interval, ago(10), Some(false), now),
        Status::Degraded
    );
    assert_eq!(
        live_status(Status::Degraded, interval, ago(10), Some(true), now),
        Status::Degraded
    );
    assert_eq!(
        live_status(Status::Stale, interval, ago(10), Some(true), now),
        Status::Stale
    );
}

#[test]
fn whole_seconds_round_up() {
    assert_eq!(whole_seconds_up(SignedDuration::from_secs(30)), 30);
    assert_eq!(whole_seconds_up(SignedDuration::from_millis(30_001)), 31);
}

// ---- B-1: a returning viewer waits for the poll it started -------------------

const WAIT: Duration = Duration::from_secs(4);

#[tokio::test(start_paused = true)]
async fn a_viewer_after_idle_time_waits_for_the_fresh_overview_poll() {
    // Viewer "a", seen once, counts for 90 s: polls at 0, 30 and 60 s.
    let h = start(&[
        OK,
        OK,
        OK,
        Reply::Ok {
            remaining: None,
            delay_s: 2,
        },
    ]);
    h.service.register_viewer("a", europe(), None);
    sleep_s(900).await; // idle: the viewer is long gone
    let epoch = h.service.epoch();

    h.service.register_viewer("b", europe(), None);
    let started = tokio::time::Instant::now();
    assert!(h.service.wait_for_current(WAIT).await, "no poll finished");

    assert_eq!(started.elapsed(), Duration::from_secs(2), "OpenSky's delay");
    assert_eq!(h.fake.call_times(), [0, 30, 60, 900]);
    assert_eq!(h.service.epoch(), epoch + 1);
    assert_eq!(h.service.status().status, Status::Ok);
}

#[tokio::test(start_paused = true)]
async fn current_data_needs_no_wait() {
    let h = start(&[]);
    h.service.register_viewer("a", europe(), None);
    settle().await;
    sleep_s(20).await; // within the 30 s overview interval

    let started = tokio::time::Instant::now();
    assert!(!h.service.wait_for_current(WAIT).await);
    assert_eq!(started.elapsed(), Duration::ZERO);
}

#[tokio::test(start_paused = true)]
async fn a_slow_poll_is_waited_for_at_most_the_limit() {
    let h = start(&[Reply::Ok {
        remaining: None,
        delay_s: 30,
    }]);
    h.service.register_viewer("a", europe(), None);
    let started = tokio::time::Instant::now();
    assert!(!h.service.wait_for_current(WAIT).await);
    assert_eq!(started.elapsed(), WAIT);
}

#[tokio::test(start_paused = true)]
async fn no_wait_while_the_overview_lane_is_paused() {
    let h = start(&[Reply::RateLimited {
        retry_after_s: Some(120),
    }]);
    h.service.register_viewer("a", europe(), None);
    settle().await;
    let started = tokio::time::Instant::now();
    assert!(!h.service.wait_for_current(WAIT).await);
    assert_eq!(started.elapsed(), Duration::ZERO);
}

// ---- Followed aircraft (F-21) ----------------------------------------------

fn ids(addresses: &[u32]) -> BTreeSet<Icao24> {
    addresses.iter().map(|a| Icao24::new(*a).unwrap()).collect()
}

#[tokio::test(start_paused = true)]
async fn many_followers_share_one_poll_every_five_minutes() {
    let h = start(&[]);
    for _ in 0..12 {
        for session in 0..50 {
            h.service
                .follow(format!("s{session}"), ids(&[1, 2, 100 + session]));
        }
        let demand = h.service.follow_demand();
        assert_eq!((demand.sessions, demand.aircraft), (50, 52), "the union");
        sleep_s(300).await;
    }
    assert_eq!(h.fake.calls().len(), 12, "48 credits, not 2,400");
    assert!(h.fake.calls().iter().all(|c| c.query.area == Area::Global));
    assert_eq!(h.service.status().viewers, 0);
}

#[tokio::test(start_paused = true)]
async fn follow_demand_ends_when_the_lease_expires_or_is_released() {
    let h = start(&[]);
    h.service.follow("a", ids(&[1]));
    sleep_s(3 * 3600).await;
    // At 300 s the lease (375 s) still counts; after that nobody asks.
    assert_eq!(h.fake.call_times(), [0, 300]);
    assert_eq!(h.service.follow_demand().sessions, 0);

    h.service.follow("a", ids(&[1]));
    settle().await;
    h.service.follow("a", BTreeSet::new());
    let sent = h.fake.calls().len();
    sleep_s(3600).await;
    assert_eq!(h.fake.calls().len(), sent);
}

#[tokio::test(start_paused = true)]
async fn followers_add_no_poll_to_a_watched_service() {
    let run = |follow: bool| async move {
        let h = start(&[]);
        for i in 0..180 {
            h.service.register_viewer("a", europe(), None);
            if follow && i % 30 == 0 {
                h.service.follow("a", ids(&[1, 2, 3]));
            }
            sleep_s(10).await;
        }
        h.fake.call_times()
    };
    assert_eq!(run(true).await, run(false).await);
}

#[tokio::test(start_paused = true)]
async fn a_follower_waits_for_the_poll_it_starts_and_reuses_fresh_data() {
    let h = start(&[Reply::Ok {
        remaining: None,
        delay_s: 2,
    }]);
    h.service.follow("a", ids(&[1]));
    assert!(h.service.wait_for_followed(Duration::from_secs(4)).await);
    assert_eq!(h.service.epoch(), 1);
    sleep_s(120).await;
    h.service.follow("b", ids(&[2]));
    assert!(!h.service.wait_for_followed(Duration::from_secs(4)).await);
    assert_eq!(h.fake.calls().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn the_number_of_leases_is_bounded() {
    let h = start(&[]);
    for session in 0..MAX_FOLLOW_LEASES + 10 {
        h.service.follow(format!("s{session}"), ids(&[1]));
    }
    assert_eq!(h.service.follow_demand().sessions, MAX_FOLLOW_LEASES);
}
