//! `GET /api/v1/aircraft/{icao24}/trace`: one aircraft's stored positions
//! from ADSB.lol over about the last day, split into legs.
//!
//! Every ADSB.lol trace request spends one request from the client's daily
//! budget, so answers are cached per aircraft:
//!
//! - A trace is reused for [`TraceCacheSettings::ttl`] (5 minutes, the
//!   contract's `Cache-Control: max-age=300`). After that it is fetched
//!   again, but the old copy stays in the cache: when the budget is spent or
//!   ADSB.lol fails, it is served with `stale_reason` saying which. Every
//!   copy keeps the time it was fetched, which the answer reports as
//!   `fetched_at`.
//! - "ADSB.lol has no trace" is reused for
//!   [`TraceCacheSettings::not_found_ttl`] (1 minute), so repeated clicks on
//!   an aircraft without a trace do not spend the budget. It is never served
//!   once expired.
//! - The cache holds at most [`TraceCacheSettings::capacity`] aircraft; the
//!   least recently used goes first.
//! - Concurrent requests for the same aircraft share one ADSB.lol request.
//!
//! # Live tail
//!
//! ADSB.lol's stored trace can be about an hour behind real time. On every
//! request, on top of the cached (fresh or stale) ADSB.lol answer, the
//! handler appends the live service's trail for the aircraft (see
//! [`crate::live::Trails`]): the positions strictly newer than ADSB.lol's
//! last point, from the OpenSky polls the server already sends. The tail is
//! never cached here. It extends the last leg if that leg's last point is
//! airborne and the gap is at most [`MAX_JOIN_GAP_S`]; otherwise it is a new
//! leg (a landed leg means a new flight). `sources` and `attribution` then
//! add `OpenSky Network`; `fetched_at` and `stale_reason` stay about the
//! ADSB.lol copy, and `ongoing` uses the merged last point. A 404 stays a
//! 404: the tail alone never makes a trace. Without a live service (see
//! [`AppState::with_trail`]) the endpoint answers exactly as ADSB.lol alone.

use std::collections::HashMap;
use std::collections::hash_map::Entry as MapEntry;
use std::future::Future;
use std::num::{NonZeroU32, NonZeroUsize};
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderValue, header};
use axum::response::{IntoResponse, Response};
use jiff::{SignedDuration, Timestamp};
use serde::Serialize;
use tokio::sync::OnceCell;

use super::aircraft::{parse_icao24, source};
use super::live::{RequestViewer, whole_seconds_up};
use super::status::{BudgetStatus, unix_seconds};
use super::{ApiError, AppState};
use crate::adsblol::{self, Altitude, Trace, TracePoint, TraceSpan};
use crate::domain::Icao24;
use crate::live::{LiveService, StatesSource, TrailPoint};

/// `Cache-Control` of every successful answer, as the contract requires.
const CACHE_CONTROL: &str = "max-age=300";

/// The name in `sources` and `attribution`. The contract requires exactly
/// this string.
const ADSBLOL: &str = "ADSB.lol";

/// A leg is `ongoing` if it is the last one and its last point is at most
/// this many seconds older than the response.
const ONGOING_MAX_AGE_S: f64 = 900.0;

/// The longest gap, in seconds, between the last leg's last point and the
/// first live point across which the live tail extends that leg. A longer
/// gap starts a new leg. Two hours: longer than ADSB.lol's usual delay of
/// about an hour plus the trail's 90-minute window, so the tail joins an
/// airborne leg whenever it can; an aircraft airborne at both ends of a gap
/// that long is very likely still on the same flight.
const MAX_JOIN_GAP_S: i64 = 2 * 3600;

/// `Retry-After` of a 503 when ADSB.lol gave no delay.
const UPSTREAM_RETRY_S: u32 = 60;

/// How the trace endpoint caches ADSB.lol answers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TraceCacheSettings {
    /// How long a trace is reused before it is fetched again. Default 5
    /// minutes, which the contract's `Cache-Control: max-age=300` promises;
    /// change it only in tests.
    pub ttl: Duration,
    /// How long "ADSB.lol has no trace" is reused. Default 1 minute: short,
    /// because a new flight can appear at any time.
    pub not_found_ttl: Duration,
    /// How many aircraft the cache holds, expired traces included; the
    /// least recently used goes first. Default 64. A full day's trace is a
    /// few hundred kilobytes at most.
    pub capacity: NonZeroUsize,
}

impl Default for TraceCacheSettings {
    fn default() -> Self {
        Self {
            ttl: Duration::from_mins(5),
            not_found_ttl: Duration::from_mins(1),
            capacity: NonZeroUsize::new(64).expect("64 is not zero"),
        }
    }
}

/// What the trace endpoint needs from the live service: the live trail of
/// one aircraft. [`LiveService`] implements it; tests use a fake.
pub trait LiveTrail: Send + Sync + 'static {
    /// The trail of `icao24` strictly after `after`, oldest first.
    fn trail_after(&self, icao24: Icao24, after: Timestamp) -> Vec<TrailPoint>;
}

