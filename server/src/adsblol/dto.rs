//! ADSB.lol's trace wire format and its conversion into the public types.
//!
//! Traces are readsb "trace JSONs": a header plus positional arrays of 8 to 14
//! elements, in feet, knots and feet per minute, with offsets from a base time.
//! Interpretation happens only in the conversion functions, and nothing here
//! is visible outside `adsblol`.
//!
//! Decoding is tolerant per point: a malformed point is logged and dropped
//! instead of failing the whole trace.

use std::fmt;

use jiff::{SignedDuration, Timestamp, Unit};
use serde::Deserialize;
use serde::de::{self, Deserializer, Expected, IgnoredAny, SeqAccess, Visitor};
use serde_json::Value;

use super::types::{
    AircraftInfo, Altitude, DatabaseFlags, PositionSource, Trace, TracePoint, VerticalRate,
};
use crate::domain::{
    AircraftCategory, Callsign, Heading, Icao24, Latitude, Longitude, Meters, MetersPerSecond,
    Position, Squawk,
};

const METERS_PER_FOOT: f64 = 0.3048;
const METERS_PER_SECOND_PER_KNOT: f64 = 1852.0 / 3600.0;

/// Decodes a `/1/trace/{full,recent}/{hex}` response body.
pub(super) fn decode_trace(body: &[u8]) -> Result<Trace, serde_json::Error> {
    let response: TraceResponse = serde_json::from_slice(body)?;
    let icao24 = response.icao.parse::<Icao24>().map_err(de::Error::custom)?;

    let total = response.trace.len();
    let mut first_error = None;
    let mut carried = Carried::default();
    let mut points = Vec::with_capacity(total);
    for row in response.trace {
        match PointRow::deserialize(row)
            .map_err(|e| e.to_string())
            .and_then(|row| point(response.timestamp, row, &mut carried))
        {
            Ok(point) => points.push(point),
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }
    }
    if let Some(error) = first_error {
        tracing::warn!(
            %icao24,
            dropped = total - points.len(),
            total,
            first_error = %error,
            "dropped malformed points from ADSB.lol trace",
        );
    }

    Ok(Trace {
        icao24,
        aircraft: AircraftInfo {
            registration: non_empty(response.r),
            type_code: non_empty(response.t),
            description: non_empty(response.desc),
            owner_operator: non_empty(response.own_op),
            year: non_empty(response.year),
            flags: database_flags(response.db_flags.unwrap_or(0)),
        },
        points,
    })
}

// ---- Wire format -----------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TraceResponse {
    icao: String,
    r: Option<String>,
    t: Option<String>,
    db_flags: Option<i64>,
    desc: Option<String>,
    own_op: Option<String>,
    year: Option<String>,
    // `version` is documented as an integer ADS-B version but arrives as the
    // readsb build string (`"readsb 3.16.15 05df27d"`); it is not needed.
    /// Unix seconds, with a fractional part.
    timestamp: f64,
    trace: Vec<Value>,
}

/// One trace point. Index order matches the JSON array. Elements from index 9
/// exist only in files written in 2022 and later.
struct PointRow {
    offset: f64,                   // 0, seconds after `timestamp`
    latitude: f64,                 // 1
    longitude: f64,                // 2
    altitude: Option<RawAltitude>, // 3, feet or "ground"
    ground_speed: Option<f64>,     // 4, knots
    track: Option<f64>,            // 5, degrees
    flags: u32,                    // 6
    vertical_rate: Option<f64>,    // 7, feet per minute
    extras: Option<Extras>,        // 8
    source: Option<String>,        // 9
    geometric_altitude: Option<f64>, // 10, feet
                                   // 11-13: geometric rate, IAS, roll; unused.
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RawAltitude {
    Feet(f64),
    Word(String),
}

/// The subset of the readsb aircraft object that a point may carry.
#[derive(Deserialize)]
struct Extras {
    flight: Option<String>,
    squawk: Option<String>,
    category: Option<String>,
}

mod flag {
    pub(super) const STALE: u32 = 1;
    pub(super) const NEW_LEG: u32 = 2;
    pub(super) const GEOMETRIC_VERTICAL_RATE: u32 = 4;
    pub(super) const GEOMETRIC_ALTITUDE: u32 = 8;
}

impl<'de> Deserialize<'de> for PointRow {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_seq(PointRowVisitor)
    }
}

