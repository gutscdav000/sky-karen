//! `GET /api/v1/status`: server health, governor tier and credit budgets.
//!
//! The handler asks a [`StatusSource`] for a [`ServerStatus`] and renders
//! it as the contract's `StatusResponse`. The server answers from the live
//! service (`LiveService`); [`NotStarted`] stands in where no live service
//! is wired, such as in tests.

use std::num::NonZeroU32;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderValue, header};
use axum::response::{IntoResponse, Response};
use jiff::Timestamp;
use serde::Serialize;

use super::AppState;
use crate::live::SessionStats;

/// Something that knows the current server status, such as the governor.
///
/// It must answer from memory: the contract says `/status` never calls an
/// upstream provider.
pub trait StatusSource: Send + Sync + 'static {
    /// The status right now.
    fn status(&self) -> ServerStatus;
}

/// The server status, in provider-neutral form.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerStatus {
    /// Quality of the live data.
    pub health: LiveHealth,
    /// Name of the current governor tier, for example `full`. One of the
    /// contract's `GovernorTier` values.
    pub tier: String,
    /// One entry per upstream credit bucket.
    pub budgets: Vec<BudgetStatus>,
    /// The last upstream fetch for `/api/v1/live`.
    pub last_fetch: LastFetch,
    /// Current upstream poll intervals.
    pub intervals: PollIntervals,
    /// The active sessions and the session counts; `None` without a live
    /// service.
    pub sessions: Option<SessionStats>,
}

/// Quality of the live data (the contract's `LiveStatus`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveHealth {
    /// The last upstream fetch succeeded on schedule. The schedule can be
    /// slower than the full rate to save credits.
    Ok,
    /// An upstream failure while the data is still recent: a failed fetch
    /// or a pause after a 429.
    Degraded,
    /// The newest upstream data is old, or there is none yet.
    Stale,
}

/// The credit budget of one upstream bucket for the current day.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BudgetStatus {
    /// Upstream provider, for example `opensky`.
    pub provider: String,
    /// Credit bucket, for example `states`.
    pub bucket: String,
    /// Credits left as the provider last reported them; `None` before the
    /// first call to this bucket.
    pub remaining: Option<u32>,
    /// Credits spent today by the server's own ledger.
    pub ledger_spent: u32,
    /// Daily credit limit of the server's own ledger.
    pub ledger_limit: u32,
}

/// The last upstream fetch. Every field is `None` before the first attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct LastFetch {
    /// When the last attempt was made.
    pub at: Option<Timestamp>,
    /// Whether the last attempt succeeded.
    pub ok: Option<bool>,
    /// When the last successful fetch was made.
    pub success_at: Option<Timestamp>,
}

/// Upstream poll intervals in whole seconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PollIntervals {
    /// Seconds between fetches of the overview area.
    pub overview_s: NonZeroU32,
    /// Seconds between fetches of the selected aircraft.
    pub focus_s: NonZeroU32,
}

/// The server's version and commit, reported in `/status`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildInfo {
    /// Server version, for example `0.1.0`.
    pub version: String,
    /// Git commit of the build, if known.
    pub commit: Option<String>,
}

impl BuildInfo {
    /// This crate's version, with no commit.
    #[must_use]
    pub fn from_crate() -> Self {
        Self {
            version: env!("CARGO_PKG_VERSION").to_owned(),
            commit: None,
        }
    }
}

/// The status before the governor exists or has started: no fetch yet, no
/// budgets, and data marked `stale` because there is none.
#[derive(Debug, Clone, Copy, Default)]
pub struct NotStarted;

impl NotStarted {
    /// The tier name reported while nothing polls upstream.
    pub const TIER: &'static str = "not_started";
    /// Placeholder overview interval: the planned default.
    pub const OVERVIEW_S: u32 = 30;
    /// Placeholder focus interval: the planned default.
    pub const FOCUS_S: u32 = 10;
}

impl StatusSource for NotStarted {
    fn status(&self) -> ServerStatus {
        ServerStatus {
            health: LiveHealth::Stale,
            tier: Self::TIER.to_owned(),
            budgets: Vec::new(),
            last_fetch: LastFetch::default(),
            intervals: PollIntervals {
                overview_s: NonZeroU32::new(Self::OVERVIEW_S).expect("non-zero constant"),
                focus_s: NonZeroU32::new(Self::FOCUS_S).expect("non-zero constant"),
            },
            sessions: None,
        }
    }
}

pub(super) async fn get_status(State(state): State<AppState>) -> Response {
    let mut status = state.status.status();
    if let Some(trace) = &state.trace {
        status.budgets.push(trace.budget());
    }
    let body = StatusBody::new(Timestamp::now(), &status, &state.build);
    let mut response = Json(body).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[derive(Debug, Serialize)]
struct StatusBody<'a> {
    server_time: f64,
    status: &'static str,
    governor: Governor<'a>,
    budgets: Vec<BudgetBody<'a>>,
    last_fetch: LastFetchBody,
    intervals: IntervalsBody,
    #[serde(skip_serializing_if = "Option::is_none")]
    sessions: Option<SessionsBody>,
    build: BuildBody<'a>,
}

#[derive(Debug, Serialize)]
struct Governor<'a> {
    tier: &'a str,
}

#[derive(Debug, Serialize)]
struct BudgetBody<'a> {
    provider: &'a str,
    bucket: &'a str,
    remaining: Option<u32>,
    ledger_spent: u32,
    ledger_limit: u32,
    ledger_remaining: u32,
}

#[derive(Debug, Serialize)]
struct LastFetchBody {
    at: Option<f64>,
    ok: Option<bool>,
    success_at: Option<f64>,
}

