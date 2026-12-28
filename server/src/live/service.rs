//! The live service: runs the [`Governor`]'s decisions against OpenSky and
//! writes the results into the [`AircraftStore`].
//!
//! [`LiveService`] owns three things:
//!
//! - the **demand registry**: one [`Viewer`] per client id, dropped after the
//!   governor's idle timeout, and the **follow leases**: the aircraft each
//!   client id follows, dropped a quarter interval after
//!   the next request is due. Both are only in memory;
//! - the **governor**, which decides what to poll and when;
//! - the **live data** ([`LiveData`]): the store, which the HTTP layer
//!   reads, and the trails: the samples each ingest accepted, thinned and
//!   kept for about 90 minutes, which the trace endpoint reads through
//!   [`LiveService::trail`].
//!
//! [`LiveService::run`] is the polling loop. It sleeps until the governor's
//! next due time, or until a new or changed viewer wakes it, then sends the
//! due polls. Each lane has at most one poll in flight; the two lanes can run
//! at the same time.
//!
//! # Locking
//!
//! The governor and the registry sit behind one [`std::sync::Mutex`]; the
//! live data has its own locks (see [`LockedData`]). No lock is held across
//! an `await`, and every critical section is short: a decision, a registry
//! update, or one ingest. A blocking lock is cheaper than an actor here, and it
//! lets the HTTP layer read the store and the status without a round trip
//! through a channel.

use std::collections::{BTreeSet, HashMap};
use std::fmt;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use jiff::{SignedDuration, Timestamp};
use tokio::sync::{Notify, watch};
use tokio::task::{self, JoinHandle, JoinSet};

use super::data::{LiveData, LockedData};
use super::governor::{
    Governor, GovernorConfig, InvalidConfig, Lane, Outcome, Poll, PollKind, SeededJitter, Status,
    Tier, Viewer,
};
use super::store::{AircraftStore, Changes, StoreConfig};
use super::trail::{TrailConfig, TrailPoint};
use crate::domain::{BoundingBox, Icao24, Position, Snapshot};
use crate::opensky::{self, Bucket};

/// Where the service gets aircraft states. [`opensky::Client`] is the real
/// source; tests use a fake.
pub trait StatesSource: Send + Sync + 'static {
    /// Sends the `/states/all` query of `poll`, which the governor decided.
    fn states(&self, poll: &Poll) -> impl Future<Output = Result<Snapshot, opensky::Error>> + Send;

    /// The states bucket's remaining credits, as of the last response that
    /// reported them.
    fn remaining_credits(&self) -> Option<u32>;
}

impl StatesSource for opensky::Client {
    fn states(&self, poll: &Poll) -> impl Future<Output = Result<Snapshot, opensky::Error>> + Send {
        opensky::Client::states(self, &poll.query)
    }

    fn remaining_credits(&self) -> Option<u32> {
        opensky::Client::remaining_credits(self, Bucket::States)
    }
}

/// Most follow leases at one time. More sessions than this still get answers
/// from the store, but no demand of their own; the others' polls cover them.
const MAX_FOLLOW_LEASES: usize = 1_000;

/// A follow lease outlives the follow interval by this fraction of it (a
/// quarter), so a client that asks once per interval keeps its lease.
const LEASE_MARGIN_DIVISOR: i32 = 4;

/// The service's source of the current time.
pub trait Clock: Send + Sync + 'static {
    /// The current time.
    fn now(&self) -> Timestamp;
}

/// The system clock.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> Timestamp {
        Timestamp::now()
    }
}

/// The settings of a [`LiveService`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LiveConfig {
    /// Polling and budget settings.
    pub governor: GovernorConfig,
    /// Store thresholds.
    pub store: StoreConfig,
    /// Live trail thinning, window and caps.
    pub trail: TrailConfig,
}