impl<S: StatesSource> LiveTrail for LiveService<S> {
    fn trail_after(&self, icao24: Icao24, after: Timestamp) -> Vec<TrailPoint> {
        self.trail(icao24, after)
    }
}

/// Where the trace endpoint gets a flight history. [`adsblol::Client`] is
/// the real source; another adapter can wrap it, for example to trace each
/// request.
pub trait TraceSource: Send + Sync + 'static {
    /// The trace of `icao24` over `span`; `None` if the provider has none.
    fn trace(
        &self,
        icao24: Icao24,
        span: TraceSpan,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Trace>, adsblol::Error>> + Send + '_>>;

    /// Requests allowed per daily quota window.
    fn daily_request_limit(&self) -> u32;

    /// Requests left in the current quota window.
    fn remaining_requests(&self) -> u32;
}

impl TraceSource for adsblol::Client {
    fn trace(
        &self,
        icao24: Icao24,
        span: TraceSpan,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Trace>, adsblol::Error>> + Send + '_>> {
        Box::pin(adsblol::Client::trace(self, icao24, span))
    }

    fn daily_request_limit(&self) -> u32 {
        adsblol::Client::daily_request_limit(self)
    }

    fn remaining_requests(&self) -> u32 {
        adsblol::Client::remaining_requests(self)
    }
}

/// Fetches traces from ADSB.lol through the cache.
pub(super) struct TraceLookup {
    client: Box<dyn TraceSource>,
    cache: Mutex<TraceCache>,
    /// One cell per aircraft being fetched; every request for it waits on
    /// the same cell.
    in_flight: Mutex<HashMap<Icao24, Arc<OnceCell<Outcome>>>>,
}

/// A trace as ADSB.lol sent it, in contract form, with when it arrived.
#[derive(Debug, Clone)]
pub(super) struct Fetched {
    pub(super) legs: Arc<[Leg]>,
    pub(super) fetched_at: Timestamp,
}

/// What a request gets.
#[derive(Debug, Clone)]
pub(super) struct Served {
    pub(super) trace: Fetched,
    /// `None` for a fresh answer; else why an old copy is served.
    pub(super) stale_reason: Option<StaleReason>,
}

/// The contract's `TraceStaleReason`: why an old cached copy is served.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum StaleReason {
    /// The daily ADSB.lol request budget is spent.
    BudgetExhausted,
    /// ADSB.lol failed.
    UpstreamUnavailable,
}

/// The result of one ADSB.lol request (or of a fresh cache entry found by a
/// request that waited for the lock), shared by every waiting request.
#[derive(Debug, Clone)]
enum Outcome {
    Found(Fetched),
    NotFound,
    BudgetExhausted { resets_at: Timestamp },
    Unavailable { retry_after: Option<Duration> },
}

impl TraceLookup {
    pub(super) fn new(client: impl TraceSource, settings: TraceCacheSettings) -> Self {
        Self {
            client: Box::new(client),
            cache: Mutex::new(TraceCache::new(settings)),
            in_flight: Mutex::default(),
        }
    }

    /// The ADSB.lol budget entry for `/status`.
    pub(super) fn budget(&self) -> BudgetStatus {
        let limit = self.client.daily_request_limit();
        BudgetStatus {
            provider: "adsblol".into(),
            bucket: "trace".into(),
            remaining: None,
            ledger_spent: limit.saturating_sub(self.client.remaining_requests()),
            ledger_limit: limit,
        }
    }

    /// The trace of `icao24`: fresh from the cache, else from ADSB.lol,
    /// else the newest cached copy with the reason it is stale.
    pub(super) async fn get(&self, icao24: Icao24) -> Result<Served, ApiError> {
        // Bound first, so the cache lock is not held across the fetch.
        let cached = self.cache().fresh(icao24, Instant::now());
        let outcome = match cached {
            Some(outcome) => outcome,
            None => self.fetch_once(icao24).await,
        };
        match outcome {
            Outcome::Found(trace) => Ok(Served {
                trace,
                stale_reason: None,
            }),
            Outcome::NotFound => Err(not_found(icao24)),
            failure => match self.cache().newest(icao24) {
                Some(trace) => Ok(Served {
                    trace,
                    stale_reason: Some(stale_reason(&failure)),
                }),
                None => Err(failure_error(&failure)),
            },
        }
    }

    /// Fetches `icao24`, or waits for the fetch another request started.
    async fn fetch_once(&self, icao24: Icao24) -> Outcome {
        let cell = self.in_flight().entry(icao24).or_default().clone();
        let outcome = cell
            .get_or_init(|| async {
                // Another request may have filled the cache between our
                // cache check and taking the cell.
                if let Some(outcome) = self.cache().fresh(icao24, Instant::now()) {
                    return outcome;
                }
                self.fetch(icao24).await
            })
            .await
            .clone();
        if let MapEntry::Occupied(entry) = self.in_flight().entry(icao24)
            && Arc::ptr_eq(entry.get(), &cell)
        {
            entry.remove();
        }
        outcome
    }

