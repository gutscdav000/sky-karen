//! `GET /api/v1/aircraft/{icao24}`: registration, type, operator, callsign
//! and current route of one aircraft.
//!
//! Static fields come from [`StaticData`]. The current callsign and position
//! come from a [`LiveLookup`]: the server uses the live service's aircraft
//! store. With [`NoLiveData`] instead, `callsign` is always null and the
//! route is never shown.
//!
//! The route comes from ADSB.lol's routeset endpoint when it is configured,
//! the callsign and position are known, and its answer is plausible; else
//! from the local route database. See `routeset.rs`.

use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderValue, header};
use axum::response::{IntoResponse, Response};
use serde::Serialize;

use super::live::RequestViewer;
use super::{ApiError, AppState};
use crate::adsblol::{FlightRoute, RouteAirport};
use crate::domain::{Callsign, Icao24, Position};
use crate::enrichment::{
    AircraftRecord, Airport, AirportCode, Route, RoutePlausibility, StaticData,
};

/// `Cache-Control` of a successful answer, as the contract requires.
const CACHE_CONTROL: &str = "max-age=600";

/// Attribution names for the `sources` list.
pub mod source {
    /// Live callsign and position.
    pub const OPENSKY: &str = "OpenSky Network";
    /// Registration, type and operator.
    pub const TAR1090_DB: &str = "tar1090-db";
    /// Routes and airports from the local route database.
    pub const STANDING_DATA: &str = "vradarserver standing-data";
    /// Routes from ADSB.lol's routeset endpoint. ADSB.lol data is licensed
    /// under the Open Database License (`ODbL` 1.0), which requires this
    /// attribution wherever the data is shown.
    pub const ADSBLOL: &str = "ADSB.lol (ODbL 1.0)";
}

/// What the live store knows about one aircraft right now.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LiveFlight {
    /// The callsign it currently transmits.
    pub callsign: Option<Callsign>,
    /// Its latest position.
    pub position: Option<Position>,
}

/// Something that knows the current callsign and position of live aircraft,
/// such as the live store.
///
/// It must answer from memory: `/aircraft` never calls an upstream provider.
pub trait LiveLookup: Send + Sync + 'static {
    /// The aircraft's live state, or `None` if it is not live.
    fn current(&self, icao24: Icao24) -> Option<LiveFlight>;
}

/// The live lookup before the live store exists: no aircraft is live.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoLiveData;

impl LiveLookup for NoLiveData {
    fn current(&self, _icao24: Icao24) -> Option<LiveFlight> {
        None
    }
}

/// What `/aircraft` reads: the static indexes, the live lookup and the route
/// check.
pub(super) struct AircraftSources {
    pub(super) data: Arc<StaticData>,
    pub(super) live: Arc<dyn LiveLookup>,
    pub(super) plausibility: RoutePlausibility,
}

impl Default for AircraftSources {
    fn default() -> Self {
        Self {
            data: Arc::new(StaticData::default()),
            live: Arc::new(NoLiveData),
            plausibility: RoutePlausibility::default(),
        }
    }
}

pub(super) async fn get_aircraft(
    State(state): State<AppState>,
    Path(raw): Path<String>,
    viewer: RequestViewer,
) -> Result<Response, ApiError> {
    let icao24 = parse_icao24(&raw)?;
    viewer.admit(&state)?;
    let sources = &state.aircraft;
    let live = sources.live.current(icao24);
    let refined = match (&state.routeset, live.as_ref()) {
        (Some(lookup), Some(flight)) => match (usable_callsign(flight), flight.position) {
            (Some(callsign), Some(position)) => lookup.route(callsign, position).await,
            _ => None,
        },
        _ => None,
    };
    let body = AircraftBody::new(
        icao24,
        &sources.data,
        live.as_ref(),
        sources.plausibility,
        refined.as_ref(),
    )
    .ok_or_else(|| ApiError::NotFound(format!("no aircraft with icao24 {icao24}")))?;
    let mut response = Json(body).into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(CACHE_CONTROL),
    );
    Ok(response)
}