/// What [`LiveService::status`] reports: the fields of the `/status` contract.
#[derive(Debug, Clone, PartialEq)]
pub struct LiveStatus {
    /// When the status was taken.
    pub server_time: Timestamp,
    /// The health of the live data, as the contract defines it: `stale` when
    /// the governor is out of budget or the newest overview data is older
    /// than two overview intervals; `degraded` when a lane is paused after a
    /// 429 or the last poll failed; `ok` otherwise. Slower polling in the
    /// reduced and low tiers is not a failure: `tier` reports it.
    pub status: Status,
    /// The governor's own view: it knows only budget and rate limits.
    pub governor_status: Status,
    /// The budget tier.
    pub tier: Tier,
    /// One entry per credit bucket the service spends. Only the states
    /// bucket: the service does not use the tracks bucket.
    pub budgets: Vec<Budget>,
    /// The last states poll, of either lane.
    pub last_fetch: LastFetch,
    /// The current poll intervals.
    pub intervals: Intervals,
    /// The overview interval in whole seconds, rounded up: the `next_poll_s`
    /// value for clients.
    pub next_poll_s: u32,
    /// The store's epoch.
    pub epoch: u64,
    /// Viewers seen within the idle timeout.
    pub viewers: usize,
}

/// The credit budget of one bucket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Budget {
    /// The bucket.
    pub bucket: Bucket,
    /// The provider's last `X-Rate-Limit-Remaining` value.
    pub remaining: Option<u32>,
    /// Credits the service's own ledger spent in the last 24 hours.
    pub ledger_spent: u32,
    /// The daily limit the ledger enforces.
    pub ledger_limit: u32,
    /// `ledger_limit - ledger_spent`, never below 0.
    pub ledger_remaining: u32,
}

/// The last states poll.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LastFetch {
    /// When the last poll was sent. `None` before the first.
    pub at: Option<Timestamp>,
    /// Whether the last poll succeeded. `None` before the first.
    pub ok: Option<bool>,
    /// When the last successful poll was sent. `None` before the first.
    pub success_at: Option<Timestamp>,
}

/// The current poll intervals.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Intervals {
    /// Time between overview polls.
    pub overview: SignedDuration,
    /// Time between focus polls; `None` while the tier turns the focus lane
    /// off.
    pub focus: Option<SignedDuration>,
}

/// The aircraft one session follows, and when it last asked.
struct FollowLease {
    aircraft: BTreeSet<Icao24>,
    last_seen: Timestamp,
}

/// What all live follow leases ask for together.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FollowDemand {
    /// Sessions with a live lease.
    pub sessions: usize,
    /// Different aircraft they follow.
    pub aircraft: usize,
}

/// Demand registry, governor and poll records, under one lock.
struct Control {
    governor: Governor,
    viewers: HashMap<String, Viewer>,
    follows: HashMap<String, FollowLease>,
    last_fetch: LastFetch,
    last_overview_success: Option<Timestamp>,
}

impl Control {
    fn drop_idle_viewers(&mut self, now: Timestamp) {
        let idle_timeout = self.governor.idle_timeout(now);
        self.viewers
            .retain(|_, viewer| now.duration_since(viewer.last_seen) < idle_timeout);
    }

    fn drop_expired_follows(&mut self, now: Timestamp) {
        let interval = self.governor.config().follow_interval;
        let lease = interval.saturating_add(interval / LEASE_MARGIN_DIVISOR);
        self.follows
            .retain(|_, follow| now.duration_since(follow.last_seen) < lease);
    }

    /// The live leases together: each aircraft counts once.
    fn follow_demand(&self) -> FollowDemand {
        let aircraft: BTreeSet<Icao24> = self
            .follows
            .values()
            .flat_map(|follow| follow.aircraft.iter().copied())
            .collect();
        FollowDemand {
            sessions: self.follows.len(),
            aircraft: aircraft.len(),
        }
    }
}

/// A poll in flight, and when it was sent.
type Flight = (Poll, Timestamp);