    async fn fetch(&self, icao24: Icao24) -> Outcome {
        let result = self.client.trace(icao24, TraceSpan::Full).await;
        let outcome = match result {
            Ok(Some(trace)) => {
                let legs = legs(&trace);
                if legs.is_empty() {
                    Outcome::NotFound
                } else {
                    Outcome::Found(Fetched {
                        legs: legs.into(),
                        fetched_at: Timestamp::now(),
                    })
                }
            }
            Ok(None) => Outcome::NotFound,
            Err(adsblol::Error::BudgetExhausted { resets_at, .. }) => {
                tracing::info!(%icao24, %resets_at, "ADSB.lol budget spent; trace not fetched");
                Outcome::BudgetExhausted { resets_at }
            }
            Err(error) => {
                let retry_after = match &error {
                    adsblol::Error::RateLimited { retry_after } => *retry_after,
                    _ => None,
                };
                tracing::warn!(
                    %icao24,
                    error = &error as &dyn std::error::Error,
                    "ADSB.lol trace request failed",
                );
                Outcome::Unavailable { retry_after }
            }
        };
        match &outcome {
            Outcome::Found(trace) => {
                self.cache()
                    .insert(icao24, Stored::Found(trace.clone()), Instant::now());
            }
            Outcome::NotFound => self
                .cache()
                .insert(icao24, Stored::NotFound, Instant::now()),
            Outcome::BudgetExhausted { .. } | Outcome::Unavailable { .. } => {}
        }
        outcome
    }

    fn cache(&self) -> MutexGuard<'_, TraceCache> {
        self.cache.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn in_flight(&self) -> MutexGuard<'_, HashMap<Icao24, Arc<OnceCell<Outcome>>>> {
        self.in_flight
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

fn not_found(icao24: Icao24) -> ApiError {
    ApiError::NotFound(format!("ADSB.lol has no stored positions for {icao24}"))
}

/// Why a failed fetch makes the answer an old cached copy.
fn stale_reason(failure: &Outcome) -> StaleReason {
    match failure {
        Outcome::BudgetExhausted { .. } => StaleReason::BudgetExhausted,
        Outcome::Unavailable { .. } | Outcome::Found(_) | Outcome::NotFound => {
            StaleReason::UpstreamUnavailable
        }
    }
}

fn failure_error(failure: &Outcome) -> ApiError {
    let upstream = |retry_after_s| ApiError::UpstreamUnavailable {
        message: "ADSB.lol did not answer and no cached trace is available".into(),
        retry_after_s,
    };
    match failure {
        Outcome::BudgetExhausted { resets_at } => ApiError::BudgetExhausted {
            message: "the daily ADSB.lol request budget is spent and no cached trace is available"
                .into(),
            retry_after_s: whole_seconds_up(resets_at.duration_since(Timestamp::now())),
        },
        Outcome::Unavailable {
            retry_after: Some(delay),
        } => upstream(whole_seconds_up(
            SignedDuration::try_from(*delay).unwrap_or_default(),
        )),
        Outcome::Unavailable { retry_after: None } | Outcome::Found(_) | Outcome::NotFound => {
            upstream(NonZeroU32::new(UPSTREAM_RETRY_S).unwrap_or(NonZeroU32::MIN))
        }
    }
}

// ---- Handler -----------------------------------------------------------------

pub(super) async fn get_trace(
    State(state): State<AppState>,
    Path(raw): Path<String>,
    RawQuery(query): RawQuery,
    viewer: RequestViewer,
) -> Result<Response, ApiError> {
    if query.is_some_and(|q| !q.is_empty()) {
        return Err(ApiError::BadRequest(
            "the trace endpoint takes no query parameters".into(),
        ));
    }
    let icao24 = parse_icao24(&raw)?;
    viewer.admit(&state)?;
    let Some(lookup) = state.trace.as_deref() else {
        return Err(ApiError::UpstreamUnavailable {
            message: "the trace endpoint is not configured".into(),
            retry_after_s: NonZeroU32::new(UPSTREAM_RETRY_S).unwrap_or(NonZeroU32::MIN),
        });
    };
    let served = lookup.get(icao24).await?;
    let tail = match (state.trail.as_deref(), served.trace.legs.last()) {
        (Some(trail), Some(last)) => {
            let after = Timestamp::from_second(last.end()).unwrap_or(Timestamp::MIN);
            Tail::new(&served.trace.legs, &trail.trail_after(icao24, after))
        }
        _ => Tail::None,
    };
    let body = TraceBody::new(icao24, &served, &tail, Timestamp::now());
    let mut response = Json(body).into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(CACHE_CONTROL),
    );
    Ok(response)
}

// ---- Body --------------------------------------------------------------------

/// One leg in the contract's columnar form, without the fields that depend
/// on the response time. Never empty.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Leg {
    t: Vec<i64>,
    lat: Vec<f64>,
    lon: Vec<f64>,
    alt: Vec<Option<f64>>,
    gs: Vec<Option<f64>>,
    trk: Vec<Option<f64>>,
    gnd: Vec<u8>,
}

