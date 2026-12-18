//! The live trail: a short, thinned history of each aircraft's live positions.
//!
//! The aircraft store keeps only the last few samples of each aircraft, which
//! is enough to blend between positions but not to draw where an aircraft has
//! been. ADSB.lol's stored trace, which the trace endpoint serves, can be about
//! an hour behind real time. [`Trails`] closes that gap: it keeps the samples
//! the store accepted over the last [`TrailConfig::window`], so the trace
//! endpoint can append them after ADSB.lol's last point. It costs no extra
//! upstream request: the samples come from the OpenSky polls the live service
//! already sends.
//!
//! # Rules
//!
//! - Points are keyed by their position time in whole seconds, strictly
//!   increasing per aircraft. A sample at or before the newest point's second
//!   is ignored.
//! - **Thinning.** The newest point is *provisional*: a new sample replaces it,
//!   so the trail always ends at the newest known position. A sample is
//!   *kept* (the provisional point is then dropped, and the sample stays for
//!   good) when, measured from the last kept point, at least
//!   [`TrailConfig::min_interval`] passed, the track turned by more than
//!   [`TrailConfig::track_change`], the altitude changed by more than
//!   [`TrailConfig::altitude_change`], or the on-ground flag changed. That is
//!   about one point a minute in cruise and more in turns, climbs and descents.
//! - **Window.** Points older than [`TrailConfig::window`] are dropped; an
//!   aircraft whose newest point is older than the window is removed.
//! - **Caps.** Each aircraft keeps at most [`TrailConfig::points_per_aircraft`]
//!   points (the oldest goes first). At most [`TrailConfig::max_aircraft`]
//!   aircraft are kept; above that, those with the oldest newest point go
//!   first.
//!
//! # Memory
//!
//! A [`TrailPoint`] stores its values in fixed point, at the precision of the
//! API's columns (1e-5 degree, 0.1 m, 0.1 m/s, 0.1 degree), in 24 bytes. A
//! trail grows its buffer to at most the per-aircraft cap. With the defaults
//! (128 points, 12 000 aircraft) the worst case is about 12 000 aircraft ×
//! (128 points × 24 B plus about 100 B of map entry and allocation overhead),
//! about 38 MB; in practice most aircraft hold far fewer points.
//!
//! This module is pure logic: no I/O, no async, no locking.

use std::collections::{HashMap, VecDeque};

use jiff::{SignedDuration, Timestamp};

use super::store::Sample;
use crate::domain::{Heading, Icao24, Meters, MetersPerSecond};

/// The settings of [`Trails`]. [`TrailConfig::default`] gives the documented
/// defaults.
#[derive(Debug, Clone, PartialEq)]
pub struct TrailConfig {
    /// How far back a trail reaches. Default 90 min: well over ADSB.lol's
    /// observed delay of about an hour.
    pub window: SignedDuration,
    /// Time since the last kept point after which a sample is kept. Default
    /// 60 s.
    pub min_interval: SignedDuration,
    /// Track change, in degrees, from the last kept point above which a
    /// sample is kept. Default 5°.
    pub track_change: f64,
    /// Altitude change from the last kept point above which a sample is
    /// kept. Default 150 m.
    pub altitude_change: Meters,
    /// Points kept per aircraft, the oldest dropped first. Default 128. A
    /// value below 2 counts as 2.
    pub points_per_aircraft: usize,
    /// Aircraft kept; above that, those with the oldest newest point go
    /// first. Default 12 000. A value of 0 counts as 1.
    pub max_aircraft: usize,
}

impl Default for TrailConfig {
    fn default() -> Self {
        Self {
            window: SignedDuration::from_mins(90),
            min_interval: SignedDuration::from_secs(60),
            track_change: 5.0,
            altitude_change: Meters(150.0),
            points_per_aircraft: 128,
            max_aircraft: 12_000,
        }
    }
}

/// Marks an unknown altitude in [`TrailPoint`].
const NO_ALTITUDE: i32 = i32::MIN;
/// Marks an unknown ground speed or track in [`TrailPoint`].
const NO_U16: u16 = u16::MAX;

