//! `GET /api/v1/live`: live positions as a columnar full snapshot or delta.
//!
//! # Flow of one request
//!
//! 1. The query is checked strictly: only `bbox`, `since` and `sel`, each at
//!    most once. Anything else, including a time parameter, is `400`.
//! 2. The request's viewer is registered with the [`LiveFeed`], so the
//!    governor keeps polling while someone watches. When the overview data
//!    is older than one poll interval, as after idle time, the registration
//!    has just started an overview poll: the request waits for it, at most
//!    4 s, so that a returning viewer gets current data instead of the
//!    snapshot from before the idle time.
//! 3. The current epoch's [`EpochTable`] is built once and shared by every
//!    request of that epoch. It holds one pre-rendered row per aircraft and
//!    its label metadata.
//! 4. The response is a full snapshot when `since` is missing or outside the
//!    store's change history, or when a `bbox` delta could not name every
//!    aircraft that left the box (see below), else a delta.
//!
//! # Followed aircraft
//!
//! `GET /api/v1/followed` answers from the same table: the rows of the few
//! aircraft a client names, in the shape of a full snapshot. It holds the
//! client's follow lease instead of a viewer: see
//! [`LiveService::follow`].
//!
//! # Encoding once
//!
//! Rows are rendered to JSON text once per epoch. A response only copies the
//! rows it needs into columns. The whole-world bodies (no `bbox`) are also
//! cached as text, per epoch, `since` and stale bucket, so all world viewers
//! share one encoding. Only the small head (`server_time`, `status`,
//! `next_poll_s`) is written per response. A `bbox` response is assembled per
//! request from the pre-rendered rows.
//!
//! # Viewer id
//!
//! The governor counts viewers. A viewer is the `X-Viewer-Id` header when it
//! is 1 to 64 characters of `A-Z a-z 0-9 - _`. Otherwise it is a keyed hash
//! of the client IP address and `User-Agent`; the key is random per process,
//! and neither value is stored. Behind a reverse proxy every client has the
//! proxy's address, so clients there should send `X-Viewer-Id`.
//!
//! # Deltas with a `bbox`
//!
//! The store keeps only the last few positions of each aircraft, not where
//! each client last saw it. A delta with a `bbox` therefore puts an updated
//! aircraft that is now outside the box in `rm` when any of its kept
//! positions is inside the box.
//!
//! That only works while the position the client last saw is still kept.
//! - When `since` is as many epochs back as the store keeps positions per
//!   aircraft, or more, an aircraft may have dropped that position. The
//!   response is then a full snapshot of the box: naming every updated
//!   aircraft outside the box in `rm` would be far larger.
//! - Otherwise, an updated aircraft outside the box whose kept positions
//!   are all newer than `since` has a new or restarted track. It goes in
//!   `rm` too, so `rm` can name an aircraft the client never had.
//!
//! A delta with a `bbox` sends `meta` for every row in `upd`. A client that
//! changes its `bbox` should ask for a full snapshot (no `since`).

use std::collections::hash_map::RandomState;
use std::collections::{BTreeSet, HashMap};
use std::fmt::Write as _;
use std::hash::{BuildHasher, Hash, Hasher};
use std::net::SocketAddr;
use std::num::NonZeroU32;
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::extract::{ConnectInfo, RawQuery, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{Extension, body::Body};
use jiff::{SignedDuration, Timestamp};

use super::aircraft::{AircraftSources, LiveFlight, LiveLookup, source};
use super::meta::live_meta;
use super::status::{
    BudgetStatus, LastFetch, LiveHealth, PollIntervals, ServerStatus, StatusSource, unix_seconds,
};
use super::{ApiError, AppState};
use crate::domain::{BoundingBox, Callsign, Icao24, Position, PositionSource};
use crate::live::governor::{Status, Tier};
use crate::live::{AircraftStore, LiveService, LiveStatus, StatesSource, TrackedAircraft};

/// The header a client can send to name itself as a viewer.
pub const VIEWER_ID_HEADER: &str = "x-viewer-id";

/// Seconds a client waits after a `503` before the first snapshot exists
/// and no poll has failed yet: the cold-start poll is usually under way.
const COLD_START_RETRY_S: u32 = 2;

/// The longest a request waits for the overview poll that its viewer
/// started, when the data is older than one overview interval: after idle
/// time, or before the first snapshot. A global OpenSky poll usually takes 1
/// to 3 s. After this the request gets the data there is.
const CURRENT_WAIT: Duration = Duration::from_secs(4);

/// Cached whole-world bodies are reused for this many seconds of the same
/// epoch. The per-row `stale` flag depends on the time, so a cache older
/// than this is rendered again.
const STALE_BUCKET_S: i64 = 5;

/// Most cached whole-world deltas kept for one epoch and stale bucket.
const MAX_CACHED_DELTAS: usize = 32;

/// The `meta` value sent when an aircraft's metadata changed to unknown.
const NULL_META: &str = r#"{"type":null,"from":null,"to":null}"#;

/// What a `/live` response with a body was, attached to the response as an
/// extension so a request span can record it. A `304` has none.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LiveResponse {
    /// `true` for a full snapshot, `false` for a delta.
    pub full: bool,
    /// The body's size before compression.
    pub body_bytes: usize,
}

