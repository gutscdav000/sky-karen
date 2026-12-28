//! The fetch governor: when to poll OpenSky `/states/all`, and for which area.
//!
//! The governor is pure decision logic. It does no I/O, reads no clock and
//! uses no async runtime. The caller (the live polling loop) does this:
//!
//! 1. It calls [`Governor::decide`] with the current time and the current
//!    viewers. The [`Decision`] holds one [`LaneAction`] per lane.
//! 2. It sends each [`Poll`] in the decision with
//!    [`Client::states`](crate::opensky::Client::states).
//! 3. It reports each result with [`Governor::record_poll`].
//! 4. It calls `decide` again at [`Decision::wake_at`], after each poll, and
//!    when the viewers change.
//!
//! `decide` repeats the same `Poll` until the caller records it. Record each
//! poll before the next call to `decide`.
//!
//! # Lanes
//!
//! - **Overview**: the global query, at 4 credits. Every viewer sees it.
//! - **Focus**: one box of at most 25 square degrees, at 1 credit. The box
//!   follows the selected aircraft of the most recent viewer, or that viewer's
//!   viewport if the viewport is small enough to cost 1 credit. If no viewer
//!   has a selection or a small viewport, the focus lane is off.
//!
//! # Followers
//!
//! A follower wants to know now and then where a few aircraft are, but does
//! not watch the map. [`Governor::decide_following`] takes that demand. A
//! query that names aircraft (`icao24=`) costs as much as the global query,
//! which returns all of them, so one global poll is the batch for every
//! followed aircraft of every session:
//!
//! - While a viewer counts, the overview already covers them: followers
//!   change nothing.
//! - Without a viewer, the overview lane polls at the follow interval, 5
//!   minutes after its last attempt of any kind: at most 12 polls, 48 credits,
//!   an hour. [`Tier::Reduced`] doubles the interval. In [`Tier::Low`] and
//!   [`Tier::Exhausted`] followers get no poll: what is left is for viewers.
//!
//! # Budget
//!
//! OpenSky gives 4,000 states credits per day. The reset time is unknown, so
//! the governor assumes a rolling 24-hour window. The balance is one of two
//! estimates:
//!
//! - the last `X-Rate-Limit-Remaining` header, less the credits the governor
//!   spent after it. This is OpenSky's own count, so the balance follows it
//!   up and down.
//! - the daily budget less the governor's own spends in the last 24 hours:
//!   the own ledger. It is used when no header is known, or when the header
//!   is older than 24 hours.
//!
//! A header only ages while no response brings a new one. In that time the
//! header estimate can only be too low, never too high: every charged poll
//! comes off it, and it does not count credits that OpenSky gives back. A
//! value equal to the last one is not a new reading, because the source
//! reports the last value it saw even if a response had no header.
//!
//! A poll is charged when OpenSky answered with data or may have worked on
//! the request: an error status other than 429, a timeout after the request
//! went out, a body that does not parse. A poll that never reached OpenSky
//! ([`Outcome::NotSent`]: no connection, rejected credentials) and a 429 cost
//! nothing.
//!
//! The governor never starts a scheduled poll that would take the balance below
//! the reserve (400 credits). Only two kinds of poll can use the reserve: the
//! cold-start global poll when the first viewer arrives (at most once per hour)
//! and the hourly 1-credit probe when the budget is exhausted. Each poll needs
//! the balance to cover its cost. Without a header, no rolling 24-hour window
//! has spends above the daily budget; with one, OpenSky's count decides.
//!
//! At the default rates the cost is:
//!
//! | Lane | Interval | Cost | Credits per hour |
//! | --- | --- | --- | --- |
//! | Overview | 30 s | 4 | 480 |
//! | Focus | 10 s | 1 | 360 |
//! | Total | | | 840 |
//!
//! 4,000 / 840 is about 4.8, so the budget gives about 4 viewing hours per day
//! at the full rate if 400 credits stay in reserve (3,600 / 840 = 4.3). The
//! tiers below slow the polls as the balance falls, which extends the time:
//!
//! | Tier | Balance | Overview | Focus | Credits per hour | Hours in the tier |
//! | --- | --- | --- | --- | --- | --- |
//! | [`Tier::Full`] | above 50 % (2,000) | 30 s | 10 s | 840 | 2,000 / 840 = 2.4 |
//! | [`Tier::Reduced`] | 15 % to 50 % (600 to 2,000) | 60 s | 20 s | 420 | 1,400 / 420 = 3.3 |
//! | [`Tier::Low`] | below 15 % (600) | 120 s | off | 120 | 200 / 120 = 1.7 |
//! | [`Tier::Exhausted`] | below reserve + 4 (404) | off | 1 probe/h | 1 | — |
//!
//! With continuous demand from a full budget, live data lasts about 7.4 hours
//! before the status becomes [`Status::Stale`]. Credits spent more than 24
//! hours ago come back, so the tier rises again.
//!
//! A tier can only slow the configured intervals. No interval is shorter than
//! [`MIN_INTERVAL`], the 5-second resolution of OpenSky states.
//!
//! # Rate limits
//!
//! A 429 response pauses its lane for the `Retry-After` time plus a random
//! jitter of 0 to 10 seconds. While a lane is paused, the status is
//! [`Status::Degraded`].

