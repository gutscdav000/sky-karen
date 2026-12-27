//! Statistics of the global snapshot (F-24): counts and distributions over
//! every aircraft in the shared store.
//!
//! [`StatsData`] wraps the live data. When the poll loop ingests a global
//! (overview) snapshot, it computes one [`Stats`] from the store and keeps it
//! in [`LatestStats`], which the API reads. Nothing here asks for a poll: the
//! statistics are as old as the last global snapshot.
//!
//! One computation reads each aircraft once and sorts short lists. The result
//! holds at most a fixed number of entries, whatever the traffic.
//!
//! # Delivery
//!
//! This is what the event-driven delivery spike needs to know about F-24.
//! Clients read the statistics with `GET /api/v1/stats` after each `/live`
//! update they get anyway. A push transport can replace that request without
//! a change here, because `tests/stats.rs` pins these properties:
//!
//! - **One event per global snapshot.** [`LatestStats`] changes only when an
//!   overview poll is ingested. A focus poll, a read or a new viewer changes
//!   nothing, so a push must not start a poll either.
//! - **Whole values, no deltas.** Each value is immutable, complete and a few
//!   KiB. A slow or reconnecting client needs only the newest one: there is
//!   nothing to replay, and older ones can be dropped.
//! - **The key** is `(epoch, snapshot_time)`. Epochs increase, but start
//!   again with the server process; the snapshot time tells the two apart.
//! - **Health is not in the value.** `status` can change without a new
//!   snapshot, so it is part of the `ETag`, and a push needs an event for it.
//!
//! `GET /stats` stays as the first read and the fallback. The map region needs
//! no event: the client counts the aircraft it already has.

mod countries;
#[rustfmt::skip]
#[allow(clippy::unreadable_literal)]
mod tables;
mod taxonomy;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, PoisonError, RwLock};

use jiff::Timestamp;
use serde::Serialize;

pub use countries::country_at;
pub use taxonomy::{Category, airline_designator, category_of, operator_name};

use crate::domain::{Callsign, Icao24, Snapshot, Squawk};
use crate::enrichment::{AircraftRecord, StaticData};
use crate::live::governor::{Lane, Poll};
use crate::live::{AircraftStore, IngestReport, LiveData, TrackedAircraft, TrailPoint};

/// Most entries in a list of operators, types or countries.
const TOP: usize = 10;
/// Most military types, and most aircraft in `highest` and `fastest`.
const SHORT_TOP: usize = 5;
/// Most aircraft listed with an emergency squawk.
const MAX_EMERGENCIES: usize = 20;

const FEET_PER_METER: f64 = 1.0 / 0.3048;
const KNOTS_PER_MPS: f64 = 3600.0 / 1852.0;