/// What `/live` needs from the live service. [`LiveService`] implements it;
/// tests use a store they fill themselves.
pub trait LiveFeed: Send + Sync + 'static {
    /// Records that viewer `id` looks at `view`, with its selected aircraft
    /// at `selected`.
    fn register(&self, id: String, view: BoundingBox, selected: Option<Position>);

    /// The current live status: health, intervals and the server time.
    fn live_status(&self) -> LiveStatus;

    /// Runs `read` with shared access to the aircraft store.
    fn with_store(&self, read: &mut dyn FnMut(&AircraftStore));

    /// Waits, at most `limit`, for the data to become current, when a poll
    /// that makes it current is under way. Called after
    /// [`register`](Self::register). The default returns at once.
    fn wait_for_current(&self, limit: Duration) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        let _ = limit;
        Box::pin(std::future::ready(()))
    }

    /// Records that session `id` follows `aircraft`; an empty set ends that.
    fn follow(&self, id: String, aircraft: BTreeSet<Icao24>);

    /// The time between two requests of a follower.
    fn follow_interval(&self) -> SignedDuration;

    /// Like [`wait_for_current`](Self::wait_for_current), after
    /// [`follow`](Self::follow). The default returns at once.
    fn wait_for_followed(&self, limit: Duration) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        let _ = limit;
        Box::pin(std::future::ready(()))
    }
}

impl<S: StatesSource> LiveFeed for LiveService<S> {
    fn register(&self, id: String, view: BoundingBox, selected: Option<Position>) {
        self.register_viewer(id, view, selected);
    }

    fn live_status(&self) -> LiveStatus {
        self.status()
    }

    fn with_store(&self, read: &mut dyn FnMut(&AircraftStore)) {
        self.read_store(|store| read(store));
    }

    fn wait_for_current(&self, limit: Duration) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async move {
            LiveService::wait_for_current(self, limit).await;
        })
    }

    fn follow(&self, id: String, aircraft: BTreeSet<Icao24>) {
        LiveService::follow(self, id, aircraft);
    }

    fn follow_interval(&self) -> SignedDuration {
        LiveService::follow_interval(self)
    }

    fn wait_for_followed(&self, limit: Duration) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async move {
            LiveService::wait_for_followed(self, limit).await;
        })
    }
}

impl<S: StatesSource> StatusSource for LiveService<S> {
    fn status(&self) -> ServerStatus {
        server_status(&LiveService::status(self))
    }
}

impl<S: StatesSource> LiveLookup for LiveService<S> {
    fn current(&self, icao24: Icao24) -> Option<LiveFlight> {
        self.read_store(|store| store.get(icao24).map(live_flight))
    }
}

/// The `/status` view of a [`LiveStatus`]. While the governor turns the
/// focus lane off, `focus_s` reports the overview interval: a selected
/// aircraft then refreshes only with the overview.
#[must_use]
pub fn server_status(live: &LiveStatus) -> ServerStatus {
    let overview_s = whole_seconds_up(live.intervals.overview);
    let focus_s = live.intervals.focus.map_or(overview_s, whole_seconds_up);
    ServerStatus {
        health: health(live.status),
        tier: live.tier.to_string(),
        budgets: live
            .budgets
            .iter()
            .map(|budget| BudgetStatus {
                provider: "opensky".to_owned(),
                bucket: budget.bucket.to_string(),
                remaining: budget.remaining,
                ledger_spent: budget.ledger_spent,
                ledger_limit: budget.ledger_limit,
            })
            .collect(),
        last_fetch: LastFetch {
            at: live.last_fetch.at,
            ok: live.last_fetch.ok,
            success_at: live.last_fetch.success_at,
        },
        intervals: PollIntervals {
            overview_s,
            focus_s,
        },
    }
}

/// The current callsign and position of a tracked aircraft.
fn live_flight(tracked: &TrackedAircraft) -> LiveFlight {
    LiveFlight {
        callsign: tracked.latest_report().callsign.clone(),
        position: Some(tracked.newest().position),
    }
}

const fn health(status: Status) -> LiveHealth {
    match status {
        Status::Ok => LiveHealth::Ok,
        Status::Degraded => LiveHealth::Degraded,
        Status::Stale => LiveHealth::Stale,
    }
}

const fn status_name(status: Status) -> &'static str {
    match status {
        Status::Ok => "ok",
        Status::Degraded => "degraded",
        Status::Stale => "stale",
    }
}

/// `duration` in whole seconds, rounded up, at least 1.
pub(super) fn whole_seconds_up(duration: jiff::SignedDuration) -> NonZeroU32 {
    let secs = duration.as_secs() + i64::from(duration.subsec_nanos() > 0);
    NonZeroU32::new(u32::try_from(secs.max(1)).unwrap_or(u32::MAX)).unwrap_or(NonZeroU32::MIN)
}

// ---- Query -----------------------------------------------------------------

/// The checked `/live` query.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub(super) struct LiveQuery {
    pub(super) bbox: Option<BoundingBox>,
    pub(super) since: Option<u64>,
    pub(super) sel: Option<Icao24>,
}

/// Names of query parameters that ask for a time and get a specific message.
const TIME_PARAMETERS: [&str; 7] = ["time", "at", "from", "to", "t", "ts", "timestamp"];

/// Parses the raw query string. Every parameter the contract does not list
/// is `400`, and so is a listed one given twice or with a bad value.
pub(super) fn parse_query(raw: Option<&str>) -> Result<LiveQuery, ApiError> {
    let mut query = LiveQuery::default();
    let mut seen = [false; 3];
    for (name, value) in url::form_urlencoded::parse(raw.unwrap_or("").as_bytes()) {
        let slot = match name.as_ref() {
            "bbox" => 0,
            "since" => 1,
            "sel" => 2,
            other if TIME_PARAMETERS.contains(&other) => {
                return Err(bad(format!(
                    "unknown query parameter: {other} (the live endpoint has no time parameter)"
                )));
            }
            other => return Err(bad(format!("unknown query parameter: {other}"))),
        };
        if std::mem::replace(&mut seen[slot], true) {
            return Err(bad(format!(
                "query parameter {name} is given more than once"
            )));
        }
        match slot {
            0 => query.bbox = Some(parse_bbox(&value)?),
            1 => query.since = Some(parse_since(&value)?),
            _ => query.sel = Some(parse_icao24("sel", &value)?),
        }
    }
    Ok(query)
}