struct PointRowVisitor;

impl<'de> Visitor<'de> for PointRowVisitor {
    type Value = PointRow;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a readsb trace point array of at least 8 elements")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<PointRow, A::Error> {
        let row = PointRow {
            offset: required(&mut seq, 0, &self)?,
            latitude: required(&mut seq, 1, &self)?,
            longitude: required(&mut seq, 2, &self)?,
            altitude: required(&mut seq, 3, &self)?,
            ground_speed: required(&mut seq, 4, &self)?,
            track: required(&mut seq, 5, &self)?,
            flags: required(&mut seq, 6, &self)?,
            vertical_rate: required(&mut seq, 7, &self)?,
            extras: optional(&mut seq)?,
            source: optional(&mut seq)?,
            geometric_altitude: optional(&mut seq)?,
        };
        drain(&mut seq)?;
        Ok(row)
    }
}

/// Reads the next array element, failing if the array ended early.
fn required<'de, A: SeqAccess<'de>, T: Deserialize<'de>>(
    seq: &mut A,
    index: usize,
    expected: &dyn Expected,
) -> Result<T, A::Error> {
    seq.next_element()?
        .ok_or_else(|| de::Error::invalid_length(index, expected))
}

/// Reads the next array element; absent and `null` both give `None`.
fn optional<'de, A: SeqAccess<'de>, T: Deserialize<'de>>(
    seq: &mut A,
) -> Result<Option<T>, A::Error> {
    Ok(seq.next_element::<Option<T>>()?.flatten())
}

/// Skips the remaining elements without shifting indices.
fn drain<'de, A: SeqAccess<'de>>(seq: &mut A) -> Result<(), A::Error> {
    while seq.next_element::<IgnoredAny>()?.is_some() {}
    Ok(())
}

// ---- Conversion ------------------------------------------------------------

/// Values that ADSB.lol reports only on some points.
#[derive(Default)]
struct Carried {
    callsign: Option<Callsign>,
    squawk: Option<Squawk>,
    category: Option<AircraftCategory>,
}

fn point(base: f64, row: PointRow, carried: &mut Carried) -> Result<TracePoint, String> {
    let time = timestamp(base + row.offset)
        .ok_or_else(|| format!("invalid point time {base} + {}", row.offset))?;
    let position = Position {
        latitude: Latitude::from_degrees(row.latitude).map_err(|e| e.to_string())?,
        longitude: Longitude::from_degrees(row.longitude).map_err(|e| e.to_string())?,
    };

    let new_leg = row.flags & flag::NEW_LEG != 0;
    if new_leg {
        carried.callsign = None;
        carried.squawk = None;
    }
    if let Some(extras) = row.extras {
        if let Some(callsign) = extras.flight.as_deref().and_then(Callsign::new) {
            carried.callsign = Some(callsign);
        }
        if let Some(squawk) = extras.squawk.and_then(|s| s.parse().ok()) {
            carried.squawk = Some(squawk);
        }
        if let Some(category) = extras.category.as_deref().and_then(category) {
            carried.category = Some(category);
        }
    }

    Ok(TracePoint {
        time,
        position,
        altitude: row
            .altitude
            .and_then(|a| altitude(a, row.flags & flag::GEOMETRIC_ALTITUDE != 0)),
        geometric_altitude: row.geometric_altitude.map(feet),
        ground_speed: row.ground_speed.map(knots),
        true_track: row.track.and_then(Heading::from_degrees),
        vertical_rate: row.vertical_rate.map(|rate| {
            let rate = feet_per_minute(rate);
            if row.flags & flag::GEOMETRIC_VERTICAL_RATE == 0 {
                VerticalRate::Barometric(rate)
            } else {
                VerticalRate::Geometric(rate)
            }
        }),
        stale: row.flags & flag::STALE != 0,
        new_leg,
        source: row.source.as_deref().map(position_source),
        callsign: carried.callsign.clone(),
        squawk: carried.squawk,
        category: carried.category,
    })
}