/// Polls OpenSky for the viewers and keeps the live state. See the module
/// docs.
pub struct LiveService<S = opensky::Client> {
    source: Arc<S>,
    clock: Box<dyn Clock>,
    control: Mutex<Control>,
    data: Box<dyn LiveData>,
    wake: Notify,
    /// Counts finished overview polls, so a request can wait for the next.
    overview_done: watch::Sender<u64>,
}

impl<S: StatesSource> LiveService<S> {
    /// A service with no viewers and an empty store, on the system clock.
    /// `jitter_seed` seeds the random delay after a 429.
    ///
    /// # Errors
    /// [`InvalidConfig`] if the governor settings are invalid.
    pub fn new(source: S, config: LiveConfig, jitter_seed: u64) -> Result<Self, InvalidConfig> {
        Self::with_clock(source, config, jitter_seed, SystemClock)
    }

    /// Like [`new`](Self::new), with another clock.
    ///
    /// # Errors
    /// [`InvalidConfig`] if the governor settings are invalid.
    pub fn with_clock(
        source: S,
        config: LiveConfig,
        jitter_seed: u64,
        clock: impl Clock,
    ) -> Result<Self, InvalidConfig> {
        let governor = Governor::new(config.governor, SeededJitter::new(jitter_seed))?;
        Ok(Self {
            source: Arc::new(source),
            clock: Box::new(clock),
            control: Mutex::new(Control {
                governor,
                viewers: HashMap::new(),
                follows: HashMap::new(),
                last_fetch: LastFetch::default(),
                last_overview_success: None,
            }),
            data: Box::new(LockedData::new(config.store, config.trail)),
            wake: Notify::new(),
            overview_done: watch::Sender::new(0),
        })
    }

    /// Wraps the live data in another [`LiveData`] adapter, for example one
    /// that traces each ingest. Call it before the service runs.
    #[must_use]
    pub fn map_data<D: LiveData>(mut self, wrap: impl FnOnce(Box<dyn LiveData>) -> D) -> Self {
        self.data = Box::new(wrap(self.data));
        self
    }

    /// The current time on the service's clock.
    #[must_use]
    pub fn now(&self) -> Timestamp {
        self.clock.now()
    }

    /// Records that viewer `id` looks at `view`, with `selected` the position
    /// of its selected aircraft, now. A viewer counts until it is not seen for
    /// the governor's idle timeout. A new or changed viewer wakes the loop,
    /// so a first viewer gets its cold-start poll at once.
    ///
    /// A view that crosses the antimeridian must be cut to one side first.
    pub fn register_viewer(
        &self,
        id: impl Into<String>,
        view: BoundingBox,
        selected: Option<Position>,
    ) {
        let now = self.now();
        let viewer = Viewer {
            view,
            selected,
            last_seen: now,
        };
        let changed = {
            let mut control = self.lock_control();
            control.drop_idle_viewers(now);
            match control.viewers.insert(id.into(), viewer) {
                None => true,
                Some(old) => old.view != view || old.selected != selected,
            }
        };
        if changed {
            self.wake.notify_one();
        }
    }

    /// Records that session `id` follows `aircraft` now, in place of what it
    /// followed before. The lease ends a quarter interval after the session
    /// should have asked again; an empty set ends it at once.
    ///
    /// A follower is not a viewer: it starts no poll while the last global
    /// snapshot is younger than the follow interval.
    pub fn follow(&self, id: impl Into<String>, aircraft: BTreeSet<Icao24>) {
        let now = self.now();
        let id = id.into();
        {
            let mut control = self.lock_control();
            control.drop_expired_follows(now);
            if aircraft.is_empty() {
                control.follows.remove(&id);
                return;
            }
            if control.follows.len() >= MAX_FOLLOW_LEASES && !control.follows.contains_key(&id) {
                return;
            }
            let last_seen = now;
            control.follows.insert(
                id,
                FollowLease {
                    aircraft,
                    last_seen,
                },
            );
        }
        self.wake.notify_one();
    }