fn bad(message: String) -> ApiError {
    ApiError::BadRequest(message)
}

/// `w,s,e,n` as the contract's pattern allows: plain decimals only.
fn parse_bbox(value: &str) -> Result<BoundingBox, ApiError> {
    let parts: Vec<&str> = value.split(',').collect();
    let numbers: Option<Vec<f64>> = (parts.len() == 4)
        .then(|| {
            parts
                .iter()
                .map(|part| is_plain_decimal(part).then(|| part.parse().ok()).flatten())
                .collect()
        })
        .flatten();
    let Some(numbers) = numbers else {
        return Err(bad(format!(
            "bbox must be four decimal numbers w,s,e,n, got {value:?}"
        )));
    };
    let [west, south, east, north] = [numbers[0], numbers[1], numbers[2], numbers[3]];
    if west > east {
        return Err(bad(format!(
            "bbox {value:?} crosses the antimeridian (w > e), which v1 does not support"
        )));
    }
    BoundingBox::new(south, west, north, east).map_err(|e| bad(format!("bbox {value:?}: {e}")))
}

/// `-?\d+(\.\d+)?`
fn is_plain_decimal(text: &str) -> bool {
    let digits = text.strip_prefix('-').unwrap_or(text);
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, "1"));
    let all_digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    all_digits(whole) && all_digits(fraction)
}

fn parse_since(value: &str) -> Result<u64, ApiError> {
    let digits = !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit());
    digits.then(|| value.parse().ok()).flatten().ok_or_else(|| {
        bad(format!(
            "since must be an integer 0 or greater, got {value:?}"
        ))
    })
}

/// Most aircraft in one `/followed` request, as the contract says.
const MAX_FOLLOWED: usize = 5;

/// Parses the `/followed` query: `ids` once, and nothing else. Its value is
/// empty, or up to [`MAX_FOLLOWED`] different addresses.
fn parse_followed(raw: Option<&str>) -> Result<BTreeSet<Icao24>, ApiError> {
    let mut ids = None;
    for (name, value) in url::form_urlencoded::parse(raw.unwrap_or("").as_bytes()) {
        if name != "ids" {
            return Err(bad(format!("unknown query parameter: {name}")));
        }
        let list = if value.is_empty() {
            BTreeSet::new()
        } else {
            value
                .split(',')
                .map(|id| parse_icao24("ids", id))
                .collect::<Result<_, _>>()?
        };
        if ids.replace(list).is_some() {
            return Err(bad("query parameter ids is given more than once".into()));
        }
    }
    let ids = ids.ok_or_else(|| bad("query parameter ids is missing".into()))?;
    if ids.len() > MAX_FOLLOWED {
        return Err(bad(format!(
            "ids names {} aircraft, the limit is {MAX_FOLLOWED}",
            ids.len()
        )));
    }
    Ok(ids)
}

fn parse_icao24(name: &str, value: &str) -> Result<Icao24, ApiError> {
    let lowercase_hex = value.len() == 6
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    lowercase_hex
        .then(|| value.parse().ok())
        .flatten()
        .ok_or_else(|| {
            bad(format!(
                "{name} must be 6 lowercase hexadecimal digits, got {value:?}"
            ))
        })
}

// ---- Rows ------------------------------------------------------------------

/// Columns in contract order. `stale` is last and is not pre-rendered: it
/// depends on the response time.
const COLUMNS: [&str; 13] = [
    "id", "cs", "t", "lat", "lon", "alt", "gs", "trk", "vr", "gnd", "src", "sq", "stale",
];
const RENDERED: usize = COLUMNS.len() - 1;

/// One aircraft, rendered once per epoch.
#[derive(Debug)]
struct Row {
    icao24: Icao24,
    /// The rendered values of the first [`RENDERED`] columns, back to back.
    text: String,
    /// End offset of each value in `text`.
    ends: [u32; RENDERED],
    /// Position time, whole seconds.
    t: i64,
    /// The store's own stale flag.
    store_stale: bool,
    /// Every kept position, oldest first; the last is the current one.
    positions: Vec<Position>,
    /// The epoch at which the oldest of `positions` was accepted.
    oldest_epoch: u64,
    /// The `meta` object as JSON, `None` when every field is unknown.
    meta: Option<Arc<str>>,
    /// The epoch at which `meta` last changed.
    meta_changed: u64,
}

impl Row {
    fn field(&self, column: usize) -> &str {
        let start = if column == 0 {
            0
        } else {
            self.ends[column - 1] as usize
        };
        &self.text[start..self.ends[column] as usize]
    }

    fn position(&self) -> Position {
        *self.positions.last().expect("a row always has a position")
    }

    fn stale(&self, now_s: i64, max_age_s: i64) -> bool {
        self.store_stale || now_s - self.t > max_age_s
    }
}