fn altitude(raw: RawAltitude, geometric: bool) -> Option<Altitude> {
    match raw {
        RawAltitude::Word(word) if word == "ground" => Some(Altitude::Ground),
        RawAltitude::Word(_) => None,
        RawAltitude::Feet(value) if geometric => Some(Altitude::Geometric(feet(value))),
        RawAltitude::Feet(value) => Some(Altitude::Barometric(feet(value))),
    }
}

fn feet(value: f64) -> Meters {
    Meters(value * METERS_PER_FOOT)
}

fn knots(value: f64) -> MetersPerSecond {
    MetersPerSecond(value * METERS_PER_SECOND_PER_KNOT)
}

fn feet_per_minute(value: f64) -> MetersPerSecond {
    MetersPerSecond(value * METERS_PER_FOOT / 60.0)
}

/// Unix seconds, possibly fractional, to a timestamp. readsb writes times to
/// the millisecond, so the sum of base and offset is rounded to remove
/// floating-point noise.
fn timestamp(seconds: f64) -> Option<Timestamp> {
    let duration = SignedDuration::try_from_secs_f64(seconds).ok()?;
    Timestamp::from_duration(duration)
        .ok()?
        .round(Unit::Millisecond)
        .ok()
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty())
}

fn database_flags(bits: i64) -> DatabaseFlags {
    DatabaseFlags {
        military: bits & 1 != 0,
        interesting: bits & 2 != 0,
        privacy_address: bits & 4 != 0,
        ladd: bits & 8 != 0,
    }
}

/// Groups readsb's source names, such as `adsb_icao` or `tisb_trackfile`.
fn position_source(name: &str) -> PositionSource {
    match name.split('_').next() {
        Some("adsb") => PositionSource::AdsB,
        Some("adsr") => PositionSource::AdsR,
        Some("tisb") => PositionSource::TisB,
        Some("mlat") => PositionSource::Mlat,
        Some("adsc") => PositionSource::AdsC,
        _ => PositionSource::Other,
    }
}

