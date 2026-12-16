//! OpenSky's wire format and its conversion into domain types.
//!
//! The row types mirror the JSON as sent: positional arrays, space-padded
//! callsigns, longitude before latitude, raw integer codes. Interpretation
//! happens only in the conversion functions, and nothing here is visible
//! outside `opensky`.
//!
//! Decoding is tolerant per row. A row that does not decode is dropped; an
//! optional field that is present but invalid (an unknown code, a malformed
//! squawk) becomes `None`. Each response logs one warning that counts both.

use std::collections::BTreeMap;
use std::fmt;

use jiff::{SignedDuration, Timestamp};
use serde::Deserialize;
use serde::de::{self, Deserializer, Expected, IgnoredAny, SeqAccess, Visitor};
use serde_json::value::RawValue;

use super::error::Error;
use crate::domain::{
    AircraftCategory, AircraftState, Callsign, Heading, Latitude, Longitude, Meters,
    MetersPerSecond, Position, PositionSource, Snapshot, Track, Waypoint,
};

/// Decodes a `/states/all` response body.
pub(super) fn decode_snapshot(body: &[u8]) -> Result<Snapshot, DecodeError> {
    let (snapshot, report) = snapshot_with_report(body)?;
    report.log();
    Ok(snapshot)
}

/// Decodes a `/tracks/all` response body. A `null` body means no track.
pub(super) fn decode_track(body: &[u8]) -> Result<Option<Track>, DecodeError> {
    let Some((track, report)) = track_with_report(body)? else {
        return Ok(None);
    };
    report.log();
    Ok(Some(track))
}

fn snapshot_with_report(body: &[u8]) -> Result<(Snapshot, Report), DecodeError> {
    let response: StatesResponse<'_> = serde_json::from_slice(body)?;
    let mut report = Report::new("state vector");
    let states = decode_rows(
        &response.states.unwrap_or_default(),
        &mut report,
        aircraft_state,
    );
    let snapshot = Snapshot {
        time: timestamp("time", response.time)?,
        states,
    };
    Ok((snapshot, report))
}

fn track_with_report(body: &[u8]) -> Result<Option<(Track, Report)>, DecodeError> {
    let Some(response) = serde_json::from_slice::<Option<TrackResponse<'_>>>(body)? else {
        return Ok(None);
    };
    let mut report = Report::new("waypoint");
    let track = Track {
        icao24: response
            .icao24
            .parse()
            .map_err(|_| DecodeError::invalid("icao24", &response.icao24))?,
        callsign: response.callsign.as_deref().and_then(Callsign::new),
        started_at: timestamp("startTime", response.start_time)?,
        ended_at: timestamp("endTime", response.end_time)?,
        waypoints: decode_rows(&response.path, &mut report, waypoint),
    };
    Ok(Some((track, report)))
}

// ---- Errors and reporting ---------------------------------------------------