fn render_row(icao24: Icao24, tracked: &TrackedAircraft, meta: &MetaEntry) -> Row {
    let sample = tracked.newest();
    let report = tracked.latest_report();
    let mut text = String::with_capacity(104);
    let mut ends = [0; RENDERED];
    let mut push = |column: usize, text_so_far: &mut String| {
        ends[column] = u32::try_from(text_so_far.len()).unwrap_or(u32::MAX);
    };
    let _ = write!(text, "\"{icao24}\"");
    push(0, &mut text);
    match report.callsign.as_ref().map(Callsign::as_str) {
        Some(cs) if (1..=8).contains(&cs.chars().count()) => {
            text.push_str(&serde_json::to_string(cs).unwrap_or_else(|_| "null".into()));
        }
        _ => text.push_str("null"),
    }
    push(1, &mut text);
    let _ = write!(text, "{}", sample.time.as_second());
    push(2, &mut text);
    write_number(
        &mut text,
        Some(round(sample.position.latitude.degrees(), 1e5)),
    );
    push(3, &mut text);
    write_number(
        &mut text,
        Some(round(sample.position.longitude.degrees(), 1e5)),
    );
    push(4, &mut text);
    let altitude = sample.geometric_altitude.or(sample.barometric_altitude);
    write_number(&mut text, altitude.map(|m| round(m.0, 10.0)));
    push(5, &mut text);
    let speed = sample
        .ground_speed
        .map(|s| round(s.0, 10.0))
        .filter(|s| *s >= 0.0);
    write_number(&mut text, speed);
    push(6, &mut text);
    let track = sample.true_track.map(|h| {
        let rounded = round(h.degrees(), 10.0);
        if rounded >= 360.0 { 0.0 } else { rounded }
    });
    write_number(&mut text, track.filter(|t| *t >= 0.0));
    push(7, &mut text);
    write_number(&mut text, sample.vertical_rate.map(|v| round(v.0, 10.0)));
    push(8, &mut text);
    text.push(if sample.on_ground { '1' } else { '0' });
    push(9, &mut text);
    text.push(match report.position_source {
        Some(PositionSource::Asterix) => '1',
        Some(PositionSource::Mlat) => '2',
        Some(PositionSource::Flarm) => '3',
        // ADS-B, and the unknown case: the contract has no null source.
        _ => '0',
    });
    push(10, &mut text);
    match report.squawk {
        Some(squawk) => {
            let _ = write!(text, "\"{squawk}\"");
        }
        None => text.push_str("null"),
    }
    push(11, &mut text);
    Row {
        icao24,
        text,
        ends,
        t: sample.time.as_second(),
        store_stale: tracked.is_stale(),
        positions: tracked.samples().map(|s| s.position).collect(),
        oldest_epoch: tracked.oldest_sample_epoch(),
        meta: meta.json.clone(),
        meta_changed: meta.changed,
    }
}

fn round(value: f64, scale: f64) -> f64 {
    let rounded = (value * scale).round() / scale;
    // Avoid "-0".
    if rounded == 0.0 { 0.0 } else { rounded }
}

/// A finite number, or `null`.
fn write_number(out: &mut String, value: Option<f64>) {
    match value.filter(|v| v.is_finite()) {
        Some(v) => {
            let _ = write!(out, "{v}");
        }
        None => out.push_str("null"),
    }
}

// ---- Epoch table and metadata ----------------------------------------------

/// Label metadata of one aircraft and when it last changed.
#[derive(Debug, Clone, Default)]
struct MetaEntry {
    json: Option<Arc<str>>,
    changed: u64,
}

/// Every aircraft of one epoch, rendered, in address order.
#[derive(Debug)]
struct EpochTable {
    epoch: u64,
    max_age_s: i64,
    rows: Vec<Row>,
}

impl EpochTable {
    fn get(&self, icao24: Icao24) -> Option<&Row> {
        self.rows
            .binary_search_by_key(&icao24, |row| row.icao24)
            .ok()
            .map(|i| &self.rows[i])
    }
}

/// What the cache keeps between requests.
#[derive(Default)]
struct Cache {
    table: Option<Arc<EpochTable>>,
    meta: HashMap<Icao24, MetaEntry>,
    /// Whole-world bodies of `table`'s epoch, keyed by stale bucket, `since`
    /// (`None` for full) and the selected aircraft when it changes the body.
    bodies: HashMap<BodyKey, Arc<str>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct BodyKey {
    bucket: i64,
    since: Option<u64>,
    extra_sel: Option<Icao24>,
}

/// The data a response is built from, read under one store lock.
struct Read {
    table: Arc<EpochTable>,
    /// `None` for a full snapshot.
    delta: Option<Delta>,
}

struct Delta {
    since: u64,
    upserted: Vec<Icao24>,
    removed: Vec<Icao24>,
}

/// The `/live` endpoint: its feed, the static data for `meta`, and the
/// per-epoch cache.
pub(super) struct LiveEndpoint {
    feed: Arc<dyn LiveFeed>,
    cache: Mutex<Cache>,
    viewer_key: RandomState,
}

impl LiveEndpoint {
    pub(super) fn new(feed: Arc<dyn LiveFeed>) -> Self {
        Self {
            feed,
            cache: Mutex::default(),
            viewer_key: RandomState::new(),
        }
    }

    /// Brings the table up to the store's epoch and reads what the request
    /// needs. `None` while the store has no snapshot yet.
    fn read(&self, sources: &AircraftSources, query: &LiveQuery) -> Option<Read> {
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        let mut result = None;
        self.feed.with_store(&mut |store| {
            if store.epoch() == 0 {
                return;
            }
            if cache.table.as_ref().map(|t| t.epoch) != Some(store.epoch()) {
                rebuild(&mut cache, store, sources);
            }
            let table = Arc::clone(cache.table.as_ref().expect("rebuilt above"));
            // With a `bbox`, a delta is only exact while every aircraft
            // still holds the position the client last saw.
            let kept =
                u64::try_from(store.config().samples_per_aircraft.max(1)).unwrap_or(u64::MAX);
            let exact =
                |since: &u64| query.bbox.is_none() || store.epoch().saturating_sub(*since) < kept;
            let delta = query
                .since
                .filter(exact)
                .and_then(|since| store.changes_since(since))
                .map(|changes| Delta {
                    since: changes.since,
                    upserted: changes.upserted.into_keys().collect(),
                    removed: changes.removed.into_iter().collect(),
                });
            result = Some(Read { table, delta });
        });
        result
    }

