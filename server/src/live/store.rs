//! The in-memory aircraft store: the last few real positions of each aircraft.
//!
//! [`AircraftStore::ingest`] takes one [`Snapshot`] at a time. For each row it
//! decides whether the reported position is new, fresh and plausible, and
//! keeps the newest [`StoreConfig::samples_per_aircraft`] accepted positions.
//! Clients blend between these real positions.
//!
//! Every ingest increments the store's epoch and records a change set, so a
//! caller can ask what changed since an earlier epoch with
//! [`AircraftStore::changes_since`].
//!
//! # Rules
//!
//! - A sample is keyed by its position time (`last_position_at`), never by the
//!   snapshot time. A row with no position, or no position time, is ignored.
//! - A row whose position is older than [`StoreConfig::max_position_age`] at
//!   snapshot time is not stored; the aircraft is marked stale instead.
//! - A row with the same position time as a stored or rejected sample is a
//!   duplicate and is dropped. A row older than the newest sample is dropped.
//! - A position that implies a speed above [`StoreConfig::max_speed`] from the
//!   newest accepted sample, or one far above the reported ground speed, is
//!   rejected and counted. After
//!   [`StoreConfig::max_consecutive_rejections`] rejections in a row, the store
//!   assumes its old sample was the bad one and restarts the track.
//! - A new transponder code counts even when the row's position does not: the
//!   aircraft keeps its samples and is in the change set.
//! - An aircraft is removed when its newest sample is older than
//!   [`StoreConfig::retention`] at snapshot time.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use jiff::{SignedDuration, Timestamp};

use crate::domain::{
    AircraftState, EARTH_RADIUS_M, Heading, Icao24, Meters, MetersPerSecond, Position, Snapshot,
};

/// Every threshold the store uses. [`StoreConfig::default`] gives the
/// documented defaults.
#[derive(Debug, Clone, PartialEq)]
pub struct StoreConfig {
    /// Accepted positions kept per aircraft. Default 3. A value of 0 counts as 1.
    pub samples_per_aircraft: usize,
    /// Oldest position, measured from the snapshot time, that the store
    /// accepts. Older rows mark the aircraft stale. Default 60 s.
    pub max_position_age: SignedDuration,
    /// Highest speed implied between two accepted positions. Default 350 m/s.
    pub max_speed: MetersPerSecond,
    /// A position is rejected when its implied speed exceeds
    /// `reported ground speed * ground_speed_factor + ground_speed_margin`.
    /// Default 2.0.
    pub ground_speed_factor: f64,
    /// See [`StoreConfig::ground_speed_factor`]. Default 50 m/s.
    pub ground_speed_margin: MetersPerSecond,
    /// Rejections in a row, at distinct position times, after which the store
    /// drops the old samples and restarts the track at the new position.
    /// Default 3. A value of 0 counts as 1.
    pub max_consecutive_rejections: u32,
    /// How long an aircraft stays without a new accepted position before the
    /// store removes it. Default 10 min.
    pub retention: SignedDuration,
    /// Change sets kept for [`AircraftStore::changes_since`]. Default 12.
    pub change_history: usize,
}

impl Default for StoreConfig {
    fn default() -> Self {
        Self {
            samples_per_aircraft: 3,
            max_position_age: SignedDuration::from_secs(60),
            max_speed: MetersPerSecond(350.0),
            ground_speed_factor: 2.0,
            ground_speed_margin: MetersPerSecond(50.0),
            max_consecutive_rejections: 3,
            retention: SignedDuration::from_mins(10),
            change_history: 12,
        }
    }
}

/// One accepted position report.
#[derive(Debug, Clone, PartialEq)]
pub struct Sample {
    /// When the position was measured (the provider's position time).
    pub time: Timestamp,
    /// Where the aircraft was.
    pub position: Position,
    /// Barometric altitude.
    pub barometric_altitude: Option<Meters>,
    /// Geometric (GNSS) altitude.
    pub geometric_altitude: Option<Meters>,
    /// Whether the aircraft reported being on the ground.
    pub on_ground: bool,
    /// Speed over ground.
    pub ground_speed: Option<MetersPerSecond>,
    /// Direction of travel over ground.
    pub true_track: Option<Heading>,
    /// Climb (positive) or descent (negative) rate.
    pub vertical_rate: Option<MetersPerSecond>,
}

impl Sample {
    fn from_state(state: &AircraftState, time: Timestamp, position: Position) -> Self {
        Self {
            time,
            position,
            barometric_altitude: state.barometric_altitude,
            geometric_altitude: state.geometric_altitude,
            on_ground: state.on_ground,
            ground_speed: state.ground_speed,
            true_track: state.true_track,
            vertical_rate: state.vertical_rate,
        }
    }
}