/// ADS-B emitter categories as readsb writes them (`A1` to `C7`). Set `A0`,
/// `B0` and `C0` mean "no information"; reserved codes give `None`.
fn category(code: &str) -> Option<AircraftCategory> {
    use AircraftCategory as C;
    Some(match code {
        "A1" => C::Light,
        "A2" => C::Small,
        "A3" => C::Large,
        "A4" => C::HighVortexLarge,
        "A5" => C::Heavy,
        "A6" => C::HighPerformance,
        "A7" => C::Rotorcraft,
        "B1" => C::Glider,
        "B2" => C::LighterThanAir,
        "B3" => C::Parachutist,
        "B4" => C::Ultralight,
        "B6" => C::Unmanned,
        "B7" => C::Space,
        "C1" => C::EmergencySurfaceVehicle,
        "C2" => C::ServiceSurfaceVehicle,
        "C3" => C::PointObstacle,
        "C4" => C::ClusterObstacle,
        "C5" => C::LineObstacle,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use serde_json::json;

    const TRACE_FIXTURE: &str = include_str!("../../tests/fixtures/adsblol/trace_full.json");

    fn trace(points: &Value) -> Trace {
        let body = json!({ "icao": "ad53ce", "timestamp": 1_797_374_072.968, "trace": points });
        decode(&body)
    }

    fn decode(body: &Value) -> Trace {
        decode_trace(body.to_string().as_bytes()).unwrap()
    }

    /// A 14-element point; tests override individual elements.
    fn row() -> Value {
        json!([
            10.5,
            27.9,
            -82.5,
            3500,
            250.0,
            90.0,
            0,
            1200,
            null,
            "adsb_icao",
            3600,
            null,
            null,
            null
        ])
    }

    fn with(mut row: Value, index: usize, value: Value) -> Value {
        row[index] = value;
        row
    }

    fn close(actual: f64, expected: f64) -> bool {
        (actual - expected).abs() < 1e-9
    }

    #[test]
    fn fixture_decodes_every_well_formed_point() {
        let trace = decode_trace(TRACE_FIXTURE.as_bytes()).unwrap();
        assert_eq!(trace.icao24.to_string(), "ad53ce");
        // 9 rows; one is malformed and dropped.
        assert_eq!(trace.points.len(), 8);
        assert!(trace.points.windows(2).all(|w| w[0].time <= w[1].time));
        assert_eq!(trace.aircraft.registration.as_deref(), Some("N958QS"));
        assert_eq!(trace.aircraft.type_code.as_deref(), Some("C680"));
        assert_eq!(trace.aircraft.flags, DatabaseFlags::default());
    }

    #[test]
    fn fixture_splits_into_two_legs_and_carries_the_callsign() {
        let trace = decode_trace(TRACE_FIXTURE.as_bytes()).unwrap();
        let legs: Vec<_> = trace.legs().collect();
        assert_eq!(legs.iter().map(|l| l.len()).collect::<Vec<_>>(), [5, 3]);

        // The first leg never reported a callsign.
        assert!(legs[0].iter().all(|p| p.callsign.is_none()));
        // The second leg reports it on its first point; the last point has no
        // extras but keeps it.
        let callsigns: Vec<_> = legs[1]
            .iter()
            .map(|p| p.callsign.as_ref().map(Callsign::as_str))
            .collect();
        assert_eq!(callsigns, [Some("EJA958"); 3]);
        assert_eq!(
            legs[1][2].squawk.map(|s| s.to_string()).as_deref(),
            Some("3524")
        );
        assert_eq!(legs[1][2].category, Some(AircraftCategory::Small));
    }

    #[test]
    fn point_units_are_converted_to_si() {
        let point = &trace(&json!([row()])).points[0];
        assert!(
            matches!(point.altitude, Some(Altitude::Barometric(Meters(m))) if close(m, 1066.8))
        );
        assert!(close(point.geometric_altitude.unwrap().0, 1097.28));
        assert!(close(point.ground_speed.unwrap().0, 128.611_111_111_111_1));
        assert!(
            matches!(point.vertical_rate, Some(VerticalRate::Barometric(MetersPerSecond(r))) if close(r, 6.096))
        );
        assert_eq!(point.true_track.unwrap().degrees(), 90.0);
        assert_eq!(point.source, Some(PositionSource::AdsB));
    }

    #[test]
    fn point_time_is_base_plus_fractional_offset() {
        let point = &trace(&json!([row()])).points[0];
        assert_eq!(point.time.as_millisecond(), 1_797_374_083_468);
    }

    #[test]
    fn ground_is_its_own_altitude_not_zero() {
        let point = &trace(&json!([with(row(), 3, json!("ground"))])).points[0];
        assert_eq!(point.altitude, Some(Altitude::Ground));
    }

    #[test]
    fn flags_select_geometric_references_and_mark_stale_points() {
        let point = &trace(&json!([with(row(), 6, json!(1 | 4 | 8))])).points[0];
        assert!(point.stale);
        assert!(!point.new_leg);
        assert!(matches!(point.altitude, Some(Altitude::Geometric(_))));
        assert!(matches!(
            point.vertical_rate,
            Some(VerticalRate::Geometric(_))
        ));
    }

    #[test]
    fn legacy_eight_element_points_decode_without_trailing_fields() {
        let legacy = json!([0.0, 27.9, -82.5, 3500, 250.0, 90.0, 0, 1200]);
        let point = &trace(&json!([legacy])).points[0];
        assert_eq!(point.source, None);
        assert_eq!(point.geometric_altitude, None);
    }

    #[test]
    fn nulls_stay_absent() {
        let mut nulls = row();
        for index in [3, 4, 5, 7, 9, 10] {
            nulls[index] = Value::Null;
        }
        let point = &trace(&json!([nulls])).points[0];
        assert_eq!(point.altitude, None);
        assert_eq!(point.ground_speed, None);
        assert_eq!(point.true_track, None);
        assert_eq!(point.vertical_rate, None);
        assert_eq!(point.source, None);
    }

    #[test]
    fn malformed_points_are_dropped_and_the_rest_kept() {
        let trace = trace(&json!([
            row(),
            [1.0, 2.0],                // too short
            with(row(), 1, json!(91)), // latitude out of range
            with(row(), 0, json!("x")),
            row(),
        ]));
        assert_eq!(trace.points.len(), 2);
    }

    #[test]
    fn a_new_leg_forgets_the_callsign_and_squawk_but_not_the_category() {
        let extras = json!({ "flight": "TST1    ", "squawk": "1200", "category": "A3" });
        let trace = trace(&json!([with(row(), 8, extras), with(row(), 6, json!(2))]));
        let second = &trace.points[1];
        assert!(second.new_leg);
        assert_eq!(second.callsign, None);
        assert_eq!(second.squawk, None);
        assert_eq!(second.category, Some(AircraftCategory::Large));
    }

    #[test]
    fn an_invalid_address_fails_the_whole_trace() {
        let body = json!({ "icao": "~abc12", "timestamp": 0, "trace": [] });
        assert!(decode_trace(body.to_string().as_bytes()).is_err());
    }

    #[test]
    fn database_flags_map_each_bit() {
        let flags = database_flags(1 | 4);
        assert!(flags.military && flags.privacy_address);
        assert!(!flags.interesting && !flags.ladd);
        assert_eq!(
            database_flags(2 | 8),
            DatabaseFlags {
                military: false,
                interesting: true,
                privacy_address: false,
                ladd: true,
            }
        );
    }

    #[test]
    fn source_names_are_grouped_by_prefix() {
        assert_eq!(position_source("adsb_icao_nt"), PositionSource::AdsB);
        assert_eq!(position_source("adsr_icao"), PositionSource::AdsR);
        assert_eq!(position_source("tisb_trackfile"), PositionSource::TisB);
        assert_eq!(position_source("mlat"), PositionSource::Mlat);
        assert_eq!(position_source("adsc"), PositionSource::AdsC);
        assert_eq!(position_source("mode_s"), PositionSource::Other);
    }

    #[test]
    fn category_codes_skip_no_information_and_reserved() {
        assert_eq!(category("A5"), Some(AircraftCategory::Heavy));
        assert_eq!(category("C5"), Some(AircraftCategory::LineObstacle));
        for code in ["A0", "B0", "B5", "C0", "C6", "D1", ""] {
            assert_eq!(category(code), None, "{code}");
        }
    }

    proptest! {
        #[test]
        fn any_eight_to_fourteen_element_point_with_valid_coordinates_decodes(
            len in 8usize..=14,
            lat in -90.0..=90.0f64,
            lon in -180.0..=180.0f64,
            flags in 0u32..16,
        ) {
            let mut point = row();
            point[1] = json!(lat);
            point[2] = json!(lon);
            point[6] = json!(flags);
            point.as_array_mut().unwrap().truncate(len);
            let trace = trace(&json!([point]));
            prop_assert_eq!(trace.points.len(), 1);
            prop_assert_eq!(trace.points[0].new_leg, flags & 2 != 0);
        }

        #[test]
        fn legs_partition_the_points_in_order(marks in proptest::collection::vec(any::<bool>(), 0..30)) {
            let points: Vec<_> = marks.iter().map(|&m| with(row(), 6, json!(if m { 2 } else { 0 }))).collect();
            let trace = trace(&Value::Array(points));
            let legs: Vec<_> = trace.legs().collect();
            prop_assert_eq!(legs.iter().map(|l| l.len()).sum::<usize>(), marks.len());
            prop_assert!(legs.iter().all(|l| !l.is_empty()));
            prop_assert!(legs.iter().skip(1).all(|l| l[0].new_leg));
            prop_assert!(legs.iter().all(|l| l[1..].iter().all(|p| !p.new_leg)));
        }
    }
}