/// The id and the lower end of a band; it ends where the next one starts.
type Bands = [(&'static str, f64)];
/// Feet, as the client's altitude filter.
const ALTITUDE_BANDS: &Bands = &[
    ("0-10000", f64::NEG_INFINITY),
    ("10000-20000", 10_000.0),
    ("20000-30000", 20_000.0),
    ("30000-40000", 30_000.0),
    ("40000-", 40_000.0),
];
/// Knots, as the client's ground speed filter.
const SPEED_BANDS: &Bands = &[
    ("0-100", f64::NEG_INFINITY),
    ("100-250", 100.0),
    ("250-400", 250.0),
    ("400-500", 400.0),
    ("500-", 500.0),
];

/// Statistics of one global snapshot. The fields are those of the contract's
/// `StatsResponse`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Stats {
    /// The store's epoch after the snapshot.
    pub epoch: u64,
    /// The moment the snapshot describes.
    #[serde(skip)]
    pub snapshot_time: Timestamp,
    aircraft: AircraftCounts,
    categories: Vec<Band>,
    operators: Ranked<OperatorCount>,
    types: TypeCounts,
    altitude: Distribution,
    speed: Distribution,
    countries: Ranked<CountryCount>,
    highest: Vec<Listed>,
    fastest: Vec<Listed>,
    emergencies: Emergencies,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
struct AircraftCounts {
    total: u32,
    airborne: u32,
    on_ground: u32,
    /// The store's flag is never missing: see the contract.
    ground_unknown: u32,
    stale: u32,
    without_position: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct Band {
    id: &'static str,
    count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct Distribution {
    known: u32,
    unknown: u32,
    bands: Vec<Band>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct Ranked<T> {
    known: u32,
    unknown: u32,
    top: Vec<T>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct TypeCounts {
    #[serde(flatten)]
    all: Ranked<TypeCount>,
    military: Vec<TypeCount>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct OperatorCount {
    code: String,
    name: Option<&'static str>,
    count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct TypeCount {
    code: String,
    count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct CountryCount {
    name: &'static str,
    count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct Emergencies {
    known: u32,
    unknown: u32,
    count: usize,
    aircraft: Vec<Listed>,
}

/// One aircraft in a list, as last reported.
#[derive(Debug, Clone, PartialEq, Serialize)]
struct Listed {
    icao24: String,
    callsign: Option<String>,
    #[serde(rename = "type")]
    type_code: Option<String>,
    lat: f64,
    lon: f64,
    alt: Option<f64>,
    gs: Option<f64>,
    squawk: Option<String>,
}

/// One aircraft that counts, with the values the statistics use.
struct Seen<'a> {
    icao24: Icao24,
    tracked: &'a TrackedAircraft,
    callsign: Option<&'a str>,
    type_code: Option<&'a str>,
    /// Metres and metres per second, rounded as in `/live`.
    altitude: Option<f64>,
    speed: Option<f64>,
}

impl<'a> Seen<'a> {
    fn new(icao24: Icao24, tracked: &'a TrackedAircraft, data: &'a StaticData) -> Self {
        let sample = tracked.newest();
        let altitude = sample.geometric_altitude.or(sample.barometric_altitude);
        Self {
            icao24,
            tracked,
            callsign: tracked
                .latest_report()
                .callsign
                .as_ref()
                .map(Callsign::as_str),
            type_code: data
                .aircraft
                .get(icao24)
                .as_ref()
                .and_then(AircraftRecord::icao_type),
            altitude: altitude.map(|m| round(m.0, 10.0)).filter(|m| m.is_finite()),
            speed: sample
                .ground_speed
                .map(|s| round(s.0, 10.0))
                .filter(|s| s.is_finite() && *s >= 0.0),
        }
    }

    fn listed(&self) -> Listed {
        let position = self.tracked.newest().position;
        Listed {
            icao24: self.icao24.to_string(),
            callsign: self
                .callsign
                .filter(|cs| (1..=8).contains(&cs.chars().count()))
                .map(str::to_owned),
            type_code: self.type_code.map(str::to_owned),
            lat: round(position.latitude.degrees(), 1e5),
            lon: round(position.longitude.degrees(), 1e5),
            alt: self.altitude,
            gs: self.speed,
            squawk: self.tracked.latest_report().squawk.map(|s| s.to_string()),
        }
    }
}

impl Stats {
    /// Computes the statistics of `store` for the global `snapshot`, the last
    /// one it ingested.
    #[must_use]
    pub fn compute(store: &AircraftStore, data: &StaticData, snapshot: &Snapshot) -> Self {
        let (seen, stale) = current(store, data, snapshot.time);
        let untracked = Untracked::of(store, snapshot);
        let mut categories = [0; Category::ALL.len()];
        let mut operators = Tally::default();
        let mut types = Tally::default();
        let mut military = Tally::default();
        let mut countries = Tally::default();
        let mut altitude = Banded::new(ALTITUDE_BANDS);
        let mut speed = Banded::new(SPEED_BANDS);
        let (mut airborne, mut on_ground) = (0, 0);
        let mut squawks = 0;
        let mut emergencies = Vec::new();
        for one in &seen {
            let category = category_of(one.icao24, one.callsign, one.type_code);
            categories[category as usize] += 1;
            types.add(one.type_code);
            if category == Category::Military {
                military.add(one.type_code);
            }
            countries.add(country_at(one.tracked.newest().position));
            speed.add(one.speed.map(|mps| mps * KNOTS_PER_MPS));
            if one.tracked.newest().on_ground {
                on_ground += 1;
            } else {
                airborne += 1;
                operators.add(one.callsign.and_then(airline_designator));
                // Whole feet, as the client shows and filters them.
                altitude.add(one.altitude.map(|m| (m * FEET_PER_METER).round()));
            }
            if let Some(squawk) = one.tracked.latest_report().squawk {
                squawks += 1;
                if is_emergency(squawk) {
                    emergencies.push(one);
                }
            }
        }

        let total = airborne + on_ground;
        let mut altitude = altitude.finish();
        altitude.known += on_ground;
        altitude.bands.insert(
            0,
            Band {
                id: "ground",
                count: on_ground,
            },
        );
        let type_count = |code: &str, count| TypeCount {
            code: code.to_owned(),
            count,
        };
        Self {
            epoch: store.epoch(),
            snapshot_time: snapshot.time,
            aircraft: AircraftCounts {
                total,
                airborne,
                on_ground,
                ground_unknown: 0,
                stale: stale + untracked.stale,
                without_position: untracked.without_position,
            },
            categories: Category::ALL
                .iter()
                .zip(categories)
                .map(|(category, count)| Band {
                    id: category.as_str(),
                    count,
                })
                .collect(),
            operators: operators.finish(TOP, |code, count| OperatorCount {
                code: code.to_owned(),
                name: operator_name(code),
                count,
            }),
            types: TypeCounts {
                all: types.finish(TOP, type_count),
                military: military.finish(SHORT_TOP, type_count).top,
            },
            altitude,
            speed: speed.finish(),
            countries: countries.finish(TOP, |name, count| CountryCount { name, count }),
            highest: largest(&seen, |one| one.altitude),
            fastest: largest(&seen, |one| one.speed),
            emergencies: Emergencies {
                known: squawks,
                unknown: total - squawks,
                count: emergencies.len(),
                aircraft: emergencies
                    .iter()
                    .take(MAX_EMERGENCIES)
                    .map(|one| one.listed())
                    .collect(),
            },
        }
    }
}

/// The aircraft whose position is fresh at `snapshot_time`, and the number of
/// the others.
fn current<'a>(
    store: &'a AircraftStore,
    data: &'a StaticData,
    snapshot_time: Timestamp,
) -> (Vec<Seen<'a>>, u32) {
    let max_age = store.config().max_position_age;
    let mut stale = 0;
    let mut seen = Vec::with_capacity(store.len());
    for (icao24, tracked) in store.iter() {
        // One that this snapshot did not report gets old without a flag.
        if tracked.is_stale() || snapshot_time.duration_since(tracked.newest().time) > max_age {
            stale += 1;
        } else {
            seen.push(Seen::new(icao24, tracked, data));
        }
    }
    (seen, stale)
}

/// The aircraft of a snapshot that the store does not have, because it never
/// got a fresh position for them. Those in the store are counted there.
struct Untracked {
    stale: u32,
    without_position: u32,
}

impl Untracked {
    fn of(store: &AircraftStore, snapshot: &Snapshot) -> Self {
        let mut stale = HashSet::new();
        let mut lost = HashSet::new();
        for state in &snapshot.states {
            if store.get(state.icao24).is_some() {
                continue;
            }
            // The store keeps every aircraft with a fresh position, so a
            // position here is an old one.
            if state.position.is_some() && state.last_position_at.is_some() {
                stale.insert(state.icao24);
            } else {
                lost.insert(state.icao24);
            }
        }
        let count = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
        Self {
            stale: count(stale.len()),
            without_position: count(lost.difference(&stale).count()),
        }
    }
}

/// 7500 unlawful interference, 7600 radio failure, 7700 emergency.
const fn is_emergency(squawk: Squawk) -> bool {
    matches!(squawk.value(), 0o7500 | 0o7600 | 0o7700)
}

/// The airborne aircraft with the largest known value, largest first; ties
/// in address order.
fn largest(seen: &[Seen<'_>], value: impl Fn(&Seen<'_>) -> Option<f64>) -> Vec<Listed> {
    let mut known: Vec<(f64, &Seen<'_>)> = seen
        .iter()
        .filter(|one| !one.tracked.newest().on_ground)
        .filter_map(|one| Some((value(one)?, one)))
        .collect();
    known.sort_by(|(a, _), (b, _)| b.total_cmp(a));
    known
        .iter()
        .take(SHORT_TOP)
        .map(|(_, one)| one.listed())
        .collect()
}

fn round(value: f64, scale: f64) -> f64 {
    (value * scale).round() / scale
}

/// Counts names; `None` counts as unknown.
#[derive(Default)]
struct Tally<'a> {
    counts: HashMap<&'a str, u32>,
    unknown: u32,
}

impl<'a> Tally<'a> {
    fn add(&mut self, name: Option<&'a str>) {
        match name {
            Some(name) => *self.counts.entry(name).or_default() += 1,
            None => self.unknown += 1,
        }
    }

    /// The `limit` most frequent names, ties in alphabetical order.
    fn finish<T>(self, limit: usize, entry: impl Fn(&'a str, u32) -> T) -> Ranked<T> {
        let known = self.counts.values().sum();
        let mut counts: Vec<_> = self.counts.into_iter().collect();
        counts.sort_unstable_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
        Ranked {
            known,
            unknown: self.unknown,
            top: counts
                .into_iter()
                .take(limit)
                .map(|(name, count)| entry(name, count))
                .collect(),
        }
    }
}

/// Counts values per band; `None` counts as unknown.
struct Banded {
    bands: &'static Bands,
    counts: Vec<u32>,
    unknown: u32,
}

impl Banded {
    fn new(bands: &'static Bands) -> Self {
        Self {
            bands,
            counts: vec![0; bands.len()],
            unknown: 0,
        }
    }

    fn add(&mut self, value: Option<f64>) {
        match value {
            // The first band starts at minus infinity: there is always one.
            Some(value) => {
                let after = self.bands.partition_point(|(_, from)| *from <= value);
                self.counts[after - 1] += 1;
            }
            None => self.unknown += 1,
        }
    }

    fn finish(self) -> Distribution {
        Distribution {
            known: self.counts.iter().sum(),
            unknown: self.unknown,
            bands: self
                .bands
                .iter()
                .zip(self.counts)
                .map(|((id, _), count)| Band { id, count })
                .collect(),
        }
    }
}

/// The statistics of the last global snapshot, shared between the poll loop,
/// which writes them, and the API, which reads them.
#[derive(Debug, Default)]
pub struct LatestStats(RwLock<Option<Arc<Stats>>>);

impl LatestStats {
    /// The statistics, or `None` before the first global snapshot.
    #[must_use]
    pub fn get(&self) -> Option<Arc<Stats>> {
        self.0
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn set(&self, stats: Stats) {
        *self.0.write().unwrap_or_else(PoisonError::into_inner) = Some(Arc::new(stats));
    }
}

/// A [`LiveData`] that computes the statistics after each global snapshot it
/// ingests. Focus polls cover one small box, so they change nothing.
#[derive(Debug)]
pub struct StatsData<D> {
    inner: D,
    data: Arc<StaticData>,
    latest: Arc<LatestStats>,
}

impl<D: LiveData> StatsData<D> {
    /// Computes over `inner`, with aircraft types from `data`, into `latest`.
    pub fn new(inner: D, data: Arc<StaticData>, latest: Arc<LatestStats>) -> Self {
        Self {
            inner,
            data,
            latest,
        }
    }
}

impl<D: LiveData> LiveData for StatsData<D> {
    fn ingest(&self, poll: &Poll, snapshot: &Snapshot, now: Timestamp) -> IngestReport {
        let report = self.inner.ingest(poll, snapshot, now);
        if poll.lane == Lane::Overview {
            self.inner.read(&mut |store| {
                self.latest.set(Stats::compute(store, &self.data, snapshot));
            });
        }
        report
    }

    fn read(&self, read: &mut dyn FnMut(&AircraftStore)) {
        self.inner.read(read);
    }

    fn trail(&self, icao24: Icao24, after: Timestamp) -> Vec<TrailPoint> {
        self.inner.trail(icao24, after)
    }
}