impl Leg {
    fn with_capacity(n: usize) -> Self {
        Self {
            t: Vec::with_capacity(n),
            lat: Vec::with_capacity(n),
            lon: Vec::with_capacity(n),
            alt: Vec::with_capacity(n),
            gs: Vec::with_capacity(n),
            trk: Vec::with_capacity(n),
            gnd: Vec::with_capacity(n),
        }
    }

    fn push(&mut self, t: i64, point: &TracePoint) {
        let height = point.geometric_altitude.or(match point.altitude {
            Some(Altitude::Barometric(m) | Altitude::Geometric(m)) => Some(m),
            Some(Altitude::Ground) | None => None,
        });
        self.t.push(t);
        self.lat.push(round(point.position.latitude.degrees(), 1e5));
        self.lon
            .push(round(point.position.longitude.degrees(), 1e5));
        self.alt.push(finite(height.map(|m| round(m.0, 10.0))));
        self.gs
            .push(finite(point.ground_speed.map(|s| round(s.0, 10.0))).filter(|s| *s >= 0.0));
        self.trk.push(point.true_track.map(|h| {
            let rounded = round(h.degrees(), 10.0);
            if rounded >= 360.0 { 0.0 } else { rounded }
        }));
        self.gnd
            .push(u8::from(matches!(point.altitude, Some(Altitude::Ground))));
    }

    /// Appends a live point, with the same units and rounding as
    /// [`push`](Self::push): no altitude on the ground.
    fn push_live(&mut self, point: &TrailPoint) {
        let on_ground = point.on_ground();
        self.t.push(point.time_second());
        self.lat.push(round(point.latitude(), 1e5));
        self.lon.push(round(point.longitude(), 1e5));
        self.alt.push(if on_ground {
            None
        } else {
            finite(point.altitude().map(|m| round(m.0, 10.0)))
        });
        self.gs
            .push(finite(point.ground_speed().map(|s| round(s.0, 10.0))).filter(|s| *s >= 0.0));
        self.trk.push(point.true_track().map(|h| {
            let rounded = round(h.degrees(), 10.0);
            if rounded >= 360.0 { 0.0 } else { rounded }
        }));
        self.gnd.push(u8::from(on_ground));
    }

    fn start(&self) -> i64 {
        self.t[0]
    }

    fn end(&self) -> i64 {
        self.t[self.t.len() - 1]
    }
}

/// The trace's legs in contract form: times in whole seconds, strictly
/// increasing across the whole trace (a point at or before the previous
/// kept second is dropped, so same-second duplicates keep the first), and
/// legs left empty by that dropped.
fn legs(trace: &Trace) -> Vec<Leg> {
    let mut last: Option<i64> = None;
    trace
        .legs()
        .filter_map(|points| {
            let mut leg = Leg::with_capacity(points.len());
            for point in points {
                let t = point.time.as_second();
                if last.is_some_and(|last| t <= last) {
                    continue;
                }
                last = Some(t);
                leg.push(t, point);
            }
            (!leg.t.is_empty()).then_some(leg)
        })
        .collect()
}

/// The live tail of one response. See the module docs.
#[derive(Debug, Clone, PartialEq)]
enum Tail {
    /// No live points newer than ADSB.lol's last point.
    None,
    /// The last leg with the live points appended; it replaces that leg.
    Extend(Leg),
    /// A new last leg made of the live points.
    New(Leg),
}

impl Tail {
    /// Merges `trail` after `legs`. Only points strictly after the last
    /// leg's end are used, so nothing overlaps.
    fn new(legs: &[Leg], trail: &[TrailPoint]) -> Self {
        let Some(last) = legs.last() else {
            return Self::None;
        };
        let end = last.end();
        let mut points = trail.iter().filter(|p| p.time_second() > end).peekable();
        let Some(first) = points.peek() else {
            return Self::None;
        };
        let airborne = last.gnd[last.gnd.len() - 1] == 0;
        let joins = airborne && first.time_second() - end <= MAX_JOIN_GAP_S;
        let mut leg = if joins {
            last.clone()
        } else {
            Leg::with_capacity(trail.len())
        };
        for point in points {
            // The trail is strictly increasing; this guards the contract.
            if leg.t.last().is_some_and(|&t| point.time_second() <= t) {
                continue;
            }
            leg.push_live(point);
        }
        if joins {
            Self::Extend(leg)
        } else {
            Self::New(leg)
        }
    }
}

fn round(value: f64, scale: f64) -> f64 {
    let rounded = (value * scale).round() / scale;
    // Avoid "-0".
    if rounded == 0.0 { 0.0 } else { rounded }
}

fn finite(value: Option<f64>) -> Option<f64> {
    value.filter(|v| v.is_finite())
}