    fn cached_body(&self, key: BodyKey, epoch: u64) -> Option<Arc<str>> {
        let cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        cache
            .table
            .as_ref()
            .filter(|t| t.epoch == epoch)
            .and_then(|_| cache.bodies.get(&key).cloned())
    }

    fn store_body(&self, key: BodyKey, epoch: u64, body: Arc<str>) {
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if cache.table.as_ref().map(|t| t.epoch) != Some(epoch) {
            return;
        }
        cache.bodies.retain(|k, _| k.bucket == key.bucket);
        if cache.bodies.len() < MAX_CACHED_DELTAS {
            cache.bodies.insert(key, body);
        }
    }

    fn viewer_id(&self, headers: &HeaderMap, client: Option<SocketAddr>) -> String {
        if let Some(id) = headers
            .get(VIEWER_ID_HEADER)
            .and_then(|v| v.to_str().ok())
            .filter(|id| is_viewer_id(id))
        {
            return format!("v:{id}");
        }
        let mut hasher = self.viewer_key.build_hasher();
        client.map(|addr| addr.ip()).hash(&mut hasher);
        headers
            .get(header::USER_AGENT)
            .map(HeaderValue::as_bytes)
            .hash(&mut hasher);
        format!("h:{:016x}", hasher.finish())
    }
}

fn is_viewer_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Renders every aircraft of the store's epoch and updates the metadata
/// change epochs.
fn rebuild(cache: &mut Cache, store: &AircraftStore, sources: &AircraftSources) {
    let epoch = store.epoch();
    let previous = cache.table.as_ref().map_or(0, |t| t.epoch);
    // Which aircraft can have new metadata: those changed since the last
    // table, or all of them if that is too far back.
    let changes = (previous > 0)
        .then(|| store.changes_since(previous))
        .flatten();
    if let Some(changes) = &changes {
        for icao24 in &changes.removed {
            cache.meta.remove(icao24);
        }
    } else {
        cache.meta.retain(|icao24, _| store.get(*icao24).is_some());
    }
    let to_check = changes.as_ref().map(|c| &c.upserted);
    let mut rows = Vec::with_capacity(store.len());
    for (icao24, tracked) in store.iter() {
        let entry = cache.meta.entry(icao24).or_default();
        if to_check.is_none_or(|set| set.contains_key(&icao24)) {
            let flight = live_flight(tracked);
            let meta = live_meta(
                &sources.data,
                icao24,
                flight.callsign.as_ref().map(Callsign::as_str),
                flight.position,
                &sources.plausibility,
            );
            let json = (!meta.is_empty())
                .then(|| serde_json::to_string(&meta).ok())
                .flatten();
            if entry.json.as_deref() != json.as_deref() {
                entry.json = json.map(Arc::from);
                entry.changed = epoch;
            }
        }
        rows.push(render_row(icao24, tracked, entry));
    }
    cache.table = Some(Arc::new(EpochTable {
        epoch,
        max_age_s: store.config().max_position_age.as_secs(),
        rows,
    }));
    cache.bodies.clear();
}

// ---- Response --------------------------------------------------------------

/// Rows, removals and metadata of one response.
struct Selection<'a> {
    upd: Vec<&'a Row>,
    rm: Vec<Icao24>,
    /// `(row, meta JSON)` pairs.
    meta: Vec<(&'a Row, &'a str)>,
}

fn contains(bbox: Option<&BoundingBox>, position: Position) -> bool {
    bbox.is_none_or(|b| {
        let (lat, lon) = (position.latitude, position.longitude);
        b.south() <= lat && lat <= b.north() && b.west() <= lon && lon <= b.east()
    })
}

fn select<'a>(table: &'a EpochTable, read: &Read, query: &LiveQuery) -> Selection<'a> {
    let bbox = query.bbox.as_ref();
    let selected = query.sel.and_then(|sel| table.get(sel));
    let mut selection = Selection {
        upd: Vec::new(),
        rm: Vec::new(),
        meta: Vec::new(),
    };
    match &read.delta {
        None => {
            selection.upd = table
                .rows
                .iter()
                .filter(|row| {
                    contains(bbox, row.position())
                        || selected.is_some_and(|s| s.icao24 == row.icao24)
                })
                .collect();
            selection.meta = selection
                .upd
                .iter()
                .filter_map(|row| row.meta.as_deref().map(|m| (*row, m)))
                .collect();
        }
        Some(delta) => {
            selection.rm.clone_from(&delta.removed);
            for row in delta.upserted.iter().filter_map(|id| table.get(*id)) {
                if contains(bbox, row.position())
                    || selected.is_some_and(|s| s.icao24 == row.icao24)
                {
                    selection.upd.push(row);
                } else if row.oldest_epoch > delta.since
                    || row.positions.iter().any(|p| contains(bbox, *p))
                {
                    selection.rm.push(row.icao24);
                }
            }
            // The selected aircraft is always in the response.
            if let Some(row) = selected
                && !selection.upd.iter().any(|r| r.icao24 == row.icao24)
            {
                selection.upd.push(row);
                selection.upd.sort_by_key(|r| r.icao24);
            }
            selection.rm.sort_unstable();
            let world = bbox.is_none();
            for row in &selection.upd {
                let changed = row.meta_changed > delta.since;
                let forced = !world || selected.is_some_and(|s| s.icao24 == row.icao24);
                match row.meta.as_deref() {
                    Some(meta) if changed || forced => selection.meta.push((*row, meta)),
                    None if changed => selection.meta.push((*row, NULL_META)),
                    _ => {}
                }
            }
        }
    }
    selection
}