    /// The demand of the follow leases that are live now.
    #[must_use]
    pub fn follow_demand(&self) -> FollowDemand {
        let now = self.now();
        let mut control = self.lock_control();
        control.drop_expired_follows(now);
        control.follow_demand()
    }

    /// The time between two requests of a follower. It does not grow with the
    /// tier: a request costs no credit, and a viewer may have refreshed the
    /// data meanwhile.
    #[must_use]
    pub fn follow_interval(&self) -> SignedDuration {
        self.lock_control().governor.config().follow_interval
    }

    /// Like [`wait_for_current`](Self::wait_for_current) for a follower: waits
    /// only when the last global snapshot is older than the follow interval
    /// and a poll can go out. Call it after [`follow`](Self::follow).
    pub async fn wait_for_followed(&self, limit: std::time::Duration) -> bool {
        self.wait_for_overview(limit, |governor, now| {
            governor
                .follow_interval(now)
                .filter(|_| governor.follow_can_poll(now))
        })
        .await
    }

    /// Waits, at most `limit`, for the overview data to become current: no
    /// older than one overview interval. Returns `true` if an overview poll
    /// finished meanwhile, successful or not.
    ///
    /// Call it after [`register_viewer`](Self::register_viewer). A viewer
    /// that arrives after idle time, or the first viewer, wakes the loop, and
    /// the loop sends the overview poll at once; without this wait the
    /// viewer's request would get the snapshot from before the idle time.
    ///
    /// It returns at once, with `false`, when the data is current or when the
    /// overview lane cannot poll now: the budget is exhausted or the lane is
    /// paused after a 429.
    pub async fn wait_for_current(&self, limit: std::time::Duration) -> bool {
        self.wait_for_overview(limit, |governor, now| {
            governor
                .overview_can_poll(now)
                .then(|| governor.overview_interval(now))
        })
        .await
    }

    /// Waits, at most `limit`, for the next overview poll to finish, if the
    /// overview data is older than `max_age` gives. `None`: no poll can come.
    async fn wait_for_overview(
        &self,
        limit: std::time::Duration,
        max_age: impl FnOnce(&Governor, Timestamp) -> Option<SignedDuration>,
    ) -> bool {
        let mut done = self.overview_done.subscribe();
        let behind = {
            let now = self.now();
            let control = self.lock_control();
            max_age(&control.governor, now).is_some_and(|max_age| {
                control
                    .last_overview_success
                    .is_none_or(|at| now.duration_since(at) > max_age)
            })
        };
        if !behind {
            return false;
        }
        matches!(
            tokio::time::timeout(limit, done.changed()).await,
            Ok(Ok(()))
        )
    }

    /// Runs `read` with shared access to the store.
    ///
    /// # Panics
    ///
    /// If the [`LiveData`] adapter breaks its contract and does not call
    /// `read`.
    pub fn read_store<R>(&self, read: impl FnOnce(&AircraftStore) -> R) -> R {
        let mut read = Some(read);
        let mut result = None;
        self.data.read(&mut |store| {
            if let Some(read) = read.take() {
                result = Some(read(store));
            }
        });
        result.expect("LiveData::read calls its reader once")
    }

    /// The store's epoch: the number of ingested snapshots.
    #[must_use]
    pub fn epoch(&self) -> u64 {
        self.read_store(AircraftStore::epoch)
    }

    /// What changed in the store after `epoch`. See
    /// [`AircraftStore::changes_since`].
    #[must_use]
    pub fn changes_since(&self, epoch: u64) -> Option<Changes> {
        self.read_store(|store| store.changes_since(epoch))
    }

    /// The live trail of `icao24` strictly after `after`, oldest first: the
    /// thinned positions the store accepted over about the last 90 minutes
    /// (see [`TrailConfig`]). Empty if the service has none, for example
    /// while no viewer keeps polling going or right after a restart.
    #[must_use]
    pub fn trail(&self, icao24: Icao24, after: Timestamp) -> Vec<TrailPoint> {
        self.data.trail(icao24, after)
    }