/// Why a response, or one row of it, could not be decoded.
#[derive(Debug, thiserror::Error)]
pub(super) enum DecodeError {
    /// The JSON did not have the expected shape.
    #[error(transparent)]
    Json(#[from] serde_json::Error),

    /// A required value was present but meaningless.
    #[error("invalid {field}: {value}")]
    Invalid { field: &'static str, value: String },
}

impl DecodeError {
    fn invalid(field: &'static str, value: impl fmt::Display) -> Self {
        Self::Invalid {
            field,
            value: value.to_string(),
        }
    }
}

impl From<DecodeError> for Error {
    fn from(error: DecodeError) -> Self {
        Self::Decode(Box::new(error))
    }
}

/// What one response lost in decoding, logged as a single warning.
#[derive(Debug)]
struct Report {
    kind: &'static str,
    total: usize,
    dropped: usize,
    first_error: Option<DecodeError>,
    /// Optional fields that were present but invalid, counted by field.
    invalid: BTreeMap<&'static str, usize>,
}

impl Report {
    fn new(kind: &'static str) -> Self {
        Self {
            kind,
            total: 0,
            dropped: 0,
            first_error: None,
            invalid: BTreeMap::new(),
        }
    }

    fn drop_row(&mut self, error: DecodeError) {
        self.dropped += 1;
        self.first_error.get_or_insert(error);
    }

    /// Parses an optional field. `None` in means absent; `Some` that `parse`
    /// rejects is counted as invalid and also becomes `None`.
    fn optional<R, T>(
        &mut self,
        field: &'static str,
        raw: Option<R>,
        parse: impl FnOnce(R) -> Option<T>,
    ) -> Option<T> {
        let parsed = parse(raw?);
        if parsed.is_none() {
            *self.invalid.entry(field).or_default() += 1;
        }
        parsed
    }

    fn log(&self) {
        if self.dropped == 0 && self.invalid.is_empty() {
            return;
        }
        tracing::warn!(
            kind = self.kind,
            total = self.total,
            dropped = self.dropped,
            first_error = self.first_error.as_ref().map(tracing::field::display),
            invalid_fields = ?self.invalid,
            "OpenSky response had malformed rows or invalid fields",
        );
    }
}

/// Decodes and converts each row on its own, so one bad row costs only itself.
fn decode_rows<'a, R: Deserialize<'a>, T>(
    rows: &[&'a RawValue],
    report: &mut Report,
    convert: impl Fn(R, &mut Report) -> Result<T, DecodeError>,
) -> Vec<T> {
    report.total += rows.len();
    rows.iter()
        .filter_map(|row| {
            let converted = serde_json::from_str(row.get())
                .map_err(DecodeError::from)
                .and_then(|row| convert(row, report));
            converted.map_err(|e| report.drop_row(e)).ok()
        })
        .collect()
}

// ---- Wire format -----------------------------------------------------------

#[derive(Deserialize)]
struct StatesResponse<'a> {
    time: f64,
    /// Kept as raw JSON so each row can fail on its own.
    #[serde(borrow)]
    states: Option<Vec<&'a RawValue>>,
}

/// One `/states/all` row, fields in array order.
struct StateRow {
    icao24: String,
    callsign: Option<String>,
    origin_country: String,
    time_position: Option<f64>,
    last_contact: f64,
    longitude: Option<f64>,
    latitude: Option<f64>,
    baro_altitude: Option<f64>,
    on_ground: bool,
    velocity: Option<f64>,
    true_track: Option<f64>,
    vertical_rate: Option<f64>,
    /// Receiver serials; only sent for a filter this client never uses.
    _sensors: IgnoredAny,
    geo_altitude: Option<f64>,
    squawk: Option<String>,
    spi: bool,
    position_source: i64,
    /// Only sent with `extended=1`.
    category: Option<i64>,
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

    fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<StateRow, A::Error> {
        let mut columns = Columns::new(seq, &self);
        let row = StateRow {
            icao24: columns.next()?,
            callsign: columns.next()?,
            origin_country: columns.next()?,
            time_position: columns.next()?,
            last_contact: columns.next()?,
            longitude: columns.next()?,
            latitude: columns.next()?,
            baro_altitude: columns.next()?,
            on_ground: columns.next()?,
            velocity: columns.next()?,
            true_track: columns.next()?,
            vertical_rate: columns.next()?,
            _sensors: columns.next()?,
            geo_altitude: columns.next()?,
            squawk: columns.next()?,
            spi: columns.next()?,
            position_source: columns.next()?,
            category: columns.trailing()?,
        };
        columns.finish()?;
        Ok(row)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrackResponse<'a> {
    icao24: String,
    // The docs spell it `calllsign`; responses use `callsign`.
    #[serde(alias = "calllsign")]
    callsign: Option<String>,
    start_time: f64,
    end_time: f64,
    #[serde(borrow)]
    path: Vec<&'a RawValue>,
}

/// One `/tracks/all` waypoint, fields in array order. `Copy` because it is
/// all scalars, which also lets `waypoint` take it by value.
#[derive(Clone, Copy)]
struct WaypointRow {
    time: f64,
    latitude: Option<f64>,
    longitude: Option<f64>,
    baro_altitude: Option<f64>,
    true_track: Option<f64>,
    on_ground: bool,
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

    fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<WaypointRow, A::Error> {
        let mut columns = Columns::new(seq, &self);
        let row = WaypointRow {
            time: columns.next()?,
            latitude: columns.next()?,
            longitude: columns.next()?,
            baro_altitude: columns.next()?,
            true_track: columns.next()?,
            on_ground: columns.next()?,
        };
        columns.finish()?;
        Ok(row)
    }
}

/// Reads a positional array one column at a time, counting the index itself
/// so error messages name the right column.
struct Columns<'v, A> {
    seq: A,
    index: usize,
    expected: &'v dyn Expected,
}

impl<'de, 'v, A: SeqAccess<'de>> Columns<'v, A> {
    fn new(seq: A, expected: &'v dyn Expected) -> Self {
        Self {
            seq,
            index: 0,
            expected,
        }
    }

    /// The next column, which must be present.
    fn next<T: Deserialize<'de>>(&mut self) -> Result<T, A::Error> {
        let value = self
            .seq
            .next_element()?
            .ok_or_else(|| de::Error::invalid_length(self.index, self.expected))?;
        self.index += 1;
        Ok(value)
    }

    /// The next column, which older or shorter rows may leave out.
    fn trailing<T: Deserialize<'de>>(&mut self) -> Result<Option<T>, A::Error> {
        self.index += 1;
        Ok(self.seq.next_element::<Option<T>>()?.flatten())
    }