/// The live callsign, if the contract can carry it (at most 8 characters).
fn usable_callsign(live: &LiveFlight) -> Option<&Callsign> {
    live.callsign.as_ref().filter(|c| c.as_str().len() <= 8)
}

/// Parses the path segment. The contract allows only six lowercase hex
/// digits, so uppercase is rejected too.
pub(super) fn parse_icao24(raw: &str) -> Result<Icao24, ApiError> {
    let lowercase_hex = raw.len() == 6
        && raw
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if !lowercase_hex {
        return Err(ApiError::BadRequest(format!(
            "icao24 must be 6 lowercase hexadecimal digits, got {raw:?}"
        )));
    }
    raw.parse()
        .map_err(|e: crate::domain::ParseIcao24Error| ApiError::BadRequest(e.to_string()))
}

/// The contract's `AircraftResponse`.
#[derive(Debug, Serialize, PartialEq)]
pub(super) struct AircraftBody<'a> {
    icao24: String,
    reg: Option<&'a str>,
    type_code: Option<&'a str>,
    type_name: Option<&'a str>,
    operator: Option<&'a str>,
    callsign: Option<String>,
    route: Option<RouteBody<'a>>,
    sources: Vec<&'static str>,
}

#[derive(Debug, Serialize, PartialEq)]
struct RouteBody<'a> {
    from: AirportBody<'a>,
    to: AirportBody<'a>,
}

#[derive(Debug, Serialize, PartialEq)]
struct AirportBody<'a> {
    icao: &'a str,
    iata: Option<&'a str>,
    name: Option<&'a str>,
    lat: f64,
    lon: f64,
}

impl<'a> AircraftBody<'a> {
    /// The answer for `icao24`, or `None` if neither the aircraft database
    /// nor the live store knows it.
    ///
    /// `refined` is ADSB.lol's route for the live callsign, if one was
    /// fetched. It wins over the route database when it is for the current
    /// callsign and passes `check` at the current position.
    pub(super) fn new(
        icao24: Icao24,
        data: &'a StaticData,
        live: Option<&LiveFlight>,
        check: RoutePlausibility,
        refined: Option<&'a FlightRoute>,
    ) -> Option<Self> {
        let record = data.aircraft.get(icao24);
        if record.is_none() && live.is_none() {
            return None;
        }
        let record = record.as_ref();
        let field = |get: fn(&AircraftRecord<'a>) -> Option<&'a str>| record.and_then(get);

        let callsign = live.and_then(usable_callsign).map(Callsign::as_str);
        let position = live.and_then(|l| l.position);
        let refined = refined
            .filter(|r| Some(r.callsign.as_str()) == callsign)
            .and_then(|r| RouteBody::from_routeset(r, position?, check))
            .map(|body| (body, source::ADSBLOL));
        let route = refined.or_else(|| {
            callsign
                .and_then(|c| data.current_route(c, position, &check))
                .and_then(|r| RouteBody::new(r, data))
                .map(|body| (body, source::STANDING_DATA))
        });

        let mut sources = Vec::new();
        if live.is_some() {
            sources.push(source::OPENSKY);
        }
        if record.is_some() {
            sources.push(source::TAR1090_DB);
        }
        if let Some((_, route_source)) = route {
            sources.push(route_source);
        }

        Some(Self {
            icao24: icao24.to_string(),
            reg: field(AircraftRecord::registration),
            type_code: field(AircraftRecord::type_code).filter(|t| is_type_code(t)),
            type_name: field(AircraftRecord::type_name),
            operator: field(AircraftRecord::operator),
            callsign: callsign.map(str::to_owned),
            route: route.map(|(body, _)| body),
            sources,
        })
    }
}

impl<'a> RouteBody<'a> {
    /// Origin and destination, or `None` if either is not a known airport
    /// with a four-character ICAO code.
    fn new(route: Route<'a>, data: &'a StaticData) -> Option<Self> {
        let airports = route.airports();
        let from = AirportBody::new(airports.first()?, data)?;
        let to = AirportBody::new(airports.last()?, data)?;
        Some(Self { from, to })
    }