/// One live position in a trail, in fixed point (see the module docs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrailPoint {
    /// Position time, Unix whole seconds.
    t: u32,
    /// Latitude in 1e-5 degrees.
    lat: i32,
    /// Longitude in 1e-5 degrees.
    lon: i32,
    /// Geometric altitude, else barometric, in decimetres; [`NO_ALTITUDE`] if
    /// unknown.
    alt: i32,
    /// Ground speed in decimetres per second; [`NO_U16`] if unknown.
    gs: u16,
    /// Track in tenths of a degree, `0..3600`; [`NO_U16`] if unknown.
    trk: u16,
    on_ground: bool,
}

impl TrailPoint {
    /// The point for `sample`, rounded to the API's precision. `None` if the
    /// position time is before 1970 or after 2106.
    #[must_use]
    pub fn from_sample(sample: &Sample) -> Option<Self> {
        let t = u32::try_from(sample.time.as_second()).ok()?;
        let alt = sample
            .geometric_altitude
            .or(sample.barometric_altitude)
            .and_then(|m| fixed::<i32>(m.0, 10.0))
            .filter(|&a| a != NO_ALTITUDE)
            .unwrap_or(NO_ALTITUDE);
        let gs = sample
            .ground_speed
            .and_then(|s| fixed::<u16>(s.0, 10.0))
            .filter(|&s| s != NO_U16)
            .unwrap_or(NO_U16);
        let trk = sample
            .true_track
            .and_then(|h| fixed::<u16>(h.degrees(), 10.0))
            .map_or(NO_U16, |tenths| if tenths >= 3600 { 0 } else { tenths });
        Some(Self {
            t,
            lat: fixed(sample.position.latitude.degrees(), 1e5)?,
            lon: fixed(sample.position.longitude.degrees(), 1e5)?,
            alt,
            gs,
            trk,
            on_ground: sample.on_ground,
        })
    }

    /// Position time, Unix whole seconds.
    #[must_use]
    pub fn time_second(&self) -> i64 {
        i64::from(self.t)
    }

    /// Latitude in degrees, rounded to 1e-5.
    #[must_use]
    pub fn latitude(&self) -> f64 {
        f64::from(self.lat) / 1e5
    }

    /// Longitude in degrees, rounded to 1e-5.
    #[must_use]
    pub fn longitude(&self) -> f64 {
        f64::from(self.lon) / 1e5
    }

    /// Geometric altitude if known, else barometric, rounded to 0.1 m. Kept
    /// on the ground too: callers decide whether to show it.
    #[must_use]
    pub fn altitude(&self) -> Option<Meters> {
        (self.alt != NO_ALTITUDE).then(|| Meters(f64::from(self.alt) / 10.0))
    }

    /// Ground speed, rounded to 0.1 m/s.
    #[must_use]
    pub fn ground_speed(&self) -> Option<MetersPerSecond> {
        (self.gs != NO_U16).then(|| MetersPerSecond(f64::from(self.gs) / 10.0))
    }

    /// Track, rounded to 0.1 degree, in `[0, 360)`.
    #[must_use]
    pub fn true_track(&self) -> Option<Heading> {
        (self.trk != NO_U16)
            .then(|| Heading::from_degrees(f64::from(self.trk) / 10.0))
            .flatten()
    }

    /// Whether the aircraft reported being on the ground.
    #[must_use]
    pub const fn on_ground(&self) -> bool {
        self.on_ground
    }
}

/// `value * scale`, rounded, if it is finite and fits `T`.
fn fixed<T: TryFrom<i64>>(value: f64, scale: f64) -> Option<T> {
    let scaled = (value * scale).round();
    // The range check makes the cast exact.
    #[allow(clippy::cast_possible_truncation)]
    let whole = (scaled.is_finite() && scaled.abs() < 9.0e15).then_some(scaled as i64)?;
    T::try_from(whole).ok()
}