use std::collections::VecDeque;
use std::fmt;

use jiff::{SignedDuration, Timestamp};

use crate::domain::{BoundingBox, Latitude, Longitude, Position};
use crate::opensky::{Area, StatesQuery};

/// The shortest poll interval: OpenSky states have a 5-second resolution.
pub const MIN_INTERVAL: SignedDuration = SignedDuration::from_secs(5);

/// A viewer counts for at least the overview interval plus this fraction of
/// it (a quarter), so a client that polls every `next_poll_s` stays a viewer
/// between its requests, also when a request is a little late.
const IDLE_MARGIN_DIVISOR: i32 = 4;

/// The window the governor assumes for the daily budget.
const BUDGET_WINDOW: SignedDuration = SignedDuration::from_hours(24);

/// The largest focus box side that still costs 1 credit (5 × 5 = 25 sq deg).
const MAX_FOCUS_SPAN_DEGREES: f64 = 5.0;

/// The settings of a [`Governor`]. [`Default`] gives the documented values.
#[derive(Debug, Clone, PartialEq)]
pub struct GovernorConfig {
    /// Time between overview polls at the full rate. Default 30 s.
    pub overview_interval: SignedDuration,
    /// Time between focus polls at the full rate. Default 10 s.
    pub focus_interval: SignedDuration,
    /// Credits that scheduled polls never use. Default 400.
    pub reserve: u32,
    /// A viewer not seen for this long no longer counts. When no viewer
    /// counts, both lanes stop. Default 90 s. The governor uses a longer
    /// time while the overview interval is long: see
    /// [`Governor::idle_timeout`].
    pub idle_timeout: SignedDuration,
    /// Credits per rolling 24 hours. Default 4,000.
    pub daily_budget: u32,
    /// How the intervals slow down as the balance falls.
    pub tiers: TierConfig,
    /// Side of the square focus box around a selected aircraft, in degrees.
    /// At most 5, so that the box costs 1 credit. Default 5.
    pub focus_span_degrees: f64,
    /// The largest random delay added to a `Retry-After` pause. Default 10 s.
    pub max_jitter: SignedDuration,
    /// The pause after a 429 without a `Retry-After` value. Default 5 min.
    pub default_retry_after: SignedDuration,
    /// Time between probes when the budget is exhausted. Default 1 h.
    pub probe_interval: SignedDuration,
    /// Time between global polls when only followers want data. At least the
    /// overview interval. Default 5 min.
    pub follow_interval: SignedDuration,
    /// The shortest time between two cold-start polls. Default 1 h.
    pub cold_start_cooldown: SignedDuration,
    /// Overview data older than this does not count as data for a cold start.
    /// Default 5 min.
    pub cold_start_data_age: SignedDuration,
}

impl Default for GovernorConfig {
    fn default() -> Self {
        Self {
            overview_interval: SignedDuration::from_secs(30),
            focus_interval: SignedDuration::from_secs(10),
            reserve: 400,
            idle_timeout: SignedDuration::from_secs(90),
            daily_budget: 4_000,
            tiers: TierConfig::default(),
            focus_span_degrees: MAX_FOCUS_SPAN_DEGREES,
            max_jitter: SignedDuration::from_secs(10),
            default_retry_after: SignedDuration::from_mins(5),
            probe_interval: SignedDuration::from_hours(1),
            follow_interval: SignedDuration::from_mins(5),
            cold_start_cooldown: SignedDuration::from_hours(1),
            cold_start_data_age: SignedDuration::from_mins(5),
        }
    }
}

/// Budget tiers: thresholds in percent of the daily budget, and how much each
/// tier slows the configured intervals.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TierConfig {
    /// At or below this percentage left, the tier is [`Tier::Reduced`].
    /// Default 50.
    pub reduced_at_percent: u32,
    /// Below this percentage left, the tier is [`Tier::Low`]. Default 15.
    pub low_below_percent: u32,
    /// Interval multiplier for both lanes in [`Tier::Reduced`]. Default 2.
    pub reduced_factor: i32,
    /// Interval multiplier for the overview in [`Tier::Low`]. The focus lane is
    /// off in that tier. Default 4.
    pub low_overview_factor: i32,
}

