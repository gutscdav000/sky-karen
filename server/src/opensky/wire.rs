//! OpenSky's wire format and its conversion into the public types.
//!
//! The DTOs mirror the JSON as sent: positional arrays, space-padded callsigns,
//! longitude before latitude, raw integer codes. Interpretation happens only in
//! the conversion functions, and nothing here is visible outside `opensky`.
//!
//! Decoding is tolerant per row: a malformed state vector or waypoint is logged
//! and dropped instead of failing the whole response.

use std::fmt;

use jiff::{SignedDuration, Timestamp};
use serde::Deserialize;
use serde::de::{self, Deserializer, Expected, IgnoredAny, SeqAccess, Visitor};
use serde_json::Value;

use crate::domain::{
    AircraftCategory, AircraftState, Callsign, Heading, Icao24, Latitude, Longitude, Meters,
    MetersPerSecond, Position, PositionSource, Snapshot, Track, Waypoint,
};

/// Decodes a `/states/all` response body.
pub(super) fn decode_snapshot(body: &[u8]) -> Result<Snapshot, serde_json::Error> {
    let response: StatesResponse = serde_json::from_slice(body)?;
    let time = timestamp(response.time)
        .ok_or_else(|| de::Error::custom(format!("invalid snapshot time {}", response.time)))?;
    let states = convert_rows(response.states.unwrap_or_default(), "state vector", |row| {
        aircraft_state(StateRow::deserialize(row).map_err(|e| e.to_string())?)
    });
    Ok(Snapshot { time, states })
}

/// Decodes a `/tracks/all` response body. A `null` body means no track.
pub(super) fn decode_track(body: &[u8]) -> Result<Option<Track>, serde_json::Error> {
    let Some(response) = serde_json::from_slice::<Option<TrackResponse>>(body)? else {
        return Ok(None);
    };
    let icao24 = response
        .icao24
        .parse::<Icao24>()
        .map_err(de::Error::custom)?;
    let started_at = timestamp(response.start_time)
        .ok_or_else(|| de::Error::custom("invalid track start time"))?;
    let ended_at =
        timestamp(response.end_time).ok_or_else(|| de::Error::custom("invalid track end time"))?;
    let waypoints = convert_rows(response.path, "waypoint", |row| {
        waypoint(WaypointRow::deserialize(row).map_err(|e| e.to_string())?)
    });
    Ok(Some(Track {
        icao24,
        callsign: response.callsign.as_deref().and_then(Callsign::new),
        started_at,
        ended_at,
        waypoints,
    }))
}

// ---- Wire format -----------------------------------------------------------

#[derive(Deserialize)]
struct StatesResponse {
    time: f64,
    states: Option<Vec<Value>>,
}

/// One `/states/all` row. Index order matches the JSON array.
struct StateRow {
    icao24: String,             // 0
    callsign: Option<String>,   // 1
    origin_country: String,     // 2
    time_position: Option<f64>, // 3
    last_contact: f64,          // 4
    longitude: Option<f64>,     // 5
    latitude: Option<f64>,      // 6
    baro_altitude: Option<f64>, // 7
    on_ground: bool,            // 8
    velocity: Option<f64>,      // 9
    true_track: Option<f64>,    // 10
    vertical_rate: Option<f64>, // 11
    // 12: sensors, only populated for a receiver-serial filter we never send.
    geo_altitude: Option<f64>, // 13
    squawk: Option<String>,    // 14
    spi: bool,                 // 15
    position_source: i64,      // 16
    category: Option<i64>,     // 17, only with `extended=1`
}

impl<'de> Deserialize<'de> for StateRow {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_seq(StateRowVisitor)
    }
}

struct StateRowVisitor;