    /// Skips columns OpenSky may add in future.
    fn finish(mut self) -> Result<(), A::Error> {
        while self.seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(())
    }
}

// ---- Conversion ------------------------------------------------------------

fn aircraft_state(row: StateRow, report: &mut Report) -> Result<AircraftState, DecodeError> {
    Ok(AircraftState {
        icao24: row
            .icao24
            .parse()
            .map_err(|_| DecodeError::invalid("icao24", &row.icao24))?,
        callsign: row.callsign.as_deref().and_then(Callsign::new),
        origin_country: Some(row.origin_country).filter(|country| !country.is_empty()),
        last_position_at: report.optional("time_position", row.time_position, to_timestamp),
        last_contact_at: timestamp("last_contact", row.last_contact)?,
        position: position(row.latitude, row.longitude, report),
        barometric_altitude: row.baro_altitude.map(Meters),
        geometric_altitude: row.geo_altitude.map(Meters),
        on_ground: row.on_ground,
        ground_speed: row.velocity.map(MetersPerSecond),
        true_track: report.optional("true_track", row.true_track, Heading::from_degrees),
        vertical_rate: row.vertical_rate.map(MetersPerSecond),
        squawk: report.optional("squawk", row.squawk, |s| s.parse().ok()),
        special_purpose_indicator: row.spi,
        position_source: report.optional(
            "position_source",
            Some(row.position_source),
            position_source,
        ),
        category: match row.category {
            // "No information" and "reserved" are absent, not invalid.
            None | Some(0 | 1 | 13) => None,
            code => report.optional("category", code, category),
        },
    })
}

fn waypoint(row: WaypointRow, report: &mut Report) -> Result<Waypoint, DecodeError> {
    Ok(Waypoint {
        time: timestamp("time", row.time)?,
        position: position(row.latitude, row.longitude, report),
        barometric_altitude: row.baro_altitude.map(Meters),
        true_track: report.optional("true_track", row.true_track, Heading::from_degrees),
        on_ground: row.on_ground,
    })
}

/// A required time field.
fn timestamp(field: &'static str, seconds: f64) -> Result<Timestamp, DecodeError> {
    to_timestamp(seconds).ok_or_else(|| DecodeError::invalid(field, seconds))
}

/// Unix seconds to a timestamp. OpenSky usually sends integers but sometimes
/// floats (for example `1797365725.0`), so every time field is read as `f64`.
fn to_timestamp(seconds: f64) -> Option<Timestamp> {
    let duration = SignedDuration::try_from_secs_f64(seconds).ok()?;
    Timestamp::from_duration(duration).ok()
}