impl Default for TierConfig {
    fn default() -> Self {
        Self {
            reduced_at_percent: 50,
            low_below_percent: 15,
            reduced_factor: 2,
            low_overview_factor: 4,
        }
    }
}

/// A [`GovernorConfig`] that the governor cannot use.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("invalid governor config: {0}")]
pub struct InvalidConfig(&'static str);

impl GovernorConfig {
    /// Checks the settings.
    ///
    /// # Errors
    /// [`InvalidConfig`] names the first bad setting.
    pub fn validate(&self) -> Result<(), InvalidConfig> {
        let checks: [(bool, &'static str); 13] = [
            (
                self.overview_interval >= MIN_INTERVAL,
                "overview_interval is below 5 s",
            ),
            (
                self.focus_interval >= MIN_INTERVAL,
                "focus_interval is below 5 s",
            ),
            (self.daily_budget > 0, "daily_budget is 0"),
            (
                self.reserve < self.daily_budget,
                "reserve is not below daily_budget",
            ),
            (
                self.idle_timeout.is_positive(),
                "idle_timeout is not positive",
            ),
            (
                self.focus_span_degrees > 0.0 && self.focus_span_degrees <= MAX_FOCUS_SPAN_DEGREES,
                "focus_span_degrees is not in (0, 5]",
            ),
            (!self.max_jitter.is_negative(), "max_jitter is negative"),
            (
                !self.default_retry_after.is_negative(),
                "default_retry_after is negative",
            ),
            (
                self.probe_interval >= MIN_INTERVAL,
                "probe_interval is below 5 s",
            ),
            (
                self.follow_interval >= self.overview_interval,
                "follow_interval is below overview_interval",
            ),
            (
                !self.cold_start_cooldown.is_negative() && !self.cold_start_data_age.is_negative(),
                "a cold-start duration is negative",
            ),
            (
                self.tiers.low_below_percent <= self.tiers.reduced_at_percent
                    && self.tiers.reduced_at_percent <= 100,
                "tier thresholds are not 0 <= low <= reduced <= 100",
            ),
            (
                self.tiers.reduced_factor >= 1
                    && self.tiers.low_overview_factor >= self.tiers.reduced_factor,
                "tier factors are not 1 <= reduced <= low",
            ),
        ];
        match checks.into_iter().find(|(ok, _)| !ok) {
            Some((_, problem)) => Err(InvalidConfig(problem)),
            None => Ok(()),
        }
    }
}

/// How fast the governor polls, from the balance left.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Tier {
    /// The balance cannot pay for an overview poll above the reserve. Only
    /// cold starts and hourly probes run.
    Exhausted,
    /// Below 15 %: the overview at 4× its interval, no focus.
    Low,
    /// 15 % to 50 %: both lanes at 2× their intervals.
    Reduced,
    /// Above 50 %: the configured intervals.
    Full,
}

impl fmt::Display for Tier {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Exhausted => "exhausted",
            Self::Low => "low",
            Self::Reduced => "reduced",
            Self::Full => "full",
        })
    }
}

/// The health of the live data, for clients.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Status {
    /// Polling runs as planned. The plan can be slower than the full rate:
    /// [`Tier::Reduced`] and [`Tier::Low`] save credits and are not failures.
    Ok,
    /// A lane is paused after a 429.
    Degraded,
    /// The budget is exhausted; data is refreshed at most once per hour.
    Stale,
}

impl fmt::Display for Status {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Ok => "ok",
            Self::Degraded => "degraded",
            Self::Stale => "stale",
        })
    }
}

/// One of the two polling lanes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Lane {
    /// The global query.
    Overview,
    /// A small box around the selection or a zoomed viewport.
    Focus,
}

impl Lane {
    /// The lane's name in logs and spans: `overview` or `focus`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Overview => "overview",
            Self::Focus => "focus",
        }
    }
}

/// Why the governor asks for a poll. It decides which budget rules apply.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PollKind {
    /// A regular poll, paid from credits above the reserve.
    Scheduled,
    /// The global poll when the first viewer arrives and there is no data. It
    /// can use the reserve.
    ColdStart,
    /// The hourly 1-credit poll when the budget is exhausted. It can use the
    /// reserve, and its response header shows if credits came back.
    Probe,
    /// A global poll for followed aircraft while no viewer counts. It is paid
    /// from credits above the reserve.
    Follow,
}