/// The contract's `TraceResponse`.
#[derive(Debug, Serialize)]
struct TraceBody<'a> {
    v: u8,
    icao24: String,
    server_time: f64,
    fetched_at: f64,
    stale_reason: Option<StaleReason>,
    sources: Vec<&'static str>,
    attribution: Vec<&'static str>,
    legs: Vec<LegBody<'a>>,
}

/// The contract's `TraceLeg`.
#[derive(Debug, Serialize)]
struct LegBody<'a> {
    start: i64,
    end: i64,
    ongoing: bool,
    t: &'a [i64],
    lat: &'a [f64],
    lon: &'a [f64],
    alt: &'a [Option<f64>],
    gs: &'a [Option<f64>],
    trk: &'a [Option<f64>],
    gnd: &'a [u8],
}

impl<'a> TraceBody<'a> {
    fn new(icao24: Icao24, served: &'a Served, tail: &'a Tail, now: Timestamp) -> Self {
        let server_time = unix_seconds(now);
        // The contract promises `fetched_at <= server_time`, even if the
        // wall clock stepped back since the fetch.
        let fetched_at = unix_seconds(served.trace.fetched_at.min(now));
        let stored = &served.trace.legs;
        let merged: Vec<&Leg> = match tail {
            Tail::None => stored.iter().collect(),
            Tail::Extend(last) => stored[..stored.len() - 1]
                .iter()
                .chain(std::iter::once(last))
                .collect(),
            Tail::New(leg) => stored.iter().chain(std::iter::once(leg)).collect(),
        };
        let names = if matches!(tail, Tail::None) {
            vec![ADSBLOL]
        } else {
            vec![ADSBLOL, source::OPENSKY]
        };
        let count = merged.len();
        let legs = merged
            .into_iter()
            .enumerate()
            .map(|(i, leg)| {
                // Unix seconds fit an f64 exactly for millions of years.
                #[allow(clippy::cast_precision_loss)]
                let age = server_time - leg.end() as f64;
                LegBody {
                    start: leg.start(),
                    end: leg.end(),
                    ongoing: i + 1 == count && age <= ONGOING_MAX_AGE_S,
                    t: &leg.t,
                    lat: &leg.lat,
                    lon: &leg.lon,
                    alt: &leg.alt,
                    gs: &leg.gs,
                    trk: &leg.trk,
                    gnd: &leg.gnd,
                }
            })
            .collect();
        Self {
            v: 1,
            icao24: icao24.to_string(),
            server_time,
            fetched_at,
            stale_reason: served.stale_reason,
            sources: names.clone(),
            attribution: names,
            legs,
        }
    }
}

// ---- Cache -------------------------------------------------------------------

/// What the cache holds for one aircraft.
#[derive(Debug, Clone)]
enum Stored {
    Found(Fetched),
    NotFound,
}

struct Entry {
    stored: Stored,
    stored_at: Instant,
    last_used: u64,
}

/// A small LRU cache. Expired traces are kept for the stale path; expired
/// "not found" answers are ignored. Callers pass the time, so tests need no
/// clock.
struct TraceCache {
    settings: TraceCacheSettings,
    entries: HashMap<Icao24, Entry>,
    /// Increases on every use; the entry with the lowest `last_used` is the
    /// least recently used.
    uses: u64,
}

impl TraceCache {
    fn new(settings: TraceCacheSettings) -> Self {
        Self {
            settings,
            entries: HashMap::new(),
            uses: 0,
        }
    }

    /// The stored answer for `icao24` if it is younger than its TTL.
    fn fresh(&mut self, icao24: Icao24, now: Instant) -> Option<Outcome> {
        let entry = self.entries.get_mut(&icao24)?;
        let ttl = match entry.stored {
            Stored::Found(_) => self.settings.ttl,
            Stored::NotFound => self.settings.not_found_ttl,
        };
        if now.saturating_duration_since(entry.stored_at) >= ttl {
            return None;
        }
        self.uses += 1;
        entry.last_used = self.uses;
        Some(match &entry.stored {
            Stored::Found(trace) => Outcome::Found(trace.clone()),
            Stored::NotFound => Outcome::NotFound,
        })
    }

    /// The stored trace for `icao24`, however old.
    fn newest(&mut self, icao24: Icao24) -> Option<Fetched> {
        let entry = self.entries.get_mut(&icao24)?;
        let Stored::Found(trace) = &entry.stored else {
            return None;
        };
        self.uses += 1;
        entry.last_used = self.uses;
        Some(trace.clone())
    }