/// One aircraft's trail.
#[derive(Debug, Clone, Default)]
struct Trail {
    /// Oldest first, strictly increasing in time.
    points: VecDeque<TrailPoint>,
    /// Whether the newest point is provisional (see the module docs). Only
    /// true when an older, kept point exists.
    provisional: bool,
}

impl Trail {
    fn record(&mut self, point: TrailPoint, config: &TrailConfig, cap: usize) {
        let Some(&newest) = self.points.back() else {
            self.push(point, cap);
            return;
        };
        if point.t <= newest.t {
            return;
        }
        let anchor = if self.provisional {
            self.points[self.points.len() - 2]
        } else {
            newest
        };
        let keep = significant(&anchor, &point, config);
        if self.provisional {
            // Replace the provisional point: either by a kept point, or by a
            // newer provisional one.
            *self.points.back_mut().expect("checked above") = point;
            self.provisional = !keep;
        } else {
            self.push(point, cap);
            self.provisional = !keep;
        }
    }

    /// Appends `point`, dropping the oldest at the cap. Grows the buffer to
    /// at most `cap`, so a full trail does not hold twice the memory.
    fn push(&mut self, point: TrailPoint, cap: usize) {
        if self.points.len() >= cap {
            self.points.pop_front();
        }
        if self.points.len() == self.points.capacity() {
            let grow = self.points.len().max(4).min(cap - self.points.len());
            self.points.reserve_exact(grow);
        }
        self.points.push_back(point);
        self.settle();
    }

    /// Drops points before `oldest` (Unix seconds).
    fn expire(&mut self, oldest: i64) {
        while self
            .points
            .front()
            .is_some_and(|p| p.time_second() < oldest)
        {
            self.points.pop_front();
        }
        self.settle();
    }

    /// A lone point is never provisional: it is its own anchor.
    fn settle(&mut self) {
        if self.points.len() < 2 {
            self.provisional = false;
        }
    }

    fn newest_second(&self) -> i64 {
        self.points.back().map_or(i64::MIN, TrailPoint::time_second)
    }
}

/// Whether `point` differs enough from the last kept point `anchor` to be
/// kept. See the module docs.
fn significant(anchor: &TrailPoint, point: &TrailPoint, config: &TrailConfig) -> bool {
    let elapsed = point.time_second() - anchor.time_second();
    if elapsed >= config.min_interval.as_secs() || anchor.on_ground != point.on_ground {
        return true;
    }
    let turned = match (anchor.true_track(), point.true_track()) {
        (Some(a), Some(b)) => {
            let diff = (a.degrees() - b.degrees()).abs();
            diff.min(360.0 - diff) > config.track_change
        }
        _ => false,
    };
    let climbed = match (anchor.altitude(), point.altitude()) {
        (Some(a), Some(b)) => (a.0 - b.0).abs() > config.altitude_change.0,
        _ => false,
    };
    turned || climbed
}

/// The live trails of all aircraft. See the module docs.
#[derive(Debug, Clone, Default)]
pub struct Trails {
    config: TrailConfig,
    trails: HashMap<Icao24, Trail>,
}

impl Trails {
    /// No trails yet.
    #[must_use]
    pub fn new(config: TrailConfig) -> Self {
        Self {
            config,
            trails: HashMap::new(),
        }
    }

    /// The settings in use.
    #[must_use]
    pub const fn config(&self) -> &TrailConfig {
        &self.config
    }

    /// The number of aircraft with a trail.
    #[must_use]
    pub fn len(&self) -> usize {
        self.trails.len()
    }