impl PollKind {
    /// The kind's name in logs and spans: `scheduled`, `cold_start`, `probe`
    /// or `follow`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Scheduled => "scheduled",
            Self::ColdStart => "cold_start",
            Self::Probe => "probe",
            Self::Follow => "follow",
        }
    }
}

/// A poll to send now. Give it back to [`Governor::record_poll`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Poll {
    /// The lane that asks for the poll.
    pub lane: Lane,
    /// The query to send.
    pub query: StatesQuery,
    /// Why the poll runs.
    pub kind: PollKind,
}

impl Poll {
    /// Credits the poll costs.
    #[must_use]
    pub fn cost(&self) -> u32 {
        self.query.cost()
    }
}

/// What one lane does next.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum LaneAction {
    /// Send this poll now.
    Poll(Poll),
    /// Nothing to send before this time.
    WaitUntil(Timestamp),
    /// The lane does not poll: no viewers, no focus target, or no budget.
    /// Decide again when the viewers change.
    Off,
}

/// The result of [`Governor::decide`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Decision {
    /// The overview lane.
    pub overview: LaneAction,
    /// The focus lane.
    pub focus: LaneAction,
    /// The health of the live data.
    pub status: Status,
    /// The budget tier.
    pub tier: Tier,
    /// The time between overview polls in this tier. In [`Tier::Exhausted`]
    /// this is the [`Tier::Low`] interval, the rate polling resumes at.
    pub overview_interval: SignedDuration,
}

impl Decision {
    /// The polls to send now, overview first.
    pub fn polls(&self) -> impl Iterator<Item = Poll> + '_ {
        [self.overview, self.focus]
            .into_iter()
            .filter_map(|action| match action {
                LaneAction::Poll(poll) => Some(poll),
                _ => None,
            })
    }

    /// The earliest time a lane waits for, if a lane waits.
    #[must_use]
    pub fn wake_at(&self) -> Option<Timestamp> {
        [self.overview, self.focus]
            .into_iter()
            .filter_map(|action| match action {
                LaneAction::WaitUntil(at) => Some(at),
                _ => None,
            })
            .min()
    }

    /// The overview interval in whole seconds, rounded up: the `next_poll_s`
    /// value for clients.
    #[must_use]
    pub fn next_poll_s(&self) -> u32 {
        let secs =
            self.overview_interval.as_secs() + i64::from(self.overview_interval.subsec_nanos() > 0);
        u32::try_from(secs).unwrap_or(u32::MAX)
    }
}

/// One viewer, as the server last saw it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Viewer {
    /// The visible area. A view that crosses the antimeridian must be cut to
    /// one side by the caller.
    pub view: BoundingBox,
    /// The last known position of the selected aircraft, if any.
    pub selected: Option<Position>,
    /// When the viewer last asked for data.
    pub last_seen: Timestamp,
}

/// The result of a poll, for [`Governor::record_poll`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// OpenSky answered with data.
    Ok {
        /// The `X-Rate-Limit-Remaining` value, if the response had one.
        remaining: Option<u32>,
    },
    /// OpenSky answered 429.
    RateLimited {
        /// The `X-Rate-Limit-Retry-After-Seconds` value, if any.
        retry_after: Option<SignedDuration>,
    },
    /// A failure after the request may have reached OpenSky. The governor
    /// counts the cost as spent, because it cannot know whether OpenSky
    /// charged for the request.
    Failed,
    /// The request never reached OpenSky, so it cost nothing. See
    /// [`Error::not_sent`](crate::opensky::Error::not_sent).
    NotSent,
}

/// A source of random jitter for 429 pauses. Tests inject a fixed one.
pub trait Jitter {
    /// A duration from zero to `max`, both included.
    fn sample(&mut self, max: SignedDuration) -> SignedDuration;
}

/// A small seeded pseudo-random [`Jitter`] (`SplitMix64`). Not for security.
#[derive(Debug, Clone)]
pub struct SeededJitter(u64);

impl SeededJitter {
    /// A generator that starts from `seed`.
    #[must_use]
    pub const fn new(seed: u64) -> Self {
        Self(seed)
    }

    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
}

impl Jitter for SeededJitter {
    fn sample(&mut self, max: SignedDuration) -> SignedDuration {
        let Ok(max_ms) = u64::try_from(max.as_millis()) else {
            return SignedDuration::ZERO;
        };
        let ms = self.next_u64() % (max_ms + 1);
        SignedDuration::from_millis(i64::try_from(ms).unwrap_or(0))
    }
}

/// Per-lane state.
#[derive(Debug, Clone, Copy, Default)]
struct LaneState {
    last_attempt: Option<Timestamp>,
    paused_until: Option<Timestamp>,
}