/// `"upd":{...},"meta":{...},"rm":[...]}`: everything after the head.
fn write_tail(out: &mut String, selection: &Selection<'_>, now_s: i64, max_age_s: i64) {
    out.push_str("\"upd\":{");
    for (column, name) in COLUMNS.iter().enumerate() {
        if column > 0 {
            out.push(',');
        }
        let _ = write!(out, "\"{name}\":[");
        for (i, row) in selection.upd.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            if column < RENDERED {
                out.push_str(row.field(column));
            } else {
                out.push(if row.stale(now_s, max_age_s) {
                    '1'
                } else {
                    '0'
                });
            }
        }
        out.push(']');
    }
    out.push_str("},\"meta\":{");
    for (i, (row, meta)) in selection.meta.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(out, "\"{}\":{meta}", row.icao24);
    }
    out.push_str("},\"rm\":[");
    for (i, icao24) in selection.rm.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(out, "\"{icao24}\"");
    }
    out.push_str("]}");
}

fn write_head(
    out: &mut String,
    epoch: u64,
    full: bool,
    now: Timestamp,
    next_poll_s: u32,
    status: &LiveStatus,
) {
    let _ = write!(
        out,
        "{{\"v\":1,\"epoch\":{epoch},\"full\":{full},\"server_time\":{},\"next_poll_s\":{},\
         \"status\":\"{}\",\"tier\":\"{}\",\"attribution\":[\"{}\"],",
        unix_seconds(now),
        next_poll_s.max(1),
        status_name(status.status),
        status.tier,
        source::OPENSKY,
    );
}

/// The strong `ETag` of the state a client holds after a response: the
/// epoch, the view and the status fields. `since` is left out, so a client
/// that already applied this epoch gets `304`.
fn etag(epoch: u64, query: &LiveQuery, status: &LiveStatus) -> String {
    let mut hasher = std::hash::DefaultHasher::new();
    query
        .bbox
        .map(|b| {
            [
                b.west().degrees(),
                b.south().degrees(),
                b.east().degrees(),
                b.north().degrees(),
            ]
            .map(f64::to_bits)
        })
        .hash(&mut hasher);
    query.sel.hash(&mut hasher);
    status_name(status.status).hash(&mut hasher);
    status.tier.hash(&mut hasher);
    status.next_poll_s.hash(&mut hasher);
    format!("\"{epoch}-{:016x}\"", hasher.finish())
}

/// Whether `If-None-Match` names `etag` (weak comparison, as RFC 9110 asks
/// for this header).
fn matches(headers: &HeaderMap, etag: &str) -> bool {
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim)
        .any(|tag| tag == "*" || tag.strip_prefix("W/").unwrap_or(tag) == etag)
}

fn no_data_error(status: &LiveStatus) -> ApiError {
    let next_poll = NonZeroU32::new(status.next_poll_s.max(1)).unwrap_or(NonZeroU32::MIN);
    if status.tier == Tier::Exhausted {
        return ApiError::BudgetExhausted {
            message: "the OpenSky credit budget is spent and no snapshot is available".into(),
            retry_after_s: next_poll,
        };
    }
    let failed = status.last_fetch.ok == Some(false);
    ApiError::UpstreamUnavailable {
        message: if failed {
            "OpenSky did not respond and no snapshot is available".into()
        } else {
            "the first snapshot is not ready yet".into()
        },
        retry_after_s: if failed {
            next_poll
        } else {
            NonZeroU32::new(COLD_START_RETRY_S).unwrap_or(NonZeroU32::MIN)
        },
    }
}

fn enabled(state: &AppState) -> Result<&LiveEndpoint, ApiError> {
    state
        .live
        .as_deref()
        .ok_or_else(|| ApiError::UpstreamUnavailable {
            message: "live data is not enabled on this server".into(),
            retry_after_s: NonZeroU32::new(60).unwrap_or(NonZeroU32::MIN),
        })
}