/// What the store knows about one aircraft.
#[derive(Debug, Clone, PartialEq)]
pub struct TrackedAircraft {
    /// Oldest first, strictly increasing in time, never empty.
    samples: VecDeque<Sample>,
    /// The epoch at which each of `samples` was accepted, in the same order.
    epochs: VecDeque<u64>,
    stale: bool,
    latest: AircraftState,
    rejections_in_row: u32,
    last_rejected_at: Option<Timestamp>,
}

impl TrackedAircraft {
    fn new(sample: Sample, epoch: u64, latest: AircraftState) -> Self {
        Self {
            samples: VecDeque::from([sample]),
            epochs: VecDeque::from([epoch]),
            stale: false,
            latest,
            rejections_in_row: 0,
            last_rejected_at: None,
        }
    }

    /// Accepted samples, oldest first, strictly increasing in time.
    pub fn samples(&self) -> impl ExactSizeIterator<Item = &Sample> + DoubleEndedIterator {
        self.samples.iter()
    }

    /// The newest accepted sample.
    ///
    /// # Panics
    /// Never: a tracked aircraft always has at least one sample.
    #[must_use]
    pub fn newest(&self) -> &Sample {
        self.samples
            .back()
            .expect("a tracked aircraft always has a sample")
    }

    /// The epoch at which the oldest kept sample was accepted. A caller that
    /// last looked at an earlier epoch cannot tell from [`Self::samples`]
    /// where the aircraft was then: the track is new, was restarted, or has
    /// since dropped that position.
    ///
    /// # Panics
    /// Never: a tracked aircraft always has at least one sample.
    #[must_use]
    pub fn oldest_sample_epoch(&self) -> u64 {
        *self
            .epochs
            .front()
            .expect("a tracked aircraft always has a sample")
    }

    /// Whether the latest row for this aircraft carried a position too old to
    /// accept. Cleared by the next accepted sample.
    #[must_use]
    pub const fn is_stale(&self) -> bool {
        self.stale
    }

    /// The last row that changed this aircraft's samples: callsign, category
    /// and the like. Its squawk and contact time can be from a newer row.
    #[must_use]
    pub const fn latest_report(&self) -> &AircraftState {
        &self.latest
    }

    /// Takes a new squawk from a row heard after the last one, whether or not
    /// the row has a usable position. Returns whether the squawk changed.
    fn hear_squawk(&mut self, state: &AircraftState) -> bool {
        if state.squawk == self.latest.squawk
            || state.last_contact_at <= self.latest.last_contact_at
        {
            return false;
        }
        self.latest.squawk = state.squawk;
        self.latest.last_contact_at = state.last_contact_at;
        true
    }

    fn update(&self) -> Update {
        Update {
            sample: self.newest().clone(),
            stale: self.stale,
        }
    }
}

/// An added or changed aircraft in a change set: its newest sample and stale flag.
#[derive(Debug, Clone, PartialEq)]
pub struct Update {
    /// The aircraft's newest accepted sample.
    pub sample: Sample,
    /// Whether the aircraft is stale (see [`TrackedAircraft::is_stale`]).
    pub stale: bool,
}

/// What changed between two epochs.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Changes {
    /// The epoch the caller already had.
    pub since: u64,
    /// The store's current epoch.
    pub epoch: u64,
    /// Aircraft added or changed, with their current newest sample.
    pub upserted: BTreeMap<Icao24, Update>,
    /// Aircraft removed. Never also in `upserted`.
    pub removed: BTreeSet<Icao24>,
}

impl Changes {
    /// Whether nothing changed.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.upserted.is_empty() && self.removed.is_empty()
    }

    fn upsert(&mut self, icao24: Icao24, update: Update) {
        self.removed.remove(&icao24);
        self.upserted.insert(icao24, update);
    }

    fn remove(&mut self, icao24: Icao24) {
        self.upserted.remove(&icao24);
        self.removed.insert(icao24);
    }

    fn merge(&mut self, later: &Self) {
        for (&icao24, update) in &later.upserted {
            self.upsert(icao24, update.clone());
        }
        for &icao24 in &later.removed {
            self.remove(icao24);
        }
        self.epoch = later.epoch;
    }
}

/// How rows were handled. Used per ingest and as running totals.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Counts {
    /// Rows whose position became a new sample.
    pub accepted: u64,
    /// Rows with no position or no position time.
    pub without_position: u64,
    /// Rows whose position was older than the maximum age.
    pub stale: u64,
    /// Rows with the position time of a stored or rejected sample.
    pub duplicates: u64,
    /// Rows older than the aircraft's newest sample.
    pub out_of_order: u64,
    /// Rows rejected for implying a speed above the maximum.
    pub rejected_speed: u64,
    /// Rows rejected for disagreeing with the reported ground speed.
    pub rejected_ground_speed: u64,
    /// Tracks restarted after too many rejections in a row.
    pub track_resets: u64,
    /// Aircraft removed after the retention time.
    pub removed: u64,
}