impl LaneState {
    fn paused(&self, now: Timestamp) -> Option<Timestamp> {
        self.paused_until.filter(|until| *until > now)
    }
}

/// The last `X-Rate-Limit-Remaining` value, and what the governor spent after it.
#[derive(Debug, Clone, Copy)]
struct Header {
    at: Timestamp,
    remaining: u32,
    spent_since: u32,
}

/// Decides which `/states/all` polls to send, and when. See the module docs.
#[derive(Debug, Clone)]
pub struct Governor<J = SeededJitter> {
    config: GovernorConfig,
    jitter: J,
    /// Own spends in the budget window, oldest first.
    spends: VecDeque<(Timestamp, u32)>,
    header: Option<Header>,
    overview: LaneState,
    focus: LaneState,
    last_overview_data: Option<Timestamp>,
    last_probe: Option<Timestamp>,
    last_cold_start: Option<Timestamp>,
    active: bool,
    cold_start_pending: bool,
}

impl<J: Jitter> Governor<J> {
    /// A governor with no history: full budget, no data, no viewers.
    ///
    /// # Errors
    /// [`InvalidConfig`] if [`GovernorConfig::validate`] fails.
    pub fn new(config: GovernorConfig, jitter: J) -> Result<Self, InvalidConfig> {
        config.validate()?;
        Ok(Self {
            config,
            jitter,
            spends: VecDeque::new(),
            header: None,
            overview: LaneState::default(),
            focus: LaneState::default(),
            last_overview_data: None,
            last_probe: None,
            last_cold_start: None,
            active: false,
            cold_start_pending: false,
        })
    }

    /// The settings.
    #[must_use]
    pub const fn config(&self) -> &GovernorConfig {
        &self.config
    }

    /// Decides what each lane does at `now`, given the current viewers.
    ///
    /// Viewers not seen within the [idle timeout](Self::idle_timeout) do not
    /// count. Without a counting viewer, both lanes are [`LaneAction::Off`].
    pub fn decide(&mut self, now: Timestamp, viewers: &[Viewer]) -> Decision {
        self.decide_following(now, viewers, false)
    }

    /// Like [`decide`](Self::decide). With `followed`, some session follows
    /// aircraft: without a counting viewer, the overview lane then polls at
    /// the [follow interval](Self::follow_interval) instead of being off.
    pub fn decide_following(
        &mut self,
        now: Timestamp,
        viewers: &[Viewer],
        followed: bool,
    ) -> Decision {
        self.prune(now);
        let balance = self.balance(now);
        let tier = self.tier_for(balance);
        let overview_interval = self.overview_interval_for(tier);
        let idle_timeout = self.idle_timeout_for(overview_interval);
        let active: Vec<&Viewer> = viewers
            .iter()
            .filter(|viewer| now.duration_since(viewer.last_seen) < idle_timeout)
            .collect();
        self.update_session(now, !active.is_empty());

        let status = self.status_for(now, tier);
        let mut decision = Decision {
            overview: LaneAction::Off,
            focus: LaneAction::Off,
            status,
            tier,
            overview_interval,
        };
        if active.is_empty() {
            if followed {
                decision.overview = self.follow_action(now, tier, balance);
            }
            return decision;
        }

        let mut balance = balance;
        decision.overview = self.overview_action(now, tier, balance);
        if let LaneAction::Poll(poll) = decision.overview {
            balance = balance.saturating_sub(poll.cost());
        }
        decision.focus = self.focus_action(now, tier, balance, &active);
        decision
    }

    /// Records the result of a poll that [`decide`](Self::decide) asked for.
    /// `at` is when the poll was sent.
    pub fn record_poll(&mut self, at: Timestamp, poll: &Poll, outcome: Outcome) {
        self.prune(at);
        let max_jitter = self.config.max_jitter;
        let default_retry_after = self.config.default_retry_after;
        let lane = self.lane_mut(poll.lane);
        lane.last_attempt = Some(at);
        match outcome {
            Outcome::Ok { remaining } => {
                lane.paused_until = None;
                self.spend(at, poll.cost());
                // Within the window only: an expired header must not block
                // a new one of the same value.
                let repeated = self.header.is_some_and(|header| {
                    header.at > at - BUDGET_WINDOW && Some(header.remaining) == remaining
                });
                if let Some(remaining) = remaining.filter(|_| !repeated) {
                    self.header = Some(Header {
                        at,
                        remaining,
                        spent_since: 0,
                    });
                }
                if poll.lane == Lane::Overview {
                    self.last_overview_data = Some(at);
                }
            }
            Outcome::RateLimited { retry_after } => {
                let wait = retry_after
                    .unwrap_or(default_retry_after)
                    .max(SignedDuration::ZERO);
                let jitter = self
                    .jitter
                    .sample(max_jitter)
                    .clamp(SignedDuration::ZERO, max_jitter);
                self.lane_mut(poll.lane).paused_until = Some(at + wait + jitter);
            }
            Outcome::Failed => self.spend(at, poll.cost()),
            Outcome::NotSent => {}
        }
        match poll.kind {
            PollKind::Scheduled | PollKind::Follow => {}
            PollKind::ColdStart => {
                self.cold_start_pending = false;
                self.last_cold_start = Some(at);
            }
            PollKind::Probe => self.last_probe = Some(at),
        }
    }