    /// Origin and destination of an ADSB.lol route, or `None` if it does not
    /// pass `check` at `position` or an end has no four-character ICAO code.
    fn from_routeset(
        route: &'a FlightRoute,
        position: Position,
        check: RoutePlausibility,
    ) -> Option<Self> {
        if !check.accepts(position, &route.positions()) {
            return None;
        }
        let from = AirportBody::from_routeset(route.airports.first()?)?;
        let to = AirportBody::from_routeset(route.airports.last()?)?;
        Some(Self { from, to })
    }
}

impl<'a> AirportBody<'a> {
    fn new(code: &'a AirportCode, data: &'a StaticData) -> Option<Self> {
        let icao = icao_code(code)?;
        let airport: &'a Airport = data.airports.get_code(*code)?;
        let position = airport.position();
        Some(Self {
            icao,
            iata: airport.iata().filter(|i| is_iata_code(i)),
            name: Some(airport.name()),
            lat: round5(position.latitude.degrees()),
            lon: round5(position.longitude.degrees()),
        })
    }

    fn from_routeset(airport: &'a RouteAirport) -> Option<Self> {
        let icao = (airport.code.len() == 4).then_some(airport.code.as_str())?;
        Some(Self {
            icao,
            iata: airport.iata.as_deref().filter(|i| is_iata_code(i)),
            name: airport.name.as_deref(),
            lat: round5(airport.position.latitude.degrees()),
            lon: round5(airport.position.longitude.degrees()),
        })
    }
}

/// The code text if it is a four-character ICAO code (the contract's
/// `IcaoAirport`); `None` for three-character codes.
pub(super) fn icao_code(code: &AirportCode) -> Option<&str> {
    let text = code.as_str();
    (text.len() == 4).then_some(text)
}

/// Whether `code` matches the contract's type designator pattern
/// `^[A-Z0-9]{2,4}$`.
pub(super) fn is_type_code(code: &str) -> bool {
    (2..=4).contains(&code.len())
        && code
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

fn is_iata_code(code: &str) -> bool {
    code.len() == 3
        && code
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

/// Rounds to 5 decimal places (about 1 m), as the contract specifies.
fn round5(degrees: f64) -> f64 {
    (degrees * 1e5).round() / 1e5
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;
    use std::path::Path as FsPath;

    use serde_json::{Value, json};

    use super::*;
    use crate::domain::{Latitude, Longitude};
    use crate::enrichment::{AircraftDb, AirportDb, RouteDbBuilder};

    fn data() -> StaticData {
        let aircraft = AircraftDb::parse(Cursor::new(
            "A4D849;N401AN;B738;00;BOEING 737-800;2013;American Airlines;\n\
             48479C;PH-730;glider;00;Grob G102;;;\n",
        ))
        .unwrap();
        let mut routes = RouteDbBuilder::default();
        routes
            .add(
                Cursor::new(
                    "Callsign,Code,Number,AirlineCode,AirportCodes\n\
                     AAL1,AAL,1,AAL,KJFK-KLAX\n\
                     AAL7,AAL,7,AAL,KJFK-KORD-KLAX\n\
                     AAL9,AAL,9,AAL,KJFK-XXXX\n\
                     AAL3,AAL,3,AAL,JFK-KLAX\n",
                ),
                FsPath::new("routes.csv"),
            )
            .unwrap();
        let mut airports = AirportDb::default();
        airports
            .add(
                Cursor::new(
                    "Code,Name,ICAO,IATA,Location,CountryISO2,Latitude,Longitude,AltitudeFeet\n\
                     KJFK,John F Kennedy International Airport,KJFK,JFK,New York,US,40.639801,-73.778900,13\n\
                     KLAX,Los Angeles International Airport,KLAX,LAX,Los Angeles,US,33.942501,-118.408005,125\n\
                     KORD,Chicago O'Hare,KORD,ORD,Chicago,US,41.978600,-87.904800,672\n\
                     JFK,Three-letter code,JFK,,Nowhere,US,40.6,-73.7,0\n",
                ),
                FsPath::new("airports.csv"),
            )
            .unwrap();
        StaticData {
            aircraft,
            routes: routes.build(),
            airports,
        }
    }

    fn icao(hex: &str) -> Icao24 {
        hex.parse().unwrap()
    }

    fn pos(lat: f64, lon: f64) -> Position {
        Position {
            latitude: Latitude::from_degrees(lat).unwrap(),
            longitude: Longitude::from_degrees(lon).unwrap(),
        }
    }

    fn live(callsign: &str, position: Option<Position>) -> LiveFlight {
        LiveFlight {
            callsign: Callsign::new(callsign),
            position,
        }
    }

    fn render(hex: &str, live: Option<&LiveFlight>) -> Option<Value> {
        let data = data();
        AircraftBody::new(icao(hex), &data, live, RoutePlausibility::default(), None)
            .map(|b| serde_json::to_value(b).unwrap())
    }

    #[test]
    fn known_airframe_without_live_data_has_no_callsign_or_route() {
        assert_eq!(
            render("a4d849", None).unwrap(),
            json!({
                "icao24": "a4d849",
                "reg": "N401AN",
                "type_code": "B738",
                "type_name": "BOEING 737-800",
                "operator": "American Airlines",
                "callsign": null,
                "route": null,
                "sources": ["tar1090-db"],
            })
        );
    }

    #[test]
    fn unknown_everywhere_is_none() {
        assert_eq!(render("ffffff", None), None);
    }

    #[test]
    fn live_only_aircraft_is_found_with_null_static_fields() {
        let body = render("ffffff", Some(&live("AAL1", None))).unwrap();
        assert_eq!(body["reg"], Value::Null);
        assert_eq!(body["callsign"], "AAL1");
        assert_eq!(body["route"]["from"]["icao"], "KJFK");
        assert_eq!(
            body["sources"],
            json!(["OpenSky Network", "vradarserver standing-data"])
        );
    }

    #[test]
    fn without_a_position_the_database_route_is_shown() {
        let body = render("a4d849", Some(&live("AAL1", None))).unwrap();
        assert_eq!(
            body["route"],
            json!({
                "from": {"icao": "KJFK", "iata": "JFK",
                         "name": "John F Kennedy International Airport",
                         "lat": 40.6398, "lon": -73.7789},
                "to": {"icao": "KLAX", "iata": "LAX",
                       "name": "Los Angeles International Airport",
                       "lat": 33.9425, "lon": -118.40801},
            })
        );
        assert_eq!(
            body["sources"],
            json!([
                "OpenSky Network",
                "tar1090-db",
                "vradarserver standing-data"
            ])
        );
    }

    #[test]
    fn with_a_position_the_route_must_be_plausible() {
        // Over Kansas, near the JFK-LAX path.
        let near = render("a4d849", Some(&live("AAL1", Some(pos(39.0, -98.0))))).unwrap();
        assert_eq!(near["route"]["to"]["icao"], "KLAX");
        // Over Florida, far from it.
        let far = render("a4d849", Some(&live("AAL1", Some(pos(28.0, -81.0))))).unwrap();
        assert_eq!(far["route"], Value::Null);
        assert_eq!(far["sources"], json!(["OpenSky Network", "tar1090-db"]));
    }

    #[test]
    fn a_multi_leg_route_shows_origin_and_final_destination() {
        let body = render("a4d849", Some(&live("AAL7", None))).unwrap();
        assert_eq!(body["route"]["from"]["icao"], "KJFK");
        assert_eq!(body["route"]["to"]["icao"], "KLAX");
    }

    #[test]
    fn routes_with_unknown_or_three_letter_ends_are_hidden() {
        assert_eq!(
            render("a4d849", Some(&live("AAL9", None))).unwrap()["route"],
            Value::Null
        );
        assert_eq!(
            render("a4d849", Some(&live("AAL3", None))).unwrap()["route"],
            Value::Null
        );
        assert_eq!(
            render("a4d849", Some(&live("NOPE1", None))).unwrap()["route"],
            Value::Null
        );
    }

    fn flight_route(callsign: &str, ends: [(&str, f64, f64); 2]) -> FlightRoute {
        FlightRoute {
            callsign: Callsign::new(callsign).unwrap(),
            airports: ends
                .iter()
                .map(|&(code, lat, lon)| RouteAirport {
                    code: code.into(),
                    iata: None,
                    name: None,
                    position: pos(lat, lon),
                })
                .collect(),
        }
    }

    fn render_refined(live: &LiveFlight, refined: &FlightRoute) -> Value {
        let data = data();
        let body = AircraftBody::new(
            icao("a4d849"),
            &data,
            Some(live),
            RoutePlausibility::default(),
            Some(refined),
        )
        .unwrap();
        serde_json::to_value(body).unwrap()
    }

    #[test]
    fn a_routeset_route_for_another_callsign_is_ignored() {
        let over_kansas = live("AAL1", Some(pos(39.0, -98.0)));
        // A stale answer for the previous callsign, on the same path.
        let other = flight_route("AAL2", [("KJFK", 40.6, -73.8), ("KDEN", 39.86, -104.67)]);
        let body = render_refined(&over_kansas, &other);
        assert_eq!(body["route"]["to"]["icao"], "KLAX");
        assert_eq!(body["sources"][2], source::STANDING_DATA);
    }

    #[test]
    fn a_routeset_route_without_icao_ends_falls_back() {
        let over_kansas = live("AAL1", Some(pos(39.0, -98.0)));
        let three_letter = flight_route("AAL1", [("JFK", 40.6, -73.8), ("KDEN", 39.86, -104.67)]);
        let body = render_refined(&over_kansas, &three_letter);
        assert_eq!(body["route"]["to"]["icao"], "KLAX");

        let icao_ends = flight_route("AAL1", [("KJFK", 40.6, -73.8), ("KDEN", 39.86, -104.67)]);
        let body = render_refined(&over_kansas, &icao_ends);
        assert_eq!(body["route"]["to"]["icao"], "KDEN");
        assert_eq!(body["route"]["to"]["name"], Value::Null);
        assert_eq!(body["sources"][2], source::ADSBLOL);
    }

    #[test]
    fn type_codes_outside_the_contract_pattern_are_null() {
        let body = render("48479c", None).unwrap();
        assert_eq!(body["type_code"], Value::Null);
        assert_eq!(body["type_name"], "Grob G102");
        assert!(is_type_code("A20N"));
        assert!(is_type_code("C1"));
        assert!(!is_type_code("A"));
        assert!(!is_type_code("B7378"));
        assert!(!is_type_code("b738"));
    }

    #[test]
    fn icao24_path_must_be_six_lowercase_hex_digits() {
        assert_eq!(parse_icao24("3c6444").unwrap(), icao("3c6444"));
        for bad in [
            "3C6444", "3c644", "3c64444", "zzzzzz", "", "+c6444", "3c 644",
        ] {
            let err = parse_icao24(bad).unwrap_err();
            assert_eq!(err.code(), "bad_request", "{bad:?}");
        }
    }

    #[test]
    fn coordinates_round_to_five_places() {
        assert!((round5(50.033_333_3) - 50.033_33).abs() < 1e-12);
        assert!((round5(-3.562_639) + 3.562_64).abs() < 1e-12);
    }
}
