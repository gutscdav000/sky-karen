//! The `/api/v1/live` label metadata (the contract's `LiveMeta`):
//! `{type, from, to}` for one aircraft.
//!
//! The `/live` handler calls [`live_meta`] once per aircraft and epoch, and
//! puts the result in the response's `meta` map under the aircraft's
//! `icao24` when the aircraft needs an entry.

use serde::Serialize;

use super::aircraft::{icao_code, is_type_code};
use crate::domain::{Icao24, Position};
use crate::enrichment::{RoutePlausibility, StaticData};

/// Short label metadata for one aircraft. Every field can be `None`, which
/// serializes as `null`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
pub struct LiveMeta<'a> {
    /// ICAO type designator, such as `A320`.
    #[serde(rename = "type")]
    pub type_code: Option<&'a str>,
    /// ICAO code of the departure airport.
    pub from: Option<&'a str>,
    /// ICAO code of the arrival airport.
    pub to: Option<&'a str>,
}

impl LiveMeta<'_> {
    /// Whether every field is `None`, so the aircraft has no metadata and
    /// needs no `meta` entry.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.type_code.is_none() && self.from.is_none() && self.to.is_none()
    }
}

/// The label metadata of `icao24`, with the given current `callsign` and
/// `position`.
///
/// The type comes from the aircraft database. The route comes from the local
/// route database only: with a position it must pass `check`, without one
/// the route database's entry is used.
///
/// Never call ADSB.lol's routeset endpoint from here: this runs for every
/// live aircraft, and routeset refinement is only for the one aircraft that
/// `/api/v1/aircraft` answers for. An airport end without a
/// four-character ICAO code is `None`.
#[must_use]
pub fn live_meta<'a>(
    data: &'a StaticData,
    icao24: Icao24,
    callsign: Option<&str>,
    position: Option<Position>,
    check: &RoutePlausibility,
) -> LiveMeta<'a> {
    let type_code = data
        .aircraft
        .get(icao24)
        .and_then(|record| record.type_code())
        .filter(|code| is_type_code(code));
    let route = callsign.and_then(|c| data.current_route(c, position, check));
    let airports = route.map_or(&[][..], |r| r.airports());
    LiveMeta {
        type_code,
        from: airports.first().and_then(icao_code),
        to: airports.last().and_then(icao_code),
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;
    use std::path::Path;

    use serde_json::json;

    use super::*;
    use crate::domain::{Latitude, Longitude};
    use crate::enrichment::{AircraftDb, AirportDb, RouteDbBuilder};

    fn data() -> StaticData {
        let aircraft = AircraftDb::parse(Cursor::new(
            "3C6444;D-AIUA;A320;00;Airbus A320-214;;Lufthansa;\n\
             000001;;;10;;;Miscode;\n",
        ))
        .unwrap();
        let mut routes = RouteDbBuilder::default();
        routes
            .add(
                Cursor::new(
                    "Callsign,Code,Number,AirlineCode,AirportCodes\n\
                     DLH4AB,DLH,4,DLH,EDDF-LEMD\n\
                     DLH3,DLH,3,DLH,FRA-LEMD\n",
                ),
                Path::new("routes.csv"),
            )
            .unwrap();
        let mut airports = AirportDb::default();
        airports
            .add(
                Cursor::new(
                    "Code,Name,ICAO,IATA,Location,CountryISO2,Latitude,Longitude,AltitudeFeet\n\
                     EDDF,Frankfurt am Main Airport,EDDF,FRA,Frankfurt,DE,50.033333,8.570556,364\n\
                     LEMD,Madrid Barajas,LEMD,MAD,Madrid,ES,40.471926,-3.562640,1998\n",
                ),
                Path::new("airports.csv"),
            )
            .unwrap();
        StaticData {
            aircraft,
            routes: routes.build(),
            airports,
        }
    }

    fn pos(lat: f64, lon: f64) -> Position {
        Position {
            latitude: Latitude::from_degrees(lat).unwrap(),
            longitude: Longitude::from_degrees(lon).unwrap(),
        }
    }

    fn icao(hex: &str) -> Icao24 {
        hex.parse().unwrap()
    }

    #[test]
    fn type_and_route_ends_from_static_data() {
        let data = data();
        let check = RoutePlausibility::default();
        // Over France, near the Frankfurt-Madrid path.
        let meta = live_meta(
            &data,
            icao("3c6444"),
            Some("DLH4AB"),
            Some(pos(46.0, 3.0)),
            &check,
        );
        assert_eq!(
            serde_json::to_value(meta).unwrap(),
            json!({"type": "A320", "from": "EDDF", "to": "LEMD"})
        );
    }

    #[test]
    fn without_a_position_the_database_route_is_used() {
        let data = data();
        let meta = live_meta(
            &data,
            icao("3c6444"),
            Some("DLH4AB"),
            None,
            &RoutePlausibility::default(),
        );
        assert_eq!((meta.from, meta.to), (Some("EDDF"), Some("LEMD")));
    }

    #[test]
    fn an_implausible_route_is_dropped_but_the_type_stays() {
        let data = data();
        // Over New York: far from Frankfurt-Madrid.
        let meta = live_meta(
            &data,
            icao("3c6444"),
            Some("DLH4AB"),
            Some(pos(40.6, -73.8)),
            &RoutePlausibility::default(),
        );
        assert_eq!(
            meta,
            LiveMeta {
                type_code: Some("A320"),
                from: None,
                to: None
            }
        );
    }

    #[test]
    fn unknown_aircraft_and_callsign_give_empty_meta() {
        let data = data();
        let check = RoutePlausibility::default();
        let meta = live_meta(&data, icao("ffffff"), None, None, &check);
        assert!(meta.is_empty());
        assert_eq!(
            serde_json::to_value(meta).unwrap(),
            json!({"type": null, "from": null, "to": null})
        );
        assert!(live_meta(&data, icao("000001"), Some("NOPE1"), None, &check).is_empty());
    }

    #[test]
    fn a_three_letter_route_end_is_null() {
        let data = data();
        let meta = live_meta(
            &data,
            icao("ffffff"),
            Some("DLH3"),
            None,
            &RoutePlausibility::default(),
        );
        assert_eq!((meta.from, meta.to), (None, Some("LEMD")));
        assert!(!meta.is_empty());
    }
}