    /// The estimated balance at `now`: the header estimate if a header from
    /// the last 24 hours is known, the own-ledger estimate otherwise.
    #[must_use]
    pub fn balance(&self, now: Timestamp) -> u32 {
        let window_start = now - BUDGET_WINDOW;
        let ledger = self
            .config
            .daily_budget
            .saturating_sub(self.ledger_spent(now));
        let header = self
            .header
            .filter(|header| header.at > window_start)
            .map(|header| header.remaining.saturating_sub(header.spent_since));
        header.unwrap_or(ledger)
    }

    /// Credits the governor's own ledger counts as spent in the 24 hours
    /// before `now`. Unlike [`balance`](Self::balance), this ignores the
    /// provider's header.
    #[must_use]
    pub fn ledger_spent(&self, now: Timestamp) -> u32 {
        let window_start = now - BUDGET_WINDOW;
        self.spends
            .iter()
            .filter(|(at, _)| *at > window_start)
            .map(|(_, cost)| cost)
            .sum()
    }

    /// The time between focus polls at `now`, or `None` when the tier turns
    /// the focus lane off.
    #[must_use]
    pub fn focus_interval(&self, now: Timestamp) -> Option<SignedDuration> {
        self.focus_interval_for(self.tier(now))
    }

    /// The time between global polls for followers alone at `now`, or `None`
    /// when the tier gives them no poll.
    #[must_use]
    pub fn follow_interval(&self, now: Timestamp) -> Option<SignedDuration> {
        self.follow_interval_for(self.tier(now))
    }

    /// Whether a global poll that followers ask for can go out at `now`: the
    /// tier allows it and the overview lane is not paused after a 429.
    #[must_use]
    pub fn follow_can_poll(&self, now: Timestamp) -> bool {
        self.overview.paused(now).is_none() && self.follow_interval(now).is_some()
    }

    /// The budget tier at `now`.
    #[must_use]
    pub fn tier(&self, now: Timestamp) -> Tier {
        self.tier_for(self.balance(now))
    }

    /// The status at `now`.
    #[must_use]
    pub fn status(&self, now: Timestamp) -> Status {
        self.status_for(now, self.tier(now))
    }

    /// The overview interval at `now`. See [`Decision::overview_interval`].
    #[must_use]
    pub fn overview_interval(&self, now: Timestamp) -> SignedDuration {
        self.overview_interval_for(self.tier(now))
    }

    /// How long a viewer counts after it was last seen, at `now`: the
    /// configured idle timeout, or 1.25 overview intervals if that is longer
    /// (150 s at the default low-tier interval of 120 s). Clients poll once
    /// per overview interval (`next_poll_s`), so a shorter time would count
    /// a polling viewer as gone between its polls.
    #[must_use]
    pub fn idle_timeout(&self, now: Timestamp) -> SignedDuration {
        self.idle_timeout_for(self.overview_interval(now))
    }

    /// Whether the overview lane can send a poll at `now` once one is due: it
    /// is not paused after a 429, and the tier pays for it or a cold start is
    /// pending.
    #[must_use]
    pub fn overview_can_poll(&self, now: Timestamp) -> bool {
        self.overview.paused(now).is_none()
            && (self.cold_start_pending || self.tier(now) != Tier::Exhausted)
    }

    fn tier_for(&self, balance: u32) -> Tier {
        let global_cost = StatesQuery::latest(Area::Global).cost();
        if balance < self.config.reserve.saturating_add(global_cost) {
            return Tier::Exhausted;
        }
        let left = u64::from(balance) * 100;
        let budget = u64::from(self.config.daily_budget);
        if left > u64::from(self.config.tiers.reduced_at_percent) * budget {
            Tier::Full
        } else if left >= u64::from(self.config.tiers.low_below_percent) * budget {
            Tier::Reduced
        } else {
            Tier::Low
        }
    }