#[derive(Debug, Serialize)]
struct IntervalsBody {
    overview_s: NonZeroU32,
    focus_s: NonZeroU32,
}

#[derive(Debug, Serialize)]
struct SessionsBody {
    limit: usize,
    active: usize,
    admitted: u64,
    released: u64,
    expired: u64,
    rejected: u64,
}

impl From<SessionStats> for SessionsBody {
    fn from(stats: SessionStats) -> Self {
        Self {
            limit: stats.limit,
            active: stats.active,
            admitted: stats.admitted,
            released: stats.released,
            expired: stats.expired,
            rejected: stats.rejected,
        }
    }
}

#[derive(Debug, Serialize)]
struct BuildBody<'a> {
    version: &'a str,
    commit: Option<&'a str>,
}

impl<'a> StatusBody<'a> {
    fn new(now: Timestamp, status: &'a ServerStatus, build: &'a BuildInfo) -> Self {
        Self {
            server_time: unix_seconds(now),
            status: match status.health {
                LiveHealth::Ok => "ok",
                LiveHealth::Degraded => "degraded",
                LiveHealth::Stale => "stale",
            },
            governor: Governor { tier: &status.tier },
            budgets: status
                .budgets
                .iter()
                .map(|b| BudgetBody {
                    provider: &b.provider,
                    bucket: &b.bucket,
                    remaining: b.remaining,
                    ledger_spent: b.ledger_spent,
                    ledger_limit: b.ledger_limit,
                    ledger_remaining: b.ledger_limit.saturating_sub(b.ledger_spent),
                })
                .collect(),
            last_fetch: LastFetchBody {
                at: status.last_fetch.at.map(unix_seconds),
                ok: status.last_fetch.ok,
                success_at: status.last_fetch.success_at.map(unix_seconds),
            },
            intervals: IntervalsBody {
                overview_s: status.intervals.overview_s,
                focus_s: status.intervals.focus_s,
            },
            sessions: status.sessions.map(SessionsBody::from),
            build: BuildBody {
                version: &build.version,
                commit: build.commit.as_deref(),
            },
        }
    }
}

/// Seconds since the Unix epoch, rounded to milliseconds.
pub(super) fn unix_seconds(time: Timestamp) -> f64 {
    // Millisecond precision is plenty for clock correction, and an i64 of
    // milliseconds converts to f64 exactly for the next few hundred years.
    #[allow(clippy::cast_precision_loss)]
    let millis = time.as_millisecond() as f64;
    millis / 1000.0
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn render(now: Timestamp, status: &ServerStatus, build: &BuildInfo) -> Value {
        serde_json::to_value(StatusBody::new(now, status, build)).unwrap()
    }

    fn secs(n: u32) -> NonZeroU32 {
        NonZeroU32::new(n).unwrap()
    }

    #[test]
    fn not_started_renders_nulls_and_no_budgets() {
        let now = Timestamp::from_millisecond(1_797_432_608_400).unwrap();
        let build = BuildInfo {
            version: "0.1.0".into(),
            commit: None,
        };
        assert_eq!(
            render(now, &NotStarted.status(), &build),
            json!({
                "server_time": 1_797_432_608.4,
                "status": "stale",
                "governor": {"tier": "not_started"},
                "budgets": [],
                "last_fetch": {"at": null, "ok": null, "success_at": null},
                "intervals": {"overview_s": 30, "focus_s": 10},
                "build": {"version": "0.1.0", "commit": null},
            })
        );
    }

    #[test]
    fn renders_a_running_governor() {
        let at = Timestamp::from_millisecond(1_797_432_601_200).unwrap();
        let status = ServerStatus {
            health: LiveHealth::Degraded,
            tier: "reduced".into(),
            budgets: vec![BudgetStatus {
                provider: "opensky".into(),
                bucket: "states".into(),
                remaining: Some(3212),
                ledger_spent: 788,
                ledger_limit: 4000,
            }],
            last_fetch: LastFetch {
                at: Some(at),
                ok: Some(false),
                success_at: Some(at),
            },
            intervals: PollIntervals {
                overview_s: secs(60),
                focus_s: secs(15),
            },
            sessions: Some(SessionStats {
                limit: 100,
                active: 12,
                admitted: 45,
                released: 28,
                expired: 5,
                rejected: 3,
            }),
        };
        let build = BuildInfo {
            version: "0.1.0".into(),
            commit: Some("efc4736".into()),
        };
        let body = render(at, &status, &build);
        assert_eq!(body["status"], "degraded");
        assert_eq!(body["governor"]["tier"], "reduced");
        assert_eq!(
            body["budgets"],
            json!([{"provider": "opensky", "bucket": "states", "remaining": 3212,
                    "ledger_spent": 788, "ledger_limit": 4000, "ledger_remaining": 3212}])
        );
        assert_eq!(
            body["last_fetch"],
            json!({"at": 1_797_432_601.2, "ok": false, "success_at": 1_797_432_601.2})
        );
        assert_eq!(body["intervals"], json!({"overview_s": 60, "focus_s": 15}));
        assert_eq!(
            body["sessions"],
            json!({"limit": 100, "active": 12, "admitted": 45,
                    "released": 28, "expired": 5, "rejected": 3})
        );
        assert_eq!(body["build"]["commit"], "efc4736");
    }

    #[test]
    fn ledger_remaining_never_goes_below_zero() {
        let mut status = NotStarted.status();
        status.budgets.push(BudgetStatus {
            provider: "opensky".into(),
            bucket: "states".into(),
            remaining: Some(0),
            ledger_spent: 4100,
            ledger_limit: 4000,
        });
        let body = render(Timestamp::UNIX_EPOCH, &status, &BuildInfo::from_crate());
        assert_eq!(body["budgets"][0]["ledger_remaining"], 0);
    }
}