impl Counts {
    fn add(&mut self, other: &Self) {
        self.accepted += other.accepted;
        self.without_position += other.without_position;
        self.stale += other.stale;
        self.duplicates += other.duplicates;
        self.out_of_order += other.out_of_order;
        self.rejected_speed += other.rejected_speed;
        self.rejected_ground_speed += other.rejected_ground_speed;
        self.track_resets += other.track_resets;
        self.removed += other.removed;
    }
}

/// The result of one [`AircraftStore::ingest`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IngestReport {
    /// The epoch this ingest created.
    pub epoch: u64,
    /// How this snapshot's rows were handled.
    pub counts: Counts,
}

/// Why a position was rejected.
enum Rejection {
    Speed,
    GroundSpeed,
}

/// The last few positions of every aircraft, with change sets for deltas.
#[derive(Debug, Clone)]
pub struct AircraftStore {
    config: StoreConfig,
    aircraft: BTreeMap<Icao24, TrackedAircraft>,
    epoch: u64,
    /// One entry per recent epoch, oldest first; the last is `epoch`.
    history: VecDeque<Changes>,
    totals: Counts,
}

impl Default for AircraftStore {
    fn default() -> Self {
        Self::new(StoreConfig::default())
    }
}

impl AircraftStore {
    /// An empty store at epoch 0.
    #[must_use]
    pub fn new(config: StoreConfig) -> Self {
        Self {
            config,
            aircraft: BTreeMap::new(),
            epoch: 0,
            history: VecDeque::new(),
            totals: Counts::default(),
        }
    }

    /// The thresholds in use.
    #[must_use]
    pub const fn config(&self) -> &StoreConfig {
        &self.config
    }

    /// The number of ingested snapshots.
    #[must_use]
    pub const fn epoch(&self) -> u64 {
        self.epoch
    }

    /// The number of tracked aircraft.
    #[must_use]
    pub fn len(&self) -> usize {
        self.aircraft.len()
    }

    /// Whether no aircraft are tracked.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.aircraft.is_empty()
    }

    /// One aircraft, if tracked.
    #[must_use]
    pub fn get(&self, icao24: Icao24) -> Option<&TrackedAircraft> {
        self.aircraft.get(&icao24)
    }

    /// All tracked aircraft, in address order.
    pub fn iter(&self) -> impl ExactSizeIterator<Item = (Icao24, &TrackedAircraft)> {
        self.aircraft
            .iter()
            .map(|(&icao24, tracked)| (icao24, tracked))
    }

    /// Running totals over every ingest.
    #[must_use]
    pub const fn totals(&self) -> &Counts {
        &self.totals
    }

    /// Everything that changed after `epoch`, up to the current epoch.
    ///
    /// Returns an empty set for the current epoch, and `None` for an epoch in
    /// the future or older than the kept change sets: the caller then needs
    /// the full state.
    #[must_use]
    pub fn changes_since(&self, epoch: u64) -> Option<Changes> {
        if epoch > self.epoch {
            return None;
        }
        let needed = self.epoch - epoch;
        let kept = u64::try_from(self.history.len()).unwrap_or(u64::MAX);
        if needed > kept {
            return None;
        }
        let mut changes = Changes {
            since: epoch,
            epoch,
            ..Changes::default()
        };
        let skip = self.history.len() - usize::try_from(needed).ok()?;
        for set in self.history.iter().skip(skip) {
            changes.merge(set);
        }
        changes.epoch = self.epoch;
        Some(changes)
    }

    /// Adds one snapshot and starts a new epoch.
    pub fn ingest(&mut self, snapshot: &Snapshot) -> IngestReport {
        self.epoch += 1;
        let mut changes = Changes {
            since: self.epoch - 1,
            epoch: self.epoch,
            ..Changes::default()
        };
        let mut counts = Counts::default();

        // Expire first, so a row never extends a track this ingest removes.
        self.expire(snapshot.time, &mut changes, &mut counts);
        for state in &snapshot.states {
            self.ingest_row(snapshot.time, state, &mut changes, &mut counts);
        }

        self.history.push_back(changes);
        while self.history.len() > self.config.change_history {
            self.history.pop_front();
        }
        self.totals.add(&counts);
        IngestReport {
            epoch: self.epoch,
            counts,
        }
    }

    fn ingest_row(
        &mut self,
        now: Timestamp,
        state: &AircraftState,
        changes: &mut Changes,
        counts: &mut Counts,
    ) {
        let icao24 = state.icao24;
        if let Some(tracked) = self.aircraft.get_mut(&icao24)
            && tracked.hear_squawk(state)
        {
            changes.upsert(icao24, tracked.update());
        }
        let (Some(time), Some(position)) = (state.last_position_at, state.position) else {
            counts.without_position += 1;
            return;
        };
        if now.duration_since(time) > self.config.max_position_age {
            counts.stale += 1;
            if let Some(tracked) = self.aircraft.get_mut(&icao24)
                && !tracked.stale
                && time > tracked.newest().time
            {
                tracked.stale = true;
                changes.upsert(icao24, tracked.update());
            }
            return;
        }
        let sample = Sample::from_state(state, time, position);

        let Some(tracked) = self.aircraft.get_mut(&icao24) else {
            let tracked = TrackedAircraft::new(sample, self.epoch, state.clone());
            changes.upsert(icao24, tracked.update());
            self.aircraft.insert(icao24, tracked);
            counts.accepted += 1;
            return;
        };

        let newest = tracked.newest();
        if time == newest.time || tracked.last_rejected_at == Some(time) {
            counts.duplicates += 1;
            return;
        }
        if time < newest.time || tracked.last_rejected_at.is_some_and(|at| time < at) {
            counts.out_of_order += 1;
            return;
        }

        match check_motion(&self.config, newest, &sample) {
            Ok(()) => {
                tracked.samples.push_back(sample);
                tracked.epochs.push_back(self.epoch);
                let cap = self.config.samples_per_aircraft.max(1);
                while tracked.samples.len() > cap {
                    tracked.samples.pop_front();
                    tracked.epochs.pop_front();
                }
                tracked.rejections_in_row = 0;
                tracked.last_rejected_at = None;
                counts.accepted += 1;
            }
            Err(rejection) => {
                match rejection {
                    Rejection::Speed => counts.rejected_speed += 1,
                    Rejection::GroundSpeed => counts.rejected_ground_speed += 1,
                }
                tracked.rejections_in_row += 1;
                tracked.last_rejected_at = Some(time);
                if tracked.rejections_in_row < self.config.max_consecutive_rejections.max(1) {
                    return;
                }
                tracked.samples = VecDeque::from([sample]);
                tracked.epochs = VecDeque::from([self.epoch]);
                tracked.rejections_in_row = 0;
                tracked.last_rejected_at = None;
                counts.track_resets += 1;
            }
        }
        tracked.stale = false;
        tracked.latest = state.clone();
        changes.upsert(icao24, tracked.update());
    }

    fn expire(&mut self, now: Timestamp, changes: &mut Changes, counts: &mut Counts) {
        let retention = self.config.retention;
        let expired: Vec<Icao24> = self
            .aircraft
            .iter()
            .filter(|(_, tracked)| now.duration_since(tracked.newest().time) > retention)
            .map(|(&icao24, _)| icao24)
            .collect();
        for icao24 in expired {
            self.aircraft.remove(&icao24);
            changes.remove(icao24);
            counts.removed += 1;
        }
    }
}