    fn status_for(&self, now: Timestamp, tier: Tier) -> Status {
        if tier == Tier::Exhausted {
            Status::Stale
        } else if self.overview.paused(now).is_some() || self.focus.paused(now).is_some() {
            Status::Degraded
        } else {
            Status::Ok
        }
    }

    fn idle_timeout_for(&self, overview_interval: SignedDuration) -> SignedDuration {
        let margin = overview_interval / IDLE_MARGIN_DIVISOR;
        self.config
            .idle_timeout
            .max(overview_interval.saturating_add(margin))
    }

    fn overview_interval_for(&self, tier: Tier) -> SignedDuration {
        let factor = match tier {
            Tier::Full => 1,
            Tier::Reduced => self.config.tiers.reduced_factor,
            Tier::Low | Tier::Exhausted => self.config.tiers.low_overview_factor,
        };
        scale(self.config.overview_interval, factor)
    }

    /// The focus interval, or `None` when the tier turns the focus lane off.
    fn focus_interval_for(&self, tier: Tier) -> Option<SignedDuration> {
        match tier {
            Tier::Full => Some(scale(self.config.focus_interval, 1)),
            Tier::Reduced => Some(scale(
                self.config.focus_interval,
                self.config.tiers.reduced_factor,
            )),
            Tier::Low | Tier::Exhausted => None,
        }
    }

    fn follow_interval_for(&self, tier: Tier) -> Option<SignedDuration> {
        match tier {
            Tier::Full => Some(self.config.follow_interval),
            Tier::Reduced => Some(scale(
                self.config.follow_interval,
                self.config.tiers.reduced_factor,
            )),
            Tier::Low | Tier::Exhausted => None,
        }
    }

    /// The overview lane while only followers want data.
    fn follow_action(&self, now: Timestamp, tier: Tier, balance: u32) -> LaneAction {
        let Some(interval) = self.follow_interval_for(tier) else {
            return LaneAction::Off;
        };
        if let Some(until) = self.overview.paused(now) {
            return LaneAction::WaitUntil(until);
        }
        let query = StatesQuery::latest(Area::Global);
        let due = self
            .overview
            .last_attempt
            .map_or(now, |last| last + interval);
        if due > now {
            LaneAction::WaitUntil(due)
        } else if self.spendable(balance) >= query.cost() {
            LaneAction::Poll(Poll {
                lane: Lane::Overview,
                query,
                kind: PollKind::Follow,
            })
        } else {
            LaneAction::Off
        }
    }

    fn overview_action(&self, now: Timestamp, tier: Tier, balance: u32) -> LaneAction {
        if let Some(until) = self.overview.paused(now) {
            return LaneAction::WaitUntil(until);
        }
        let query = StatesQuery::latest(Area::Global);
        let poll = |kind| {
            LaneAction::Poll(Poll {
                lane: Lane::Overview,
                query,
                kind,
            })
        };
        if self.cold_start_pending && balance >= query.cost() {
            return poll(PollKind::ColdStart);
        }
        if tier == Tier::Exhausted {
            return LaneAction::Off;
        }
        let due = self
            .overview
            .last_attempt
            .map_or(now, |last| last + self.overview_interval_for(tier));
        if due > now {
            LaneAction::WaitUntil(due)
        } else if self.spendable(balance) >= query.cost() {
            poll(PollKind::Scheduled)
        } else {
            LaneAction::Off
        }
    }

    fn focus_action(
        &self,
        now: Timestamp,
        tier: Tier,
        balance: u32,
        active: &[&Viewer],
    ) -> LaneAction {
        if tier == Tier::Exhausted {
            return self.probe_action(now, balance, active);
        }
        let (Some(interval), Some(area)) = (self.focus_interval_for(tier), self.focus_area(active))
        else {
            return LaneAction::Off;
        };
        if let Some(until) = self.focus.paused(now) {
            return LaneAction::WaitUntil(until);
        }
        let query = StatesQuery::latest(Area::Region(area));
        let due = self.focus.last_attempt.map_or(now, |last| last + interval);
        if due > now {
            LaneAction::WaitUntil(due)
        } else if self.spendable(balance) >= query.cost() {
            LaneAction::Poll(Poll {
                lane: Lane::Focus,
                query,
                kind: PollKind::Scheduled,
            })
        } else {
            LaneAction::Off
        }
    }