    /// The current status, for `/status` and the `status` field of `/live`.
    #[must_use]
    pub fn status(&self) -> LiveStatus {
        let now = self.now();
        let epoch = self.epoch();
        let mut control = self.lock_control();
        control.drop_idle_viewers(now);
        let governor = &control.governor;
        let config = governor.config();
        let governor_status = governor.status(now);
        let overview = governor.overview_interval(now);
        let ledger_spent = governor.ledger_spent(now);
        let status = live_status(
            governor_status,
            overview,
            control.last_overview_success,
            control.last_fetch.ok,
            now,
        );
        LiveStatus {
            server_time: now,
            status,
            governor_status,
            tier: governor.tier(now),
            budgets: vec![Budget {
                bucket: Bucket::States,
                remaining: self.source.remaining_credits(),
                ledger_spent,
                ledger_limit: config.daily_budget,
                ledger_remaining: config.daily_budget.saturating_sub(ledger_spent),
            }],
            last_fetch: control.last_fetch,
            intervals: Intervals {
                overview,
                focus: governor.focus_interval(now),
            },
            next_poll_s: whole_seconds_up(overview),
            epoch,
            viewers: control.viewers.len(),
        }
    }

    /// Starts [`run`](Self::run) on the current tokio runtime. Abort the
    /// handle to stop polling; polls in flight are dropped.
    pub fn spawn(self: &Arc<Self>) -> JoinHandle<()> {
        tokio::spawn(Arc::clone(self).run())
    }

    /// The polling loop. It never returns.
    pub async fn run(self: Arc<Self>) {
        let mut flights: JoinSet<Result<Snapshot, opensky::Error>> = JoinSet::new();
        let mut in_flight: HashMap<task::Id, Flight> = HashMap::new();
        loop {
            let now = self.now();
            let decision = {
                let mut control = self.lock_control();
                control.drop_idle_viewers(now);
                control.drop_expired_follows(now);
                let viewers: Vec<Viewer> = control.viewers.values().copied().collect();
                let followed = !control.follows.is_empty();
                control.governor.decide_following(now, &viewers, followed)
            };
            for poll in decision.polls() {
                if in_flight.values().any(|(busy, _)| busy.lane == poll.lane) {
                    continue;
                }
                let source = Arc::clone(&self.source);
                let handle = flights.spawn(async move { source.states(&poll).await });
                in_flight.insert(handle.id(), (poll, now));
            }
            let sleep = async {
                match decision.wake_at() {
                    Some(at) => tokio::time::sleep(until(at, self.now())).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                () = sleep => {}
                () = self.wake.notified() => {}
                Some(joined) = flights.join_next_with_id() => {
                    let (id, result) = match joined {
                        Ok((id, result)) => (id, result),
                        Err(error) => {
                            tracing::error!(%error, "OpenSky poll task failed");
                            (error.id(), Err(opensky::Error::Transport(Box::new(error))))
                        }
                    };
                    if let Some((poll, sent_at)) = in_flight.remove(&id) {
                        self.complete(poll, sent_at, &result);
                    }
                }
            }
        }
    }

    /// Reports a finished poll to the governor, logs the credit header and
    /// ingests the snapshot.
    fn complete(&self, poll: Poll, sent_at: Timestamp, result: &Result<Snapshot, opensky::Error>) {
        let remaining = self.source.remaining_credits();
        let elapsed_ms = elapsed_ms(sent_at, self.now());
        let outcome = match result {
            Ok(_) => Outcome::Ok { remaining },
            Err(opensky::Error::RateLimited { retry_after, .. }) => Outcome::RateLimited {
                retry_after: retry_after.and_then(|d| SignedDuration::try_from(d).ok()),
            },
            Err(error) if error.not_sent() => Outcome::NotSent,
            Err(_) => Outcome::Failed,
        };
        log_poll(&poll, &outcome, result, remaining, elapsed_ms);
        if poll.kind == PollKind::Follow {
            let FollowDemand { sessions, aircraft } = self.follow_demand();
            tracing::info!(sessions, aircraft, "polled for followed aircraft only");
        }

        if let Ok(snapshot) = result {
            let started = Instant::now();
            let report = self.data.ingest(&poll, snapshot, self.now());
            tracing::debug!(
                epoch = report.epoch,
                rows = snapshot.states.len(),
                accepted = report.counts.accepted,
                stale = report.counts.stale,
                removed = report.counts.removed,
                ingest_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                "snapshot ingested",
            );
        }

        let ok = result.is_ok();
        {
            let mut control = self.lock_control();
            control.governor.record_poll(sent_at, &poll, outcome);
            control.last_fetch.at = Some(sent_at);
            control.last_fetch.ok = Some(ok);
            if ok {
                control.last_fetch.success_at = Some(sent_at);
                if poll.lane == Lane::Overview {
                    control.last_overview_success = Some(sent_at);
                }
            }
        }
        if poll.lane == Lane::Overview {
            self.overview_done.send_modify(|count| *count += 1);
        }
    }

    fn lock_control(&self) -> MutexGuard<'_, Control> {
        self.control.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl<S> fmt::Debug for LiveService<S> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LiveService").finish_non_exhaustive()
    }
}