impl<'de> Visitor<'de> for StateRowVisitor {
    type Value = StateRow;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("an OpenSky state vector array of at least 17 elements")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<StateRow, A::Error> {
        let row = StateRow {
            icao24: required(&mut seq, 0, &self)?,
            callsign: required(&mut seq, 1, &self)?,
            origin_country: required(&mut seq, 2, &self)?,
            time_position: required(&mut seq, 3, &self)?,
            last_contact: required(&mut seq, 4, &self)?,
            longitude: required(&mut seq, 5, &self)?,
            latitude: required(&mut seq, 6, &self)?,
            baro_altitude: required(&mut seq, 7, &self)?,
            on_ground: required(&mut seq, 8, &self)?,
            velocity: required(&mut seq, 9, &self)?,
            true_track: required(&mut seq, 10, &self)?,
            vertical_rate: required(&mut seq, 11, &self)?,
            geo_altitude: {
                required::<_, IgnoredAny>(&mut seq, 12, &self)?;
                required(&mut seq, 13, &self)?
            },
            squawk: required(&mut seq, 14, &self)?,
            spi: required(&mut seq, 15, &self)?,
            position_source: required(&mut seq, 16, &self)?,
            category: seq.next_element::<Option<i64>>()?.flatten(),
        };
        drain(&mut seq)?;
        Ok(row)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrackResponse {
    icao24: String,
    // The docs spell it `calllsign`; responses use `callsign`.
    #[serde(alias = "calllsign")]
    callsign: Option<String>,
    start_time: f64,
    end_time: f64,
    path: Vec<Value>,
}

/// One `/tracks/all` waypoint. Index order matches the JSON array.
#[derive(Clone, Copy)]
struct WaypointRow {
    time: f64,                  // 0
    latitude: Option<f64>,      // 1
    longitude: Option<f64>,     // 2
    baro_altitude: Option<f64>, // 3
    true_track: Option<f64>,    // 4
    on_ground: bool,            // 5
}

impl<'de> Deserialize<'de> for WaypointRow {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_seq(WaypointRowVisitor)
    }
}

struct WaypointRowVisitor;

impl<'de> Visitor<'de> for WaypointRowVisitor {
    type Value = WaypointRow;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("an OpenSky waypoint array of at least 6 elements")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<WaypointRow, A::Error> {
        let row = WaypointRow {
            time: required(&mut seq, 0, &self)?,
            latitude: required(&mut seq, 1, &self)?,
            longitude: required(&mut seq, 2, &self)?,
            baro_altitude: required(&mut seq, 3, &self)?,
            true_track: required(&mut seq, 4, &self)?,
            on_ground: required(&mut seq, 5, &self)?,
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

/// Skips trailing elements OpenSky may add in future, without shifting indices.
fn drain<'de, A: SeqAccess<'de>>(seq: &mut A) -> Result<(), A::Error> {
    while seq.next_element::<IgnoredAny>()?.is_some() {}
    Ok(())
}

// ---- Conversion ------------------------------------------------------------

fn convert_rows<T>(
    rows: Vec<Value>,
    kind: &'static str,
    convert: impl Fn(Value) -> Result<T, String>,
) -> Vec<T> {
    let total = rows.len();
    let mut first_error = None;
    let converted: Vec<T> = rows
        .into_iter()
        .filter_map(|row| {
            convert(row)
                .map_err(|e| {
                    first_error.get_or_insert(e);
                })
                .ok()
        })
        .collect();
    if let Some(error) = first_error {
        tracing::warn!(
            kind,
            dropped = total - converted.len(),
            total,
            first_error = %error,
            "dropped malformed rows from OpenSky response",
        );
    }
    converted
}

fn aircraft_state(row: StateRow) -> Result<AircraftState, String> {
    Ok(AircraftState {
        icao24: row.icao24.parse::<Icao24>().map_err(|e| e.to_string())?,
        callsign: row.callsign.as_deref().and_then(Callsign::new),
        origin_country: Some(row.origin_country).filter(|country| !country.is_empty()),
        last_position_at: row.time_position.and_then(timestamp),
        last_contact_at: timestamp(row.last_contact)
            .ok_or_else(|| format!("invalid last_contact {}", row.last_contact))?,
        position: position(row.latitude, row.longitude),
        barometric_altitude: row.baro_altitude.map(Meters),
        geometric_altitude: row.geo_altitude.map(Meters),
        on_ground: row.on_ground,
        ground_speed: row.velocity.map(MetersPerSecond),
        true_track: row.true_track.and_then(Heading::from_degrees),
        vertical_rate: row.vertical_rate.map(MetersPerSecond),
        squawk: row.squawk.and_then(|s| s.parse().ok()),
        special_purpose_indicator: row.spi,
        position_source: position_source(row.position_source),
        category: row.category.and_then(category),
    })
}

fn waypoint(row: WaypointRow) -> Result<Waypoint, String> {
    Ok(Waypoint {
        time: timestamp(row.time).ok_or_else(|| format!("invalid waypoint time {}", row.time))?,
        position: position(row.latitude, row.longitude),
        barometric_altitude: row.baro_altitude.map(Meters),
        true_track: row.true_track.and_then(Heading::from_degrees),
        on_ground: row.on_ground,
    })
}

/// Unix seconds to a timestamp. OpenSky usually sends integers but sometimes
/// floats (for example `1797365725.0`), so every time field is read as `f64`.
fn timestamp(seconds: f64) -> Option<Timestamp> {
    let duration = SignedDuration::try_from_secs_f64(seconds).ok()?;
    Timestamp::from_duration(duration).ok()
}

/// Both coordinates, valid, or no position at all.
fn position(latitude: Option<f64>, longitude: Option<f64>) -> Option<Position> {
    Some(Position {
        latitude: Latitude::from_degrees(latitude?).ok()?,
        longitude: Longitude::from_degrees(longitude?).ok()?,
    })
}

fn position_source(code: i64) -> Option<PositionSource> {
    match code {
        0 => Some(PositionSource::AdsB),
        1 => Some(PositionSource::Asterix),
        2 => Some(PositionSource::Mlat),
        3 => Some(PositionSource::Flarm),
        _ => None,
    }
}

/// OpenSky's category codes. 0 and 1 mean "no information"; 13 is reserved.
fn category(code: i64) -> Option<AircraftCategory> {
    use AircraftCategory as C;
    Some(match code {
        2 => C::Light,
        3 => C::Small,
        4 => C::Large,
        5 => C::HighVortexLarge,
        6 => C::Heavy,
        7 => C::HighPerformance,
        8 => C::Rotorcraft,
        9 => C::Glider,
        10 => C::LighterThanAir,
        11 => C::Parachutist,
        12 => C::Ultralight,
        14 => C::Unmanned,
        15 => C::Space,
        16 => C::EmergencySurfaceVehicle,
        17 => C::ServiceSurfaceVehicle,
        18 => C::PointObstacle,
        19 => C::ClusterObstacle,
        20 => C::LineObstacle,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use serde_json::json;

    const STATES_FIXTURE: &str = include_str!("../../tests/fixtures/opensky/states_region.json");
    const TRACK_FIXTURE: &str = include_str!("../../tests/fixtures/opensky/track_live.json");

    /// A valid 18-column row; tests override individual columns.
    fn row() -> Value {
        json!([
            "abc123",
            "TST101  ",
            "United States",
            1_797_369_736,
            1_797_369_736,
            -73.7308,
            40.5486,
            1005.84,
            false,
            89.54,
            114.8,
            0,
            null,
            876.3,
            "4254",
            false,
            0,
            6
        ])
    }

    fn with(mut row: Value, index: usize, value: Value) -> Value {
        row[index] = value;
        row
    }

    fn snapshot_of(rows: &[Value]) -> Snapshot {
        let body = json!({ "time": 1_797_369_736, "states": rows }).to_string();
        decode_snapshot(body.as_bytes()).unwrap()
    }

    #[test]
    fn real_states_response_decodes_with_coordinates_in_the_right_order() {
        let snapshot = decode_snapshot(STATES_FIXTURE.as_bytes()).unwrap();
        assert_eq!(snapshot.time.as_second(), 1_797_369_736);
        assert_eq!(snapshot.states.len(), 3);

        let airborne = &snapshot.states[0];
        assert_eq!(airborne.icao24.to_string(), "abc123");
        assert_eq!(airborne.callsign.as_ref().unwrap().as_str(), "TST101");
        let position = airborne.position.unwrap();
        assert!((position.latitude.degrees() - 40.5486).abs() < f64::EPSILON);
        assert!((position.longitude.degrees() - -73.7308).abs() < f64::EPSILON);
        assert_eq!(airborne.barometric_altitude, Some(Meters(1005.84)));
        assert_eq!(airborne.geometric_altitude, Some(Meters(876.3)));
        assert_eq!(airborne.squawk.unwrap().to_string(), "4254");
        assert_eq!(airborne.position_source, Some(PositionSource::AdsB));
        assert_eq!(airborne.category, None, "code 0 means no information");

        let grounded = &snapshot.states[1];
        assert!(grounded.on_ground);
        assert_ne!(grounded.last_position_at, Some(grounded.last_contact_at));
        assert_eq!(snapshot.states[2].squawk, None);
    }

    #[test]
    fn real_track_response_decodes() {
        let track = decode_track(TRACK_FIXTURE.as_bytes()).unwrap().unwrap();
        assert_eq!(track.icao24.to_string(), "abc123");
        assert_eq!(track.callsign.unwrap().as_str(), "TST101");
        assert_eq!(track.waypoints.len(), 3);
        let first = &track.waypoints[0];
        assert!((first.position.unwrap().latitude.degrees() - 40.2178).abs() < f64::EPSILON);
        assert_eq!(first.barometric_altitude, Some(Meters(304.0)));
    }

    #[test]
    fn track_callsign_accepts_the_documented_misspelling() {
        let body = json!({
            "icao24": "abc123", "calllsign": "TST101  ",
            "startTime": 1, "endTime": 2, "path": []
        });
        let track = decode_track(body.to_string().as_bytes()).unwrap().unwrap();
        assert_eq!(track.callsign.unwrap().as_str(), "TST101");
    }

    #[test]
    fn times_may_arrive_as_floats() {
        let body = json!({
            "icao24": "abc123", "callsign": null,
            "startTime": 1_797_365_725.0, "endTime": 1_797_369_744,
            "path": [[1_797_365_725.0, 40.0, -74.0, 300.0, 90.0, false]]
        });
        let track = decode_track(body.to_string().as_bytes()).unwrap().unwrap();
        assert_eq!(track.started_at.as_second(), 1_797_365_725);
        assert_eq!(track.waypoints.len(), 1);

        let snapshot = snapshot_of(&[with(
            with(row(), 3, json!(1_797_369_736.0)),
            4,
            json!(1_797_369_736.0),
        )]);
        assert_eq!(
            snapshot.states[0].last_contact_at.as_second(),
            1_797_369_736
        );
    }

    #[test]
    fn null_track_body_means_no_track() {
        assert_eq!(decode_track(b"null").unwrap(), None);
    }

    #[test]
    fn null_states_means_no_aircraft() {
        let snapshot = decode_snapshot(br#"{"time":1797369736,"states":null}"#).unwrap();
        assert_eq!(snapshot.states, []);
    }

    #[test]
    fn rows_without_category_and_rows_with_extra_columns_both_decode() {
        let mut short = row();
        short.as_array_mut().unwrap().truncate(17);
        let mut long = row();
        long.as_array_mut()
            .unwrap()
            .extend([json!("future"), json!(42)]);

        let snapshot = snapshot_of(&[short, long]);
        assert_eq!(snapshot.states.len(), 2);
        assert_eq!(snapshot.states[0].category, None);
        assert_eq!(snapshot.states[1].category, Some(AircraftCategory::Heavy));
    }

    #[test]
    fn malformed_rows_are_dropped_without_losing_the_rest() {
        let snapshot = snapshot_of(&[
            row(),
            with(row(), 0, json!("not-hex")),
            with(row(), 4, json!("not a time")),
            json!(["too", "short"]),
        ]);
        assert_eq!(snapshot.states.len(), 1);
    }

    #[test]
    fn blank_callsign_is_absent() {
        let snapshot = snapshot_of(&[with(row(), 1, json!("        "))]);
        assert_eq!(snapshot.states[0].callsign, None);
    }

    #[test]
    fn empty_origin_country_is_absent() {
        let snapshot = snapshot_of(&[row(), with(row(), 2, json!(""))]);
        assert_eq!(
            snapshot.states[0].origin_country.as_deref(),
            Some("United States")
        );
        assert_eq!(snapshot.states[1].origin_country, None);
    }

    #[test]
    fn every_documented_code_maps_to_its_meaning() {
        use AircraftCategory as C;
        let categories = [
            (0, None),
            (1, None),
            (2, Some(C::Light)),
            (3, Some(C::Small)),
            (4, Some(C::Large)),
            (5, Some(C::HighVortexLarge)),
            (6, Some(C::Heavy)),
            (7, Some(C::HighPerformance)),
            (8, Some(C::Rotorcraft)),
            (9, Some(C::Glider)),
            (10, Some(C::LighterThanAir)),
            (11, Some(C::Parachutist)),
            (12, Some(C::Ultralight)),
            (13, None),
            (14, Some(C::Unmanned)),
            (15, Some(C::Space)),
            (16, Some(C::EmergencySurfaceVehicle)),
            (17, Some(C::ServiceSurfaceVehicle)),
            (18, Some(C::PointObstacle)),
            (19, Some(C::ClusterObstacle)),
            (20, Some(C::LineObstacle)),
        ];
        for (code, expected) in categories {
            assert_eq!(category(code), expected, "category code {code}");
        }

        let sources = [
            (0, Some(PositionSource::AdsB)),
            (1, Some(PositionSource::Asterix)),
            (2, Some(PositionSource::Mlat)),
            (3, Some(PositionSource::Flarm)),
        ];
        for (code, expected) in sources {
            assert_eq!(position_source(code), expected, "position source {code}");
        }
    }

    #[test]
    fn unknown_codes_become_absent() {
        let snapshot = snapshot_of(&[with(with(row(), 16, json!(9)), 17, json!(13))]);
        assert_eq!(snapshot.states[0].position_source, None);
        assert_eq!(snapshot.states[0].category, None);
    }

    fn json_scalar() -> impl Strategy<Value = Value> {
        prop_oneof![
            Just(Value::Null),
            any::<bool>().prop_map(Value::from),
            any::<i64>().prop_map(Value::from),
            (-500.0..500.0f64).prop_map(Value::from),
            "[a-f0-9 ]{0,8}".prop_map(Value::from),
        ]
    }

    proptest! {
        #[test]
        fn arbitrary_rows_never_panic(rows in prop::collection::vec(
            prop::collection::vec(json_scalar(), 0..22).prop_map(Value::from), 0..8,
        )) {
            let body = json!({ "time": 1_797_369_736, "states": rows }).to_string();
            let snapshot = decode_snapshot(body.as_bytes()).unwrap();
            prop_assert!(snapshot.states.len() <= rows.len());
        }

        #[test]
        fn a_missing_or_invalid_coordinate_never_yields_a_position(
            latitude in prop_oneof![Just(Value::Null), (-200.0..200.0f64).prop_map(Value::from)],
            longitude in prop_oneof![Just(Value::Null), (-200.0..200.0f64).prop_map(Value::from)],
        ) {
            let valid = |v: &Value, limit: f64| v.as_f64().is_some_and(|d| d.abs() <= limit);
            let expect_position = valid(&latitude, 90.0) && valid(&longitude, 180.0);
            let snapshot = snapshot_of(&[with(with(row(), 6, latitude), 5, longitude)]);
            let position = snapshot.states[0].position;
            prop_assert_eq!(position.is_some(), expect_position);
        }
    }
}