/// `GET /api/v1/followed`: the current rows of the aircraft a client follows.
pub(super) async fn get_followed(
    State(state): State<AppState>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
    client: Option<Extension<ConnectInfo<SocketAddr>>>,
) -> Result<Response, ApiError> {
    let ids = parse_followed(raw.as_deref())?;
    let endpoint = enabled(&state)?;
    let session = endpoint.viewer_id(&headers, client.map(|Extension(ConnectInfo(a))| a));
    endpoint.feed.follow(session, ids.clone());
    if ids.is_empty() {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    endpoint.feed.wait_for_followed(CURRENT_WAIT).await;
    let read = endpoint.read(&state.aircraft, &LiveQuery::default());
    let status = endpoint.feed.live_status();
    let Some(Read { table, .. }) = read else {
        return Err(no_data_error(&status));
    };

    let upd: Vec<&Row> = ids.iter().filter_map(|id| table.get(*id)).collect();
    let selection = Selection {
        meta: upd
            .iter()
            .filter_map(|row| row.meta.as_deref().map(|m| (*row, m)))
            .collect(),
        upd,
        rm: Vec::new(),
    };
    let now = status.server_time;
    let next_poll_s = whole_seconds_up(endpoint.feed.follow_interval()).get();
    let mut body = String::new();
    write_head(&mut body, table.epoch, true, now, next_poll_s, &status);
    write_tail(&mut body, &selection, now.as_second(), table.max_age_s);
    let mut response = Response::new(Body::from(body));
    insert(&mut response, header::CONTENT_TYPE, "application/json");
    insert(&mut response, header::CACHE_CONTROL, "no-store");
    Ok(response)
}

pub(super) async fn get_live(
    State(state): State<AppState>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
    client: Option<Extension<ConnectInfo<SocketAddr>>>,
) -> Result<Response, ApiError> {
    let query = parse_query(raw.as_deref())?;
    let endpoint = enabled(&state)?;
    let viewer = endpoint.viewer_id(&headers, client.map(|Extension(ConnectInfo(a))| a));
    let view = query.bbox.unwrap_or_else(whole_world);

    let selected = query.sel.and_then(|sel| {
        endpoint
            .read(&state.aircraft, &query)?
            .table
            .get(sel)
            .map(Row::position)
    });
    endpoint.feed.register(viewer, view, selected);
    // A viewer after idle time (or the first one) has just woken the poll
    // loop: answer with the data that poll brings, not the old snapshot.
    endpoint.feed.wait_for_current(CURRENT_WAIT).await;
    let read = endpoint.read(&state.aircraft, &query);
    let status = endpoint.feed.live_status();
    let Some(read) = read else {
        return Err(no_data_error(&status));
    };
    let table = Arc::clone(&read.table);

    let tag = etag(table.epoch, &query, &status);
    if matches(&headers, &tag) {
        let mut response = StatusCode::NOT_MODIFIED.into_response();
        insert(&mut response, header::ETAG, &tag);
        return Ok(response);
    }

    let now = status.server_time;
    let tail = tail(endpoint, &table, &read, &query, now.as_second());
    let mut body = String::with_capacity(tail.len() + 192);
    write_head(
        &mut body,
        table.epoch,
        read.delta.is_none(),
        now,
        status.next_poll_s,
        &status,
    );
    body.push_str(&tail);

    let facts = LiveResponse {
        full: read.delta.is_none(),
        body_bytes: body.len(),
    };
    let mut response = Response::new(Body::from(body));
    response.extensions_mut().insert(facts);
    insert(&mut response, header::CONTENT_TYPE, "application/json");
    insert(&mut response, header::CACHE_CONTROL, "no-cache");
    insert(&mut response, header::ETAG, &tag);
    Ok(response)
}

/// The body after the head: from the whole-world cache when possible.
fn tail(
    endpoint: &LiveEndpoint,
    table: &EpochTable,
    read: &Read,
    query: &LiveQuery,
    now_s: i64,
) -> Arc<str> {
    let bucket = now_s.div_euclid(STALE_BUCKET_S);
    let stale_now = bucket * STALE_BUCKET_S;
    let selection = || select(table, read, query);
    if query.bbox.is_some() {
        let mut out = String::new();
        write_tail(&mut out, &selection(), now_s, table.max_age_s);
        return Arc::from(out);
    }
    // In a whole-world full snapshot the selection is already included; in
    // a delta it adds a row only when the aircraft did not change.
    let extra_sel = read.delta.as_ref().and(query.sel).filter(|sel| {
        table.get(*sel).is_some()
            && read
                .delta
                .as_ref()
                .is_some_and(|d| !d.upserted.contains(sel) && !d.removed.contains(sel))
    });
    let key = BodyKey {
        bucket,
        since: read.delta.as_ref().map(|d| d.since),
        extra_sel,
    };
    if let Some(body) = endpoint.cached_body(key, table.epoch) {
        return body;
    }
    let mut out = String::new();
    write_tail(&mut out, &selection(), stale_now, table.max_age_s);
    let body: Arc<str> = Arc::from(out);
    endpoint.store_body(key, table.epoch, Arc::clone(&body));
    body
}

fn insert(response: &mut Response, name: header::HeaderName, value: &str) {
    if let Ok(value) = HeaderValue::from_str(value) {
        response.headers_mut().insert(name, value);
    }
}

fn whole_world() -> BoundingBox {
    BoundingBox::new(-90.0, -180.0, 90.0, 180.0).expect("the whole world is a valid box")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_decimals_only() {
        for ok in ["0", "-1", "12.5", "-180.000"] {
            assert!(is_plain_decimal(ok), "{ok}");
        }
        for bad in [
            "", "-", "1.", ".5", "+1", "1e3", "NaN", "inf", "1.2.3", " 1",
        ] {
            assert!(!is_plain_decimal(bad), "{bad}");
        }
    }

    #[test]
    fn the_query_accepts_the_contract_parameters() {
        let query = parse_query(Some("bbox=5.8,47.2,15.1,55.1&since=811&sel=3c6444")).unwrap();
        let bbox = query.bbox.unwrap();
        assert_eq!((bbox.west().degrees(), bbox.south().degrees()), (5.8, 47.2));
        assert_eq!(
            (bbox.east().degrees(), bbox.north().degrees()),
            (15.1, 55.1)
        );
        assert_eq!(query.since, Some(811));
        assert_eq!(query.sel, Some("3c6444".parse().unwrap()));
        assert_eq!(parse_query(None).unwrap(), LiveQuery::default());
        // URLSearchParams encodes commas.
        assert!(parse_query(Some("bbox=5.8%2C47.2%2C15.1%2C55.1")).is_ok());
    }

    #[test]
    fn the_query_rejects_everything_else() {
        for raw in [
            "time=1797432608",
            "t=1",
            "at=now",
            "from=1&to=2",
            "foo=bar",
            "since=1&since=2",
            "since=-1",
            "since=1.5",
            "since=",
            "sel=3C6444",
            "sel=3c644",
            "bbox=1,2,3",
            "bbox=1,2,3,4,5",
            "bbox=a,b,c,d",
            "bbox=170,-10,-170,10",
            "bbox=0,10,10,10",
            "bbox=0,0,0,10",
            "bbox=-181,0,10,10",
            "bbox=0,-91,10,10",
            "bbox=1e1,0,20,10",
        ] {
            let error = parse_query(Some(raw)).unwrap_err();
            assert_eq!(error.code(), "bad_request", "{raw}");
        }
    }

    #[test]
    fn an_antimeridian_box_gets_its_own_message() {
        let ApiError::BadRequest(message) = parse_query(Some("bbox=170,-10,-170,10")).unwrap_err()
        else {
            panic!("not a bad request");
        };
        assert!(message.contains("antimeridian"), "{message}");
        let ApiError::BadRequest(message) = parse_query(Some("time=5")).unwrap_err() else {
            panic!("not a bad request");
        };
        assert!(message.contains("no time parameter"), "{message}");
    }

    #[test]
    fn rounding_never_gives_negative_zero() {
        let mut out = String::new();
        write_number(&mut out, Some(round(-0.000_001, 1e5)));
        assert_eq!(out, "0");
    }

    #[test]
    fn viewer_ids_are_short_and_plain() {
        assert!(is_viewer_id("a1-B_2"));
        assert!(!is_viewer_id(""));
        assert!(!is_viewer_id(&"x".repeat(65)));
        assert!(!is_viewer_id("a b"));
    }

    #[test]
    fn whole_seconds_round_up_and_never_reach_zero() {
        use jiff::SignedDuration;
        assert_eq!(
            whole_seconds_up(SignedDuration::from_millis(30_001)).get(),
            31
        );
        assert_eq!(whole_seconds_up(SignedDuration::from_secs(30)).get(), 30);
        assert_eq!(whole_seconds_up(SignedDuration::ZERO).get(), 1);
    }

    mod service {
        use std::future::Future;
        use std::time::Duration;

        use jiff::SignedDuration;

        use super::super::*;
        use crate::domain::{AircraftState, Latitude, Longitude, Snapshot};
        use crate::live::governor::Poll;
        use crate::live::{Budget, Intervals, LastFetch as ServiceLastFetch, LiveConfig};
        use crate::opensky::{self, Bucket};

        /// Answers every poll with one fresh aircraft, `3c6444` flying `DLH4AB`.
        struct OneAircraft;

        impl StatesSource for OneAircraft {
            fn states(
                &self,
                _poll: &Poll,
            ) -> impl Future<Output = Result<Snapshot, opensky::Error>> + Send {
                let now = Timestamp::now();
                async move {
                    Ok(Snapshot {
                        time: now,
                        states: vec![AircraftState {
                            icao24: "3c6444".parse().unwrap(),
                            callsign: Callsign::new("DLH4AB  "),
                            origin_country: None,
                            last_position_at: Some(now),
                            last_contact_at: now,
                            position: Some(Position {
                                latitude: Latitude::from_degrees(46.0).unwrap(),
                                longitude: Longitude::from_degrees(3.0).unwrap(),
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
                Some(3_996)
            }
        }

        #[tokio::test]
        async fn the_live_service_feeds_live_status_and_aircraft() {
            let service =
                Arc::new(LiveService::new(OneAircraft, LiveConfig::default(), 7).unwrap());
            let polling = service.spawn();
            LiveFeed::register(&*service, "test".into(), whole_world(), None);
            tokio::time::timeout(Duration::from_secs(5), async {
                while service.epoch() == 0 {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .expect("the cold-start poll arrives");
            polling.abort();

            let icao24: Icao24 = "3c6444".parse().unwrap();
            let flight = LiveLookup::current(&*service, icao24).expect("the aircraft is live");
            assert_eq!(
                flight.callsign.as_ref().map(Callsign::as_str),
                Some("DLH4AB")
            );
            assert!(flight.position.is_some());
            assert!(LiveLookup::current(&*service, "ffffff".parse().unwrap()).is_none());

            let status = StatusSource::status(&*service);
            assert_eq!(status.tier, "full");
            assert_eq!(status.budgets.len(), 1);
            assert_eq!(status.budgets[0].provider, "opensky");
            assert_eq!(status.budgets[0].bucket, "states");
            assert_eq!(status.budgets[0].remaining, Some(3_996));
            assert_eq!(status.intervals.overview_s.get(), 30);
            assert_eq!(status.last_fetch.ok, Some(true));

            let mut epoch = 0;
            LiveFeed::with_store(&*service, &mut |store| epoch = store.epoch());
            assert_eq!(epoch, 1);
            assert_eq!(LiveFeed::live_status(&*service).epoch, 1);
        }

        #[test]
        fn a_switched_off_focus_lane_reports_the_overview_interval() {
            let live = LiveStatus {
                server_time: Timestamp::UNIX_EPOCH,
                status: Status::Degraded,
                governor_status: Status::Ok,
                tier: Tier::Low,
                budgets: vec![Budget {
                    bucket: Bucket::States,
                    remaining: None,
                    ledger_spent: 3_700,
                    ledger_limit: 4_000,
                    ledger_remaining: 300,
                }],
                last_fetch: ServiceLastFetch::default(),
                intervals: Intervals {
                    overview: SignedDuration::from_secs(120),
                    focus: None,
                },
                next_poll_s: 120,
                epoch: 9,
                viewers: 1,
            };
            let status = server_status(&live);
            assert_eq!(status.health, LiveHealth::Degraded);
            assert_eq!(status.tier, "low");
            assert_eq!(status.intervals.overview_s.get(), 120);
            assert_eq!(status.intervals.focus_s.get(), 120);
            assert_eq!(status.budgets[0].ledger_spent, 3_700);

            let mut with_focus = live;
            with_focus.intervals.focus = Some(SignedDuration::from_secs(20));
            assert_eq!(server_status(&with_focus).intervals.focus_s.get(), 20);
        }
    }
}