/// Logs one poll at info level, with the credit header, so the logs show how
/// OpenSky resets the budget.
fn log_poll(
    poll: &Poll,
    outcome: &Outcome,
    result: &Result<Snapshot, opensky::Error>,
    credits_remaining: Option<u32>,
    elapsed_ms: u64,
) {
    let lane = poll.lane.as_str();
    let kind = poll.kind.as_str();
    let cost = poll.cost();
    match (outcome, result) {
        (_, Ok(snapshot)) => tracing::info!(
            lane,
            kind,
            cost,
            credits_remaining,
            elapsed_ms,
            rows = snapshot.states.len(),
            outcome = "ok",
            "OpenSky states poll",
        ),
        (Outcome::RateLimited { retry_after }, _) => tracing::info!(
            lane,
            kind,
            cost,
            credits_remaining,
            elapsed_ms,
            retry_after_s = retry_after.map(|d| d.as_secs()),
            outcome = "rate_limited",
            "OpenSky states poll",
        ),
        (_, Err(error)) => tracing::info!(
            lane,
            kind,
            cost,
            credits_remaining,
            elapsed_ms,
            %error,
            charged = *outcome == Outcome::Failed,
            outcome = "failed",
            "OpenSky states poll",
        ),
    }
}

/// The contract's status: see [`LiveStatus::status`].
fn live_status(
    governor: Status,
    overview_interval: SignedDuration,
    last_overview_success: Option<Timestamp>,
    last_ok: Option<bool>,
    now: Timestamp,
) -> Status {
    let fresh_for = overview_interval
        .checked_mul(2)
        .unwrap_or(SignedDuration::MAX);
    let fresh = last_overview_success.is_some_and(|at| now.duration_since(at) <= fresh_for);
    if governor == Status::Stale || !fresh {
        Status::Stale
    } else if governor == Status::Degraded || last_ok == Some(false) {
        Status::Degraded
    } else {
        Status::Ok
    }
}

/// `duration` in whole seconds, rounded up.
fn whole_seconds_up(duration: SignedDuration) -> u32 {
    let secs = duration.as_secs() + i64::from(duration.subsec_nanos() > 0);
    u32::try_from(secs).unwrap_or(u32::MAX)
}

/// The time from `now` to `at`, zero if `at` has passed.
fn until(at: Timestamp, now: Timestamp) -> std::time::Duration {
    std::time::Duration::try_from(at.duration_since(now)).unwrap_or_default()
}

fn elapsed_ms(from: Timestamp, to: Timestamp) -> u64 {
    u64::try_from(to.duration_since(from).as_millis()).unwrap_or(0)
}

#[cfg(test)]
mod tests;