/// Both coordinates, valid, or no position. Neither coordinate means absent;
/// one alone, or one out of range, counts as an invalid position.
fn position(
    latitude: Option<f64>,
    longitude: Option<f64>,
    report: &mut Report,
) -> Option<Position> {
    let coordinates = match (latitude, longitude) {
        (None, None) => None,
        pair => Some(pair),
    };
    report.optional("position", coordinates, |(latitude, longitude)| {
        Some(Position {
            latitude: Latitude::from_degrees(latitude?).ok()?,
            longitude: Longitude::from_degrees(longitude?).ok()?,
        })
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
    use serde_json::{Value, json};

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

    fn report_of(rows: &[Value]) -> Report {
        let body = json!({ "time": 1_797_369_736, "states": rows }).to_string();
        snapshot_with_report(body.as_bytes()).unwrap().1
    }

    #[test]
    fn a_clean_response_reports_nothing() {
        let report = report_of(&[row(), row()]);
        assert_eq!(report.total, 2);
        assert_eq!(report.dropped, 0);
        assert!(report.invalid.is_empty());
    }

    #[test]
    fn invalid_optional_fields_are_absent_and_counted_by_field() {
        let mut bad = row();
        bad[14] = json!("ZZZZ"); // squawk
        bad[16] = json!(9); // position_source
        bad[17] = json!(99); // category
        bad[6] = json!(200.0); // latitude
        let mut also_bad = row();
        also_bad[14] = json!("8888");

        let report = report_of(&[bad.clone(), also_bad]);
        assert_eq!(
            report.dropped, 0,
            "invalid optional fields never drop a row"
        );
        let counts: Vec<_> = report.invalid.into_iter().collect();
        assert_eq!(
            counts,
            [
                ("category", 1),
                ("position", 1),
                ("position_source", 1),
                ("squawk", 2)
            ]
        );

        let state = &snapshot_of(&[bad]).states[0];
        assert_eq!(state.squawk, None);
        assert_eq!(state.position, None);
        assert_eq!(state.position_source, None);
        assert_eq!(state.category, None);
    }

    #[test]
    fn absent_and_no_information_values_are_not_invalid() {
        let mut sparse = row();
        sparse[5] = Value::Null; // longitude
        sparse[6] = Value::Null; // latitude
        sparse[14] = Value::Null; // squawk
        sparse[17] = json!(0); // category: no information
        let mut reserved = row();
        reserved[17] = json!(13);
        assert!(report_of(&[sparse, reserved]).invalid.is_empty());
    }

    #[test]
    fn one_coordinate_without_the_other_is_an_invalid_position() {
        let report = report_of(&[with(row(), 5, Value::Null)]);
        assert_eq!(report.invalid.get("position"), Some(&1));
    }

    #[test]
    fn dropped_rows_keep_the_first_error_naming_the_column() {
        let report = report_of(&[
            row(),
            json!(["abc123", null]),
            with(row(), 0, json!("not-hex")),
        ]);
        assert_eq!((report.total, report.dropped), (3, 2));
        let first = report.first_error.unwrap().to_string();
        assert!(first.contains("invalid length 2"), "{first}");
    }

    #[test]
    fn invalid_required_values_name_the_field() {
        let body = json!({
            "icao24": "nothex", "callsign": null,
            "startTime": 1, "endTime": 2, "path": []
        });
        let error = decode_track(body.to_string().as_bytes()).unwrap_err();
        assert!(
            matches!(
                error,
                DecodeError::Invalid {
                    field: "icao24",
                    ..
                }
            ),
            "{error:?}"
        );

        let error = decode_snapshot(br#"{"time":1e300,"states":[]}"#).unwrap_err();
        assert!(
            matches!(error, DecodeError::Invalid { field: "time", .. }),
            "{error:?}"
        );
        assert!(matches!(
            decode_snapshot(b"{").unwrap_err(),
            DecodeError::Json(_)
        ));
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