/// Checks that moving from `from` to `to` is physically plausible.
fn check_motion(config: &StoreConfig, from: &Sample, to: &Sample) -> Result<(), Rejection> {
    let seconds = to.time.duration_since(from.time).as_secs_f64();
    let speed = distance_m(from.position, to.position) / seconds;
    if speed > config.max_speed.0 {
        return Err(Rejection::Speed);
    }
    let reported = [from.ground_speed, to.ground_speed]
        .into_iter()
        .flatten()
        .map(|speed| speed.0)
        .reduce(f64::max);
    if let Some(reported) = reported
        && speed > reported * config.ground_speed_factor + config.ground_speed_margin.0
    {
        return Err(Rejection::GroundSpeed);
    }
    Ok(())
}

/// Great-circle distance in meters (haversine formula).
fn distance_m(a: Position, b: Position) -> f64 {
    let (lat_a, lat_b) = (
        a.latitude.degrees().to_radians(),
        b.latitude.degrees().to_radians(),
    );
    let d_lat = lat_b - lat_a;
    let d_lon = (b.longitude.degrees() - a.longitude.degrees()).to_radians();
    let h = (d_lat / 2.0).sin().powi(2) + lat_a.cos() * lat_b.cos() * (d_lon / 2.0).sin().powi(2);
    2.0 * EARTH_RADIUS_M * h.sqrt().min(1.0).asin()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{Latitude, Longitude};
    use proptest::prelude::*;

    /// Meters per degree of latitude on the store's sphere.
    const M_PER_DEG: f64 = EARTH_RADIUS_M * std::f64::consts::PI / 180.0;

    fn t(seconds: i64) -> Timestamp {
        Timestamp::from_second(1_765_800_000 + seconds).unwrap()
    }

    fn icao(value: u32) -> Icao24 {
        Icao24::new(value).unwrap()
    }

    fn pos(lat: f64, lon: f64) -> Position {
        Position {
            latitude: Latitude::from_degrees(lat).unwrap(),
            longitude: Longitude::from_degrees(lon).unwrap(),
        }
    }

    /// A row at `at` seconds, `north_m` meters north of 10°N 20°E.
    fn row(address: u32, at: i64, north_m: f64) -> AircraftState {
        AircraftState {
            icao24: icao(address),
            callsign: None,
            origin_country: None,
            last_position_at: Some(t(at)),
            last_contact_at: t(at),
            position: Some(pos(10.0 + north_m / M_PER_DEG, 20.0)),
            barometric_altitude: Some(Meters(10_000.0)),
            geometric_altitude: None,
            on_ground: false,
            ground_speed: None,
            true_track: None,
            vertical_rate: None,
            squawk: None,
            special_purpose_indicator: false,
            position_source: None,
            category: None,
        }
    }

    fn snapshot(at: i64, states: Vec<AircraftState>) -> Snapshot {
        Snapshot {
            time: t(at),
            states,
        }
    }

    fn times(store: &AircraftStore, address: u32) -> Vec<Timestamp> {
        store
            .get(icao(address))
            .unwrap()
            .samples()
            .map(|s| s.time)
            .collect()
    }

    #[test]
    fn defaults_match_the_documented_values() {
        let config = StoreConfig::default();
        assert_eq!(config.samples_per_aircraft, 3);
        assert_eq!(config.max_position_age, SignedDuration::from_secs(60));
        assert_eq!(config.max_speed, MetersPerSecond(350.0));
        assert_eq!(config.retention, SignedDuration::from_secs(600));
        assert_eq!(config.change_history, 12);
    }

    #[test]
    fn keeps_the_newest_three_samples_keyed_by_position_time() {
        let mut store = AircraftStore::default();
        for (k, north_m) in (0..5).zip([0.0, 2_000.0, 4_000.0, 6_000.0, 8_000.0]) {
            // Snapshot time runs 7 s ahead of the position time.
            store.ingest(&snapshot(k * 10 + 7, vec![row(1, k * 10, north_m)]));
        }
        assert_eq!(times(&store, 1), vec![t(20), t(30), t(40)]);
        assert_eq!(store.totals().accepted, 5);
    }

    #[test]
    fn the_oldest_sample_epoch_follows_the_kept_samples() {
        let mut store = AircraftStore::default();
        let oldest = |store: &AircraftStore| store.get(icao(1)).unwrap().oldest_sample_epoch();
        store.ingest(&snapshot(0, vec![]));
        for (k, north_m) in (0..3).zip([0.0, 2_000.0, 4_000.0]) {
            store.ingest(&snapshot(k * 10 + 7, vec![row(1, k * 10, north_m)]));
            assert_eq!(oldest(&store), 2, "the first sample is still kept");
        }
        // A fourth sample pushes out the one accepted at epoch 2.
        store.ingest(&snapshot(37, vec![row(1, 30, 6_000.0)]));
        assert_eq!(oldest(&store), 3);
        // Three implausible positions restart the track at the last one.
        for k in 4..7 {
            store.ingest(&snapshot(k * 10 + 7, vec![row(1, k * 10, 900_000.0)]));
        }
        assert_eq!(times(&store, 1), vec![t(60)]);
        assert_eq!(oldest(&store), store.epoch());
    }

    #[test]
    fn drops_a_row_with_the_same_position_time() {
        let mut store = AircraftStore::default();
        store.ingest(&snapshot(5, vec![row(1, 0, 0.0)]));
        let report = store.ingest(&snapshot(15, vec![row(1, 0, 0.0)]));
        assert_eq!(report.counts.duplicates, 1);
        assert_eq!(times(&store, 1), vec![t(0)]);
        assert!(store.changes_since(1).unwrap().is_empty());
    }

    /// `row`, heard at `contact` with transponder code `code`.
    fn squawking(mut row: AircraftState, contact: i64, code: Option<&str>) -> AircraftState {
        row.last_contact_at = t(contact);
        row.squawk = code.map(|code| code.parse().unwrap());
        row
    }

    fn squawk(store: &AircraftStore, address: u32) -> Option<String> {
        let latest = store.get(icao(address)).unwrap().latest_report();
        latest.squawk.map(|squawk| squawk.to_string())
    }

    #[test]
    fn a_new_code_counts_without_a_new_position() {
        let mut store = AircraftStore::default();
        store.ingest(&snapshot(5, vec![squawking(row(1, 0, 0.0), 0, None)]));
        // The same position report, but a later contact with another code.
        let steps = [(10, Some("7600")), (20, Some("7700")), (30, None)];
        for (at, code) in steps {
            let since = store.epoch();
            store.ingest(&snapshot(at, vec![squawking(row(1, 0, 0.0), at, code)]));
            assert_eq!(squawk(&store, 1).as_deref(), code);
            let changes = store.changes_since(since).unwrap();
            assert!(changes.upserted.contains_key(&icao(1)), "{code:?}");
        }
        assert_eq!(times(&store, 1), vec![t(0)], "no new sample");

        // Without any position at all, and after the position got too old.
        let mut blind = squawking(row(1, 0, 0.0), 40, Some("7700"));
        blind.position = None;
        store.ingest(&snapshot(40, vec![blind]));
        assert_eq!(squawk(&store, 1).as_deref(), Some("7700"));
        let old = squawking(row(1, 0, 0.0), 100, Some("1000"));
        store.ingest(&snapshot(100, vec![old]));
        assert_eq!(squawk(&store, 1).as_deref(), Some("1000"));
    }

    #[test]
    fn an_older_contact_or_the_same_code_changes_nothing() {
        let mut store = AircraftStore::default();
        store.ingest(&snapshot(
            20,
            vec![squawking(row(1, 0, 0.0), 20, Some("7700"))],
        ));
        store.ingest(&snapshot(
            30,
            vec![squawking(row(1, 0, 0.0), 10, Some("1000"))],
        ));
        assert_eq!(squawk(&store, 1).as_deref(), Some("7700"));
        store.ingest(&snapshot(
            40,
            vec![squawking(row(1, 0, 0.0), 40, Some("7700"))],
        ));
        assert!(store.changes_since(1).unwrap().is_empty());
    }

    #[test]
    fn drops_a_row_older_than_the_newest_sample() {
        let mut store = AircraftStore::default();
        store.ingest(&snapshot(10, vec![row(1, 10, 0.0)]));
        let report = store.ingest(&snapshot(20, vec![row(1, 5, 0.0)]));
        assert_eq!(report.counts.out_of_order, 1);
        assert_eq!(times(&store, 1), vec![t(10)]);
    }

    #[test]
    fn ignores_rows_without_a_position_or_position_time() {
        let mut store = AircraftStore::default();
        let mut no_position = row(1, 0, 0.0);
        no_position.position = None;
        let mut no_time = row(2, 0, 0.0);
        no_time.last_position_at = None;
        let report = store.ingest(&snapshot(5, vec![no_position, no_time]));
        assert_eq!(report.counts.without_position, 2);
        assert!(store.is_empty());
    }

    #[test]
    fn an_old_position_marks_the_aircraft_stale_instead_of_storing_it() {
        let mut store = AircraftStore::default();
        store.ingest(&snapshot(0, vec![row(1, 0, 0.0)]));
        // 61 s old at snapshot time: over the 60 s default.
        let report = store.ingest(&snapshot(100, vec![row(1, 39, 5_000.0)]));
        assert_eq!(report.counts.stale, 1);
        let tracked = store.get(icao(1)).unwrap();
        assert!(tracked.is_stale());
        assert_eq!(times(&store, 1), vec![t(0)]);
        let changes = store.changes_since(1).unwrap();
        assert!(changes.upserted[&icao(1)].stale);

        // Exactly 60 s old is still accepted, and clears the flag.
        store.ingest(&snapshot(110, vec![row(1, 50, 5_000.0)]));
        assert!(!store.get(icao(1)).unwrap().is_stale());
        assert_eq!(times(&store, 1), vec![t(0), t(50)]);
    }

    #[test]
    fn an_old_position_for_an_unknown_aircraft_is_not_stored() {
        let mut store = AircraftStore::default();
        let report = store.ingest(&snapshot(9_327, vec![row(1, 0, 0.0)]));
        assert_eq!(report.counts.stale, 1);
        assert!(store.is_empty());
        assert!(store.changes_since(0).unwrap().is_empty());
    }

    #[test]
    fn rejects_a_position_implying_more_than_the_maximum_speed() {
        let mut store = AircraftStore::default();
        store.ingest(&snapshot(0, vec![row(1, 0, 0.0)]));
        // 3,600 m in 10 s is 360 m/s.
        let report = store.ingest(&snapshot(10, vec![row(1, 10, 3_600.0)]));
        assert_eq!(report.counts.rejected_speed, 1);
        assert_eq!(times(&store, 1), vec![t(0)]);
        // 3,400 m in 10 s is 340 m/s: accepted.
        let report = store.ingest(&snapshot(11, vec![row(1, 11, 3_400.0 * 1.1)]));
        assert_eq!(report.counts.accepted, 1);
        assert_eq!(store.totals().rejected_speed, 1);
    }

    #[test]
    fn rejects_a_position_far_above_the_reported_ground_speed() {
        let mut store = AircraftStore::default();
        let mut taxiing = row(1, 0, 0.0);
        taxiing.ground_speed = Some(MetersPerSecond(10.0));
        store.ingest(&snapshot(0, vec![taxiing.clone()]));
        // 1,000 m in 10 s is 100 m/s; the limit is 10 * 2 + 50 = 70 m/s.
        let mut jump = row(1, 10, 1_000.0);
        jump.ground_speed = Some(MetersPerSecond(10.0));
        let report = store.ingest(&snapshot(10, vec![jump]));
        assert_eq!(report.counts.rejected_ground_speed, 1);
        // 600 m in 10 s is 60 m/s: accepted.
        let mut ok = row(1, 20, 600.0);
        ok.ground_speed = Some(MetersPerSecond(10.0));
        assert_eq!(store.ingest(&snapshot(20, vec![ok])).counts.accepted, 1);
    }

    #[test]
    fn restarts_the_track_after_repeated_rejections() {
        let mut store = AircraftStore::default();
        // A bad first fix far to the south.
        store.ingest(&snapshot(0, vec![row(1, 0, -500_000.0)]));
        for k in 1..=2 {
            let report = store.ingest(&snapshot(k * 10, vec![row(1, k * 10, 0.0)]));
            assert_eq!(report.counts.rejected_speed, 1);
            assert_eq!(times(&store, 1), vec![t(0)]);
        }
        let report = store.ingest(&snapshot(30, vec![row(1, 30, 0.0)]));
        assert_eq!(report.counts.track_resets, 1);
        assert_eq!(times(&store, 1), vec![t(30)]);
    }

    #[test]
    fn a_rejected_row_seen_again_is_a_duplicate_not_a_second_rejection() {
        let mut store = AircraftStore::default();
        store.ingest(&snapshot(0, vec![row(1, 0, -500_000.0)]));
        store.ingest(&snapshot(10, vec![row(1, 10, 0.0)]));
        let report = store.ingest(&snapshot(20, vec![row(1, 10, 0.0)]));
        assert_eq!(report.counts.duplicates, 1);
        assert_eq!(store.totals().rejected_speed, 1);
    }

    #[test]
    fn removes_an_aircraft_after_the_retention_time() {
        let mut store = AircraftStore::default();
        store.ingest(&snapshot(0, vec![row(1, 0, 0.0), row(2, 0, 0.0)]));
        store.ingest(&snapshot(600, vec![row(2, 600, 0.0)]));
        assert!(store.get(icao(1)).is_some(), "exactly 10 min is kept");
        let report = store.ingest(&snapshot(601, vec![]));
        assert_eq!(report.counts.removed, 1);
        assert!(store.get(icao(1)).is_none());
        assert!(store.get(icao(2)).is_some());
        let changes = store.changes_since(2).unwrap();
        assert_eq!(changes.removed, BTreeSet::from([icao(1)]));
        assert!(changes.upserted.is_empty());
    }

    #[test]
    fn an_expired_aircraft_seen_again_starts_a_new_track() {
        let mut store = AircraftStore::default();
        store.ingest(&snapshot(0, vec![row(1, 0, 0.0)]));
        // 601 s later, far away: the old sample expires before the row is checked.
        let report = store.ingest(&snapshot(601, vec![row(1, 601, 500_000.0)]));
        assert_eq!(report.counts.removed, 1);
        assert_eq!(report.counts.accepted, 1);
        assert_eq!(times(&store, 1), vec![t(601)]);
        let changes = store.changes_since(1).unwrap();
        assert!(changes.removed.is_empty());
        assert_eq!(changes.upserted[&icao(1)].sample.time, t(601));
    }

    #[test]
    fn changes_since_merges_change_sets_and_forgets_old_ones() {
        let config = StoreConfig {
            change_history: 2,
            ..StoreConfig::default()
        };
        let mut store = AircraftStore::new(config);
        assert_eq!(store.changes_since(0), Some(Changes::default()));
        store.ingest(&snapshot(0, vec![row(1, 0, 0.0)]));
        store.ingest(&snapshot(10, vec![row(2, 10, 0.0)]));
        store.ingest(&snapshot(20, vec![row(1, 20, 1_000.0)]));

        assert_eq!(store.epoch(), 3);
        assert!(store.changes_since(0).is_none(), "epoch 1 is forgotten");
        assert!(store.changes_since(4).is_none(), "the future is unknown");
        let changes = store.changes_since(1).unwrap();
        assert_eq!((changes.since, changes.epoch), (1, 3));
        assert_eq!(
            changes.upserted.keys().copied().collect::<Vec<_>>(),
            vec![icao(1), icao(2)]
        );
        assert_eq!(changes.upserted[&icao(1)].sample.time, t(20));
        assert!(store.changes_since(3).unwrap().is_empty());
    }

    #[test]
    fn distance_matches_one_degree_of_latitude() {
        let d = distance_m(pos(0.0, 0.0), pos(1.0, 0.0));
        assert!((d - M_PER_DEG).abs() < 1e-6);
        assert!(distance_m(pos(0.0, 179.9), pos(0.0, -179.9)) < 25_000.0);
    }

    // ---- Property tests -----------------------------------------------------

    /// A row: address, position age in seconds, metres north, ground speed.
    type RowSpec = (u32, i64, f64, Option<f64>, bool);

    fn rows() -> impl Strategy<Value = Vec<RowSpec>> {
        prop::collection::vec(
            (
                0u32..4,
                -2i64..90,
                -20_000.0f64..20_000.0,
                prop::option::of(0.0f64..300.0),
                prop::bool::weighted(0.9),
            ),
            0..8,
        )
    }

    /// Snapshots as (seconds since the previous snapshot, rows).
    fn snapshots() -> impl Strategy<Value = Vec<(i64, Vec<RowSpec>)>> {
        prop::collection::vec((0i64..400, rows()), 1..25)
    }

    fn build(now: i64, specs: &[RowSpec]) -> Snapshot {
        let states = specs
            .iter()
            .map(|&(address, age, north_m, speed, has_position)| {
                let mut state = row(address, now - age, north_m);
                state.ground_speed = speed.map(MetersPerSecond);
                if !has_position {
                    state.position = None;
                }
                state
            })
            .collect();
        snapshot(now, states)
    }

    /// What a delta consumer holds: each aircraft's newest sample and stale flag.
    fn view(store: &AircraftStore) -> BTreeMap<Icao24, Update> {
        store
            .iter()
            .map(|(icao24, tracked)| (icao24, tracked.update()))
            .collect()
    }

    fn apply(mut view: BTreeMap<Icao24, Update>, changes: &Changes) -> BTreeMap<Icao24, Update> {
        for icao24 in &changes.removed {
            view.remove(icao24);
        }
        for (&icao24, update) in &changes.upserted {
            view.insert(icao24, update.clone());
        }
        view
    }

    fn small_config() -> impl Strategy<Value = StoreConfig> {
        (1usize..5, 0usize..6, 1u32..4).prop_map(|(samples, history, rejections)| StoreConfig {
            samples_per_aircraft: samples,
            change_history: history,
            max_consecutive_rejections: rejections,
            ..StoreConfig::default()
        })
    }

    proptest! {
        #[test]
        fn samples_are_bounded_increasing_and_plausible(
            config in small_config(),
            plan in snapshots(),
        ) {
            let mut store = AircraftStore::new(config.clone());
            let mut now = 0;
            for (step, specs) in &plan {
                now += step;
                store.ingest(&build(now, specs));
                for (_, tracked) in store.iter() {
                    let samples: Vec<&Sample> = tracked.samples().collect();
                    prop_assert!(!samples.is_empty());
                    prop_assert!(samples.len() <= config.samples_per_aircraft);
                    for pair in samples.windows(2) {
                        prop_assert!(pair[0].time < pair[1].time);
                        prop_assert!(check_motion(&config, pair[0], pair[1]).is_ok());
                    }
                    prop_assert!(
                        t(now).duration_since(tracked.newest().time) <= config.retention
                    );
                }
            }
        }

        #[test]
        fn epochs_count_ingests_and_the_current_epoch_has_no_changes(
            config in small_config(),
            plan in snapshots(),
        ) {
            let mut store = AircraftStore::new(config);
            let mut now = 0;
            for (n, (step, specs)) in plan.iter().enumerate() {
                now += step;
                let report = store.ingest(&build(now, specs));
                prop_assert_eq!(report.epoch, n as u64 + 1);
                prop_assert_eq!(store.epoch(), n as u64 + 1);
                let changes = store.changes_since(store.epoch()).unwrap();
                prop_assert!(changes.is_empty());
            }
        }

        #[test]
        fn reingesting_a_snapshot_changes_nothing(
            config in small_config(),
            plan in snapshots(),
        ) {
            let mut store = AircraftStore::new(config);
            let mut now = 0;
            for (step, specs) in &plan {
                now += step;
                let snap = build(now, specs);
                store.ingest(&snap);
                let before: Vec<_> = store.iter().map(|(i, a)| (i, a.clone())).collect();
                store.ingest(&snap);
                let after: Vec<_> = store.iter().map(|(i, a)| (i, a.clone())).collect();
                prop_assert_eq!(before, after);
                // With no kept change sets there is nothing to compare.
                if let Some(changes) = store.changes_since(store.epoch() - 1) {
                    prop_assert!(changes.is_empty());
                }
            }
        }

        #[test]
        fn applying_changes_since_an_epoch_reproduces_the_current_view(
            config in small_config(),
            plan in snapshots(),
        ) {
            let history = config.change_history as u64;
            let mut store = AircraftStore::new(config);
            let mut views = vec![view(&store)];
            let mut now = 0;
            for (step, specs) in &plan {
                now += step;
                store.ingest(&build(now, specs));
                views.push(view(&store));
                let current = view(&store);
                for (since, old) in views.iter().enumerate() {
                    let since = since as u64;
                    let changes = store.changes_since(since);
                    if store.epoch() - since > history {
                        prop_assert!(changes.is_none());
                    } else {
                        let changes = changes.unwrap();
                        prop_assert!(changes.upserted.keys().all(|k| !changes.removed.contains(k)));
                        prop_assert_eq!(&apply(old.clone(), &changes), &current);
                    }
                }
            }
        }
    }
}