    /// Whether no aircraft has a trail.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.trails.is_empty()
    }

    /// Adds the samples of one ingest, then drops what fell out of the
    /// window before `now` and applies the aircraft cap.
    pub fn record<'a>(
        &mut self,
        samples: impl IntoIterator<Item = (Icao24, &'a Sample)>,
        now: Timestamp,
    ) {
        let cap = self.config.points_per_aircraft.max(2);
        for (icao24, sample) in samples {
            if let Some(point) = TrailPoint::from_sample(sample) {
                self.trails
                    .entry(icao24)
                    .or_default()
                    .record(point, &self.config, cap);
            }
        }
        self.expire(now);
        self.evict();
    }

    /// The trail of `icao24` strictly after `after`, oldest first.
    #[must_use]
    pub fn after(&self, icao24: Icao24, after: Timestamp) -> Vec<TrailPoint> {
        let Some(trail) = self.trails.get(&icao24) else {
            return Vec::new();
        };
        let after_s = after.as_second();
        // A fractional `after` excludes its own whole second too.
        let start = trail.points.partition_point(|p| p.time_second() <= after_s);
        trail.points.range(start..).copied().collect()
    }

    fn expire(&mut self, now: Timestamp) {
        let oldest = (now - self.config.window).as_second();
        self.trails.retain(|_, trail| {
            trail.expire(oldest);
            !trail.points.is_empty()
        });
    }

    /// Drops the aircraft with the oldest newest point above the cap.
    fn evict(&mut self) {
        let max = self.config.max_aircraft.max(1);
        let excess = self.trails.len().saturating_sub(max);
        if excess == 0 {
            return;
        }
        let mut by_age: Vec<(i64, Icao24)> = self
            .trails
            .iter()
            .map(|(&icao24, trail)| (trail.newest_second(), icao24))
            .collect();
        by_age.select_nth_unstable(excess - 1);
        for (_, icao24) in &by_age[..excess] {
            self.trails.remove(icao24);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{Latitude, Longitude, Position};

    fn icao(value: u32) -> Icao24 {
        Icao24::new(value).unwrap()
    }

    fn at(s: i64) -> Timestamp {
        Timestamp::from_second(s).unwrap()
    }

    /// A cruising sample at `t` seconds, heading 90°, at 10 000 m.
    fn sample(t: i64) -> Sample {
        Sample {
            time: at(t),
            position: Position {
                latitude: Latitude::from_degrees(50.0).unwrap(),
                longitude: Longitude::from_degrees(
                    8.0 + 0.001 * f64::from(i32::try_from(t - T0).unwrap()),
                )
                .unwrap(),
            },
            barometric_altitude: Some(Meters(10_000.0)),
            geometric_altitude: None,
            on_ground: false,
            ground_speed: Some(MetersPerSecond(230.0)),
            true_track: Heading::from_degrees(90.0),
            vertical_rate: None,
        }
    }

    fn times(trails: &Trails, icao24: Icao24) -> Vec<i64> {
        trails
            .after(icao24, Timestamp::MIN)
            .iter()
            .map(TrailPoint::time_second)
            .collect()
    }

    /// Records each sample in its own ingest, at its own time.
    fn feed(trails: &mut Trails, icao24: Icao24, samples: &[Sample]) {
        for s in samples {
            trails.record([(icao24, s)], s.time);
        }
    }

    const T0: i64 = 1_800_000_000;

    #[test]
    fn a_point_is_24_bytes() {
        assert_eq!(size_of::<TrailPoint>(), 24);
    }

    #[test]
    fn a_point_keeps_the_api_precision() {
        let mut s = sample(T0);
        s.position.latitude = Latitude::from_degrees(-33.946_116).unwrap();
        s.geometric_altitude = Some(Meters(11_308.08));
        s.ground_speed = Some(MetersPerSecond(128.611));
        s.true_track = Heading::from_degrees(359.97);
        let p = TrailPoint::from_sample(&s).unwrap();
        assert_eq!(p.time_second(), T0);
        assert!((p.latitude() - -33.946_12).abs() < 1e-9);
        // Geometric wins over barometric.
        assert_eq!(p.altitude(), Some(Meters(11_308.1)));
        assert_eq!(p.ground_speed(), Some(MetersPerSecond(128.6)));
        // A track that rounds to 360 is 0.
        assert_eq!(p.true_track().map(Heading::degrees), Some(0.0));
        s.barometric_altitude = None;
        s.geometric_altitude = None;
        s.ground_speed = Some(MetersPerSecond(-1.0));
        s.true_track = None;
        let p = TrailPoint::from_sample(&s).unwrap();
        assert_eq!(p.altitude(), None);
        assert_eq!(p.ground_speed(), None);
        assert_eq!(p.true_track(), None);
    }

    #[test]
    fn steady_flight_keeps_about_one_point_a_minute_and_a_current_tail() {
        let mut trails = Trails::default();
        let a = icao(1);
        let samples: Vec<Sample> = (0..=30).map(|i| sample(T0 + i * 10)).collect();
        feed(&mut trails, a, &samples);
        // Kept every 60 s, plus the provisional newest point.
        assert_eq!(
            times(&trails, a),
            [T0, T0 + 60, T0 + 120, T0 + 180, T0 + 240, T0 + 300]
        );
        trails.record([(a, &sample(T0 + 310))], at(T0 + 310));
        assert_eq!(times(&trails, a).last(), Some(&(T0 + 310)));
        assert_eq!(times(&trails, a).len(), 7);
    }

    #[test]
    fn turns_climbs_and_touchdowns_keep_extra_points() {
        let mut trails = Trails::default();
        let a = icao(1);
        let mut turn = sample(T0 + 10);
        turn.true_track = Heading::from_degrees(96.0);
        let mut small_turn = sample(T0 + 20);
        small_turn.true_track = Heading::from_degrees(100.0);
        let mut climb = sample(T0 + 30);
        climb.true_track = Heading::from_degrees(100.0);
        climb.barometric_altitude = Some(Meters(10_151.0));
        let mut ground = climb.clone();
        ground.time = at(T0 + 40);
        ground.on_ground = true;
        let mut wrap = sample(T0 + 50);
        wrap.on_ground = true;
        wrap.barometric_altitude = climb.barometric_altitude;
        wrap.true_track = Heading::from_degrees(97.0);
        feed(
            &mut trails,
            a,
            &[sample(T0), turn, small_turn, climb, ground, wrap],
        );
        // 96° is a 6° turn: kept. 100° is 4° from it: provisional, replaced
        // by the climb (151 m): kept. Touchdown: kept. 97° (3°): provisional.
        assert_eq!(times(&trails, a), [T0, T0 + 10, T0 + 30, T0 + 40, T0 + 50]);
    }

    #[test]
    fn the_track_change_wraps_around_north() {
        let config = TrailConfig::default();
        let mut a = TrailPoint::from_sample(&sample(T0)).unwrap();
        let mut b = TrailPoint::from_sample(&sample(T0 + 1)).unwrap();
        a.trk = 3580; // 358°
        b.trk = 20; // 2°: 4° apart
        assert!(!significant(&a, &b, &config));
        b.trk = 40; // 4°: 6° apart
        assert!(significant(&a, &b, &config));
    }

    #[test]
    fn old_and_same_second_samples_are_ignored() {
        let mut trails = Trails::default();
        let a = icao(1);
        feed(&mut trails, a, &[sample(T0 + 100)]);
        let mut same_second = sample(T0 + 100);
        same_second.time = at(T0 + 100) + SignedDuration::from_millis(500);
        trails.record([(a, &same_second), (a, &sample(T0 + 50))], at(T0 + 101));
        assert_eq!(times(&trails, a), [T0 + 100]);
    }

    #[test]
    fn after_is_strict() {
        let mut trails = Trails::default();
        let a = icao(1);
        let samples: Vec<Sample> = (0..4).map(|i| sample(T0 + i * 60)).collect();
        feed(&mut trails, a, &samples);
        let after = |t: Timestamp| -> Vec<i64> {
            trails
                .after(a, t)
                .iter()
                .map(TrailPoint::time_second)
                .collect()
        };
        assert_eq!(after(at(T0 + 60)), [T0 + 120, T0 + 180]);
        assert_eq!(
            after(at(T0 + 60) + SignedDuration::from_millis(500)),
            [T0 + 120, T0 + 180]
        );
        assert_eq!(after(at(T0 + 180)), Vec::<i64>::new());
        assert_eq!(trails.after(icao(2), Timestamp::MIN), []);
    }

    #[test]
    fn points_expire_after_the_window_and_then_the_aircraft() {
        let mut trails = Trails::default();
        let (a, b) = (icao(1), icao(2));
        let samples: Vec<Sample> = (0..=10).map(|i| sample(T0 + i * 60)).collect();
        feed(&mut trails, a, &samples);
        trails.record([(b, &sample(T0 + 5000))], at(T0 + 5000));
        // 90 min = 5400 s: at T0 + 5700 everything before T0 + 300 is gone.
        trails.record(std::iter::empty(), at(T0 + 5700));
        assert_eq!(times(&trails, a).first(), Some(&(T0 + 300)));
        trails.record(std::iter::empty(), at(T0 + 600 + 5401));
        assert_eq!(times(&trails, a), [0_i64; 0]);
        assert_eq!(trails.len(), 1);
        assert_eq!(times(&trails, b), [T0 + 5000]);
    }

    #[test]
    fn a_trail_keeps_at_most_its_cap_and_its_buffer_stays_within_it() {
        let config = TrailConfig {
            points_per_aircraft: 5,
            ..TrailConfig::default()
        };
        let mut trails = Trails::new(config);
        let a = icao(1);
        let samples: Vec<Sample> = (0..20).map(|i| sample(T0 + i * 60)).collect();
        feed(&mut trails, a, &samples);
        assert_eq!(
            times(&trails, a),
            [T0 + 900, T0 + 960, T0 + 1020, T0 + 1080, T0 + 1140]
        );
        assert!(trails.trails[&a].points.capacity() <= 8);

        let mut big = Trails::default();
        let samples: Vec<Sample> = (0..400).map(|i| sample(T0 + i * 60)).collect();
        feed(&mut big, a, &samples);
        let trail = &big.trails[&a];
        assert_eq!(trail.points.len(), 90 + 1);
        assert!(
            trail.points.capacity() <= 128,
            "{}",
            trail.points.capacity()
        );
    }

    #[test]
    fn the_cap_holds_with_a_provisional_tail() {
        let config = TrailConfig {
            points_per_aircraft: 2,
            ..TrailConfig::default()
        };
        let mut trails = Trails::new(config);
        let a = icao(1);
        let samples: Vec<Sample> = (0..10).map(|i| sample(T0 + i * 10)).collect();
        feed(&mut trails, a, &samples);
        assert_eq!(times(&trails, a), [T0 + 60, T0 + 90]);
    }

    #[test]
    fn above_the_aircraft_cap_the_least_recently_updated_go_first() {
        let config = TrailConfig {
            max_aircraft: 2,
            ..TrailConfig::default()
        };
        let mut trails = Trails::new(config);
        let (a, b, c) = (icao(1), icao(2), icao(3));
        trails.record([(a, &sample(T0)), (b, &sample(T0 + 10))], at(T0 + 10));
        trails.record([(a, &sample(T0 + 20))], at(T0 + 20));
        trails.record([(c, &sample(T0 + 30))], at(T0 + 30));
        assert_eq!(trails.len(), 2);
        assert_eq!(times(&trails, a), [T0, T0 + 20]);
        assert_eq!(times(&trails, b), [0_i64; 0]);
        assert_eq!(times(&trails, c), [T0 + 30]);
    }

    #[test]
    fn the_defaults_are_documented() {
        let config = TrailConfig::default();
        assert_eq!(config.window, SignedDuration::from_mins(90));
        assert_eq!(config.min_interval, SignedDuration::from_secs(60));
        assert!((config.track_change - 5.0).abs() < f64::EPSILON);
        assert_eq!(config.altitude_change, Meters(150.0));
        assert_eq!(config.points_per_aircraft, 128);
        assert_eq!(config.max_aircraft, 12_000);
    }
}