    /// The hourly probe: a 1-credit box on the focus target, or on the centre
    /// of the most recent viewer's view.
    fn probe_action(&self, now: Timestamp, balance: u32, active: &[&Viewer]) -> LaneAction {
        if let Some(until) = self.focus.paused(now) {
            return LaneAction::WaitUntil(until);
        }
        let area = self.focus_area(active).or_else(|| {
            let viewer = most_recent(active.iter().copied())?;
            square_around(centre(&viewer.view)?, self.config.focus_span_degrees)
        });
        let Some(area) = area else {
            return LaneAction::Off;
        };
        let query = StatesQuery::latest(Area::Region(area));
        let last_spend = self.spends.back().map(|(at, _)| *at);
        let due = self
            .last_probe
            .max(last_spend)
            .map_or(now, |last| last + self.config.probe_interval);
        if due > now {
            LaneAction::WaitUntil(due)
        } else if balance >= query.cost() {
            LaneAction::Poll(Poll {
                lane: Lane::Focus,
                query,
                kind: PollKind::Probe,
            })
        } else {
            LaneAction::WaitUntil(now + self.config.probe_interval)
        }
    }

    /// The focus box of the most recent viewer that has a focus target.
    fn focus_area(&self, active: &[&Viewer]) -> Option<BoundingBox> {
        let mut best: Option<(Timestamp, BoundingBox)> = None;
        for viewer in active {
            let Some(area) = self.focus_target(viewer) else {
                continue;
            };
            if best.is_none_or(|(seen, _)| viewer.last_seen > seen) {
                best = Some((viewer.last_seen, area));
            }
        }
        best.map(|(_, area)| area)
    }

    /// A square around the selected aircraft, or the view if it costs 1 credit.
    fn focus_target(&self, viewer: &Viewer) -> Option<BoundingBox> {
        if let Some(selected) = viewer.selected {
            return square_around(selected, self.config.focus_span_degrees);
        }
        (StatesQuery::latest(Area::Region(viewer.view)).cost() == 1).then_some(viewer.view)
    }

    fn spendable(&self, balance: u32) -> u32 {
        balance.saturating_sub(self.config.reserve)
    }

    fn update_session(&mut self, now: Timestamp, active: bool) {
        if active && !self.active {
            let has_data = self
                .last_overview_data
                .is_some_and(|at| now.duration_since(at) <= self.config.cold_start_data_age);
            let cooled_down = self
                .last_cold_start
                .is_none_or(|at| now.duration_since(at) >= self.config.cold_start_cooldown);
            self.cold_start_pending = !has_data && cooled_down;
        }
        if !active {
            self.cold_start_pending = false;
        }
        self.active = active;
    }

    fn spend(&mut self, at: Timestamp, cost: u32) {
        self.spends.push_back((at, cost));
        if let Some(header) = &mut self.header {
            header.spent_since = header.spent_since.saturating_add(cost);
        }
    }

    /// Drops spends that left the budget window.
    fn prune(&mut self, now: Timestamp) {
        let window_start = now - BUDGET_WINDOW;
        while self
            .spends
            .front()
            .is_some_and(|(at, _)| *at <= window_start)
        {
            self.spends.pop_front();
        }
    }

    fn lane_mut(&mut self, lane: Lane) -> &mut LaneState {
        match lane {
            Lane::Overview => &mut self.overview,
            Lane::Focus => &mut self.focus,
        }
    }
}

/// `interval` times `factor`, never below [`MIN_INTERVAL`].
fn scale(interval: SignedDuration, factor: i32) -> SignedDuration {
    interval
        .checked_mul(factor.max(1))
        .unwrap_or(SignedDuration::MAX)
        .max(MIN_INTERVAL)
}

fn most_recent<'a>(viewers: impl Iterator<Item = &'a Viewer>) -> Option<&'a Viewer> {
    viewers.reduce(|best, viewer| {
        if viewer.last_seen > best.last_seen {
            viewer
        } else {
            best
        }
    })
}

fn centre(view: &BoundingBox) -> Option<Position> {
    Some(Position {
        latitude: Latitude::from_degrees(f64::midpoint(
            view.south().degrees(),
            view.north().degrees(),
        ))
        .ok()?,
        longitude: Longitude::from_degrees(f64::midpoint(
            view.west().degrees(),
            view.east().degrees(),
        ))
        .ok()?,
    })
}

/// A `span` × `span` degree box centred on `centre`, shifted to stay inside
/// the map and on one side of the antimeridian.
fn square_around(centre: Position, span: f64) -> Option<BoundingBox> {
    let half = span / 2.0;
    let south = (centre.latitude.degrees() - half).clamp(-90.0, 90.0 - span);
    let west = (centre.longitude.degrees() - half).clamp(-180.0, 180.0 - span);
    BoundingBox::new(
        south,
        west,
        (south + span).min(90.0),
        (west + span).min(180.0),
    )
    .ok()
}

#[cfg(test)]
mod tests;