    /// Stores the answer for `icao24`, replacing any older one. When the
    /// cache is full, the least recently used entry makes room. A scan is
    /// fine at this size.
    fn insert(&mut self, icao24: Icao24, stored: Stored, now: Instant) {
        if !self.entries.contains_key(&icao24) && self.entries.len() >= self.settings.capacity.get()
        {
            let oldest = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.last_used)
                .map(|(k, _)| *k);
            if let Some(oldest) = oldest {
                self.entries.remove(&oldest);
            }
        }
        self.uses += 1;
        self.entries.insert(
            icao24,
            Entry {
                stored,
                stored_at: now,
                last_used: self.uses,
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;
    use crate::adsblol::AircraftInfo;
    use crate::domain::{Heading, Latitude, Longitude, Meters, MetersPerSecond, Position};
    use crate::live::Sample;

    fn icao(text: &str) -> Icao24 {
        text.parse().unwrap()
    }

    /// A point at `time_ms` milliseconds after the epoch.
    fn point(time_ms: i64, new_leg: bool) -> TracePoint {
        TracePoint {
            time: Timestamp::from_millisecond(time_ms).unwrap(),
            position: Position {
                latitude: Latitude::from_degrees(50.033_012_4).unwrap(),
                longitude: Longitude::from_degrees(-8.570_126).unwrap(),
            },
            altitude: Some(Altitude::Barometric(Meters(1524.04))),
            geometric_altitude: None,
            ground_speed: Some(MetersPerSecond(128.611)),
            true_track: Heading::from_degrees(38.21),
            vertical_rate: None,
            stale: false,
            new_leg,
            source: None,
            callsign: None,
            squawk: None,
            category: None,
        }
    }

    fn trace(points: Vec<TracePoint>) -> Trace {
        Trace {
            icao24: icao("3c6444"),
            aircraft: AircraftInfo::default(),
            points,
        }
    }

    fn render(legs: Vec<Leg>, stale_reason: Option<StaleReason>, now_s: i64) -> Value {
        let now = Timestamp::from_second(now_s).unwrap();
        let served = Served {
            trace: Fetched {
                legs: legs.into(),
                fetched_at: now - SignedDuration::from_secs(5),
            },
            stale_reason,
        };
        serde_json::to_value(TraceBody::new(icao("3c6444"), &served, &Tail::None, now)).unwrap()
    }

    /// Renders `legs` with `trail` merged, as the handler does.
    fn render_with_trail(legs: Vec<Leg>, trail: &[TrailPoint], now_s: i64) -> Value {
        let now = Timestamp::from_second(now_s).unwrap();
        let merged = Tail::new(&legs, trail);
        let served = Served {
            trace: Fetched {
                legs: legs.into(),
                fetched_at: now - SignedDuration::from_secs(5),
            },
            stale_reason: None,
        };
        serde_json::to_value(TraceBody::new(icao("3c6444"), &served, &merged, now)).unwrap()
    }

    /// A live point at `t` seconds, airborne unless `on_ground`.
    fn live(t: i64, on_ground: bool) -> TrailPoint {
        TrailPoint::from_sample(&Sample {
            time: Timestamp::from_second(t).unwrap(),
            position: Position {
                latitude: Latitude::from_degrees(50.033_012_4).unwrap(),
                longitude: Longitude::from_degrees(-8.570_126).unwrap(),
            },
            barometric_altitude: Some(Meters(1524.04)),
            geometric_altitude: None,
            on_ground,
            ground_speed: Some(MetersPerSecond(128.611)),
            true_track: Heading::from_degrees(38.21),
            vertical_rate: Some(MetersPerSecond(3.0)),
        })
        .unwrap()
    }

    fn times(leg: &Value) -> Vec<i64> {
        leg["t"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect()
    }

    #[test]
    fn the_trail_extends_an_airborne_last_leg_without_overlap() {
        let adsb = legs(&trace(vec![
            point(1_000_000, false),
            point(5_000_000, true),
            point(6_000_000, false),
        ]));
        // 5990 and 6000 are not newer than ADSB.lol's last point.
        let trail = [
            live(5990, false),
            live(6000, false),
            live(6060, false),
            live(9000, false),
        ];
        let body = render_with_trail(adsb, &trail, 9100);
        let legs = body["legs"].as_array().unwrap();
        assert_eq!(legs.len(), 2);
        assert_eq!(times(&legs[0]), [1000]);
        assert_eq!(times(&legs[1]), [5000, 6000, 6060, 9000]);
        assert_eq!(legs[1]["start"], 5000);
        assert_eq!(legs[1]["end"], 9000);
        // Ongoing from the merged last point (ADSB.lol's alone is 3100 s old).
        assert_eq!(legs[1]["ongoing"], true);
        assert_eq!(body["sources"], json!(["ADSB.lol", "OpenSky Network"]));
        assert_eq!(body["attribution"], json!(["ADSB.lol", "OpenSky Network"]));
        // fetched_at stays the ADSB.lol copy's time.
        assert_eq!(body["fetched_at"], 9095.0);
    }

    #[test]
    fn a_live_point_renders_like_an_adsblol_point() {
        let adsb = legs(&trace(vec![point(0, false), point(100_000, false)]));
        let body = render_with_trail(adsb, &[live(200, false), live(300, true)], 300);
        let leg = &body["legs"][0];
        assert_eq!(leg["lat"], json!([50.03301, 50.03301, 50.03301, 50.03301]));
        assert_eq!(leg["lon"], json!([-8.57013, -8.57013, -8.57013, -8.57013]));
        // No altitude on the ground, as for ADSB.lol.
        assert_eq!(leg["alt"], json!([1524.0, 1524.0, 1524.0, null]));
        assert_eq!(leg["gs"], json!([128.6, 128.6, 128.6, 128.6]));
        assert_eq!(leg["trk"], json!([38.2, 38.2, 38.2, 38.2]));
        assert_eq!(leg["gnd"], json!([0, 0, 0, 1]));
    }

    #[test]
    fn the_trail_starts_a_new_leg_after_a_landed_leg_or_a_long_gap() {
        let mut landed = point(5_000_000, false);
        landed.altitude = Some(Altitude::Ground);
        let adsb = legs(&trace(vec![point(1_000_000, false), landed]));
        let body = render_with_trail(adsb, &[live(5100, false), live(5160, false)], 5200);
        let out = body["legs"].as_array().unwrap();
        assert_eq!(out.len(), 2);
        assert_eq!(times(&out[0]), [1000, 5000]);
        assert_eq!(out[0]["ongoing"], false);
        assert_eq!(times(&out[1]), [5100, 5160]);
        assert_eq!(out[1]["ongoing"], true);

        let airborne = || legs(&trace(vec![point(1_000_000, false)]));
        let gap = 1000 + MAX_JOIN_GAP_S;
        let body = render_with_trail(airborne(), &[live(gap, false)], gap);
        assert_eq!(body["legs"].as_array().unwrap().len(), 1);
        let body = render_with_trail(airborne(), &[live(gap + 1, false)], gap + 1);
        let out = body["legs"].as_array().unwrap();
        assert_eq!(out.len(), 2);
        assert_eq!(times(&out[1]), [gap + 1]);
    }

    #[test]
    fn without_newer_trail_points_the_answer_is_adsblol_alone() {
        let adsb = || {
            legs(&trace(vec![
                point(1_000_000, false),
                point(2_000_000, false),
            ]))
        };
        let only_old = render_with_trail(adsb(), &[live(1500, false), live(2000, false)], 2100);
        let none = render_with_trail(adsb(), &[], 2100);
        let plain = render(adsb(), None, 2100);
        for body in [&only_old, &none] {
            assert_eq!(body, &plain);
            assert_eq!(body["sources"], json!(["ADSB.lol"]));
            assert_eq!(body["attribution"], json!(["ADSB.lol"]));
        }
        assert_eq!(Tail::new(&[], &[live(5, false)]), Tail::None);
    }

    #[test]
    fn a_point_renders_with_the_live_rounding() {
        let mut ground = point(100_000, false);
        ground.altitude = Some(Altitude::Ground);
        ground.true_track = Heading::from_degrees(359.97);
        let mut geometric = point(200_000, false);
        geometric.geometric_altitude = Some(Meters(11_308.08));
        geometric.ground_speed = None;
        geometric.true_track = None;
        let body = render(
            legs(&trace(vec![point(0, false), ground, geometric])),
            None,
            0,
        );
        let leg = &body["legs"][0];
        assert_eq!(leg["t"], json!([0, 100, 200]));
        assert_eq!(leg["lat"], json!([50.03301, 50.03301, 50.03301]));
        assert_eq!(leg["lon"], json!([-8.57013, -8.57013, -8.57013]));
        // Geometric altitude wins; on the ground there is none.
        assert_eq!(leg["alt"], json!([1524.0, null, 11308.1]));
        assert_eq!(leg["gs"], json!([128.6, 128.6, null]));
        // A track that rounds to 360 is 0.
        assert_eq!(leg["trk"], json!([38.2, 0.0, null]));
        assert_eq!(leg["gnd"], json!([0, 1, 0]));
    }

    #[test]
    fn legs_split_where_adsblol_marks_them_and_drop_same_second_points() {
        let points = vec![
            point(1_000_200, false),
            point(1_000_900, false), // same second: dropped
            point(1_300_000, false),
            point(1_300_500, true), // same second as the previous leg's end: dropped
            point(5_000_000, false),
            point(9_000_000, true),
        ];
        let legs = legs(&trace(points));
        let times: Vec<&[i64]> = legs.iter().map(|l| l.t.as_slice()).collect();
        assert_eq!(times, [&[1000, 1300][..], &[5000], &[9000]]);
    }

    #[test]
    fn a_leg_left_empty_is_dropped() {
        let points = vec![
            point(10_000, false),
            point(10_400, true),
            point(20_000, true),
        ];
        let legs = legs(&trace(points));
        assert_eq!(legs.len(), 2);
        assert_eq!(legs[1].t, [20]);
        assert_eq!(super::legs(&trace(Vec::new())), []);
    }

    #[test]
    fn only_a_recent_last_leg_is_ongoing() {
        let legs = || {
            legs(&trace(vec![
                point(1_000_000, false),
                point(5_000_000, true),
            ]))
        };
        let body = render(legs(), None, 5900);
        assert_eq!(body["legs"][0]["ongoing"], false);
        assert_eq!(body["legs"][1]["ongoing"], true);
        assert_eq!(body["legs"][1]["start"], 5000);
        assert_eq!(body["legs"][1]["end"], 5000);
        let body = render(legs(), Some(StaleReason::BudgetExhausted), 5901);
        assert_eq!(body["legs"][1]["ongoing"], false);
        assert_eq!(body["stale_reason"], "budget_exhausted");
        assert_eq!(body["sources"], json!(["ADSB.lol"]));
        assert_eq!(body["attribution"], json!(["ADSB.lol"]));
        assert_eq!(body["v"], 1);
        assert_eq!(body["server_time"], 5901.0);
        assert_eq!(body["fetched_at"], 5896.0);
    }

    #[test]
    fn stale_reason_renders_as_the_contract_enum_or_null() {
        let one = || legs(&trace(vec![point(0, false)]));
        assert_eq!(render(one(), None, 10)["stale_reason"], Value::Null);
        assert_eq!(
            render(one(), Some(StaleReason::UpstreamUnavailable), 10)["stale_reason"],
            "upstream_unavailable"
        );
        assert_eq!(
            stale_reason(&Outcome::BudgetExhausted {
                resets_at: Timestamp::UNIX_EPOCH
            }),
            StaleReason::BudgetExhausted
        );
        assert_eq!(
            stale_reason(&Outcome::Unavailable { retry_after: None }),
            StaleReason::UpstreamUnavailable
        );
    }

    #[test]
    fn fetched_at_is_never_after_server_time() {
        let now = Timestamp::from_second(1000).unwrap();
        let served = Served {
            trace: Fetched {
                legs: legs(&trace(vec![point(0, false)])).into(),
                // The wall clock stepped back after the fetch.
                fetched_at: now + SignedDuration::from_secs(3),
            },
            stale_reason: None,
        };
        let body = serde_json::to_value(TraceBody::new(icao("3c6444"), &served, &Tail::None, now))
            .unwrap();
        assert_eq!(body["fetched_at"], 1000.0);
        assert_eq!(body["server_time"], 1000.0);
    }

    fn settings(ttl_s: u64, not_found_s: u64, capacity: usize) -> TraceCacheSettings {
        TraceCacheSettings {
            ttl: Duration::from_secs(ttl_s),
            not_found_ttl: Duration::from_secs(not_found_s),
            capacity: NonZeroUsize::new(capacity).unwrap(),
        }
    }

    fn found() -> Stored {
        Stored::Found(Fetched {
            legs: legs(&trace(vec![point(0, false)])).into(),
            fetched_at: Timestamp::from_second(42).unwrap(),
        })
    }

    #[test]
    fn a_trace_is_fresh_until_its_ttl_and_then_kept_for_the_stale_path() {
        let mut cache = TraceCache::new(settings(300, 60, 4));
        let start = Instant::now();
        let a = icao("aaaaaa");
        assert!(cache.fresh(a, start).is_none());
        cache.insert(a, found(), start);
        let at = |s| start + Duration::from_secs(s);
        assert!(matches!(cache.fresh(a, at(299)), Some(Outcome::Found(_))));
        assert!(cache.fresh(a, at(300)).is_none());
        // The old copy keeps the time it was fetched.
        let newest = cache.newest(a).unwrap();
        assert_eq!(newest.fetched_at, Timestamp::from_second(42).unwrap());
    }

    #[test]
    fn not_found_has_its_own_ttl_and_is_never_stale() {
        let mut cache = TraceCache::new(settings(300, 60, 4));
        let start = Instant::now();
        let a = icao("aaaaaa");
        cache.insert(a, Stored::NotFound, start);
        assert!(matches!(cache.fresh(a, start), Some(Outcome::NotFound)));
        assert!(cache.fresh(a, start + Duration::from_secs(60)).is_none());
        assert!(cache.newest(a).is_none());
    }

    #[test]
    fn a_full_cache_drops_the_least_recently_used() {
        let mut cache = TraceCache::new(settings(300, 60, 2));
        let now = Instant::now();
        let (a, b, c) = (icao("aaaaaa"), icao("bbbbbb"), icao("cccccc"));
        cache.insert(a, found(), now);
        cache.insert(b, found(), now);
        // Using A makes B the least recently used.
        assert!(cache.newest(a).is_some());
        cache.insert(c, found(), now);
        assert!(cache.newest(a).is_some());
        assert!(cache.newest(b).is_none());
        assert!(cache.newest(c).is_some());
        // Replacing an entry does not evict another.
        cache.insert(a, Stored::NotFound, now);
        assert_eq!(cache.entries.len(), 2);
        assert!(cache.newest(c).is_some());
    }

    #[test]
    fn the_defaults_match_the_contract_cache_time() {
        let defaults = TraceCacheSettings::default();
        assert_eq!(defaults.ttl, Duration::from_secs(300));
        assert_eq!(defaults.not_found_ttl, Duration::from_secs(60));
        assert_eq!(defaults.capacity.get(), 64);
        assert_eq!(CACHE_CONTROL, "max-age=300");
    }
}
