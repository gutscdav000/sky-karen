//! `POST /api/0/routeset`: the current route of aircraft by callsign and
//! position.
//!
//! The endpoint is free: ADSB.lol marks it `x-quota: free` and does not count
//! it against the daily quota, so it goes through [`Client::call_free`] and
//! spends nothing from the client's budget. The data is vradarserver
//! standing-data, which ADSB.lol checks against the position to pick between
//! flights that reuse a callsign.
//!
//! The wire format below comes from ADSB.lol's source
//! (`adsblol/api`, `src/adsb_api/utils/api_routes.py` and `provider.py`),
//! because its `OpenAPI` schema types the answer only as `string`. See
//! `docs/providers/adsblol.md` for what the live service returned.

use serde::{Deserialize, Serialize};

use super::client::Client;
use super::error::Error;
use super::types::{FlightRoute, RouteAirport, RouteQuery};
use crate::domain::{Callsign, Latitude, Longitude, Position};

const PATH: &str = "api/0/routeset";

/// ADSB.lol answers 400 for more aircraft than this in one request.
const MAX_PLANES: usize = 100;

impl Client {
    /// The routes ADSB.lol knows for `planes`, in request order. An aircraft
    /// whose route is unknown, or names an airport ADSB.lol cannot place, has
    /// no entry.
    ///
    /// Free: spends nothing from the daily request budget (see
    /// `call_free`). An empty `planes` sends nothing. Gives up after the
    /// [`Settings::routeset_timeout`](super::Settings::routeset_timeout).
    ///
    /// # Errors
    /// [`Error::Configuration`] for more than 100 planes, which ADSB.lol
    /// refuses; [`Error::RateLimited`] after a 429 and until its
    /// `Retry-After` has passed; plus the errors described on [`Error`].
    #[tracing::instrument(skip_all, fields(planes = planes.len()))]
    pub async fn routeset(&self, planes: &[RouteQuery]) -> Result<Vec<FlightRoute>, Error> {
        if planes.is_empty() {
            return Ok(Vec::new());
        }
        if planes.len() > MAX_PLANES {
            return Err(Error::Configuration(format!(
                "routeset takes at most {MAX_PLANES} planes, got {}",
                planes.len()
            )));
        }
        let body = encode(planes).map_err(|e| Error::Configuration(e.to_string()))?;
        let reply = self
            .call_free(PATH, body, self.routeset_timeout())
            .await?
            .success()?;
        decode(&reply, planes).map_err(|e| Error::Decode(Box::new(e)))
    }
}

#[derive(Serialize)]
struct PlaneList<'a> {
    planes: Vec<PlaneInstance<'a>>,
}

#[derive(Serialize)]
struct PlaneInstance<'a> {
    callsign: &'a str,
    lat: f64,
    lng: f64,
}

fn encode(planes: &[RouteQuery]) -> Result<Vec<u8>, serde_json::Error> {
    serde_json::to_vec(&PlaneList {
        planes: planes
            .iter()
            .map(|p| PlaneInstance {
                callsign: p.callsign.as_str(),
                lat: p.position.latitude.degrees(),
                lng: p.position.longitude.degrees(),
            })
            .collect(),
    })
}

/// One element of the answer. Fields not listed here, such as `number`,
/// `airline_code`, `_airport_codes_iata` and ADSB.lol's own `plausible`
/// flag, are ignored: sky-karen runs its own plausibility check.
#[derive(Deserialize)]
struct RouteDto {
    callsign: String,
    /// `EDDF-KJFK`, or `unknown`.
    airport_codes: String,
    /// The airports of `airport_codes` that ADSB.lol could place, in order.
    #[serde(rename = "_airports", default)]
    airports: Vec<AirportDto>,
}

#[derive(Deserialize)]
struct AirportDto {
    icao: String,
    #[serde(default)]
    iata: Option<String>,
    #[serde(default)]
    name: Option<String>,
    lat: f64,
    lon: f64,
}

/// Decodes the answer and keeps the routes asked for. An empty body means no
/// routes: the live service answered `201` with no body (see the provider
/// notes).
fn decode(body: &[u8], planes: &[RouteQuery]) -> Result<Vec<FlightRoute>, serde_json::Error> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(Vec::new());
    }
    let routes: Vec<RouteDto> = serde_json::from_slice(body)?;
    Ok(planes
        .iter()
        .filter_map(|plane| {
            let dto = routes
                .iter()
                .find(|r| r.callsign.trim() == plane.callsign.as_str())?;
            route(plane.callsign.clone(), dto)
        })
        .collect())
}

/// The route, or `None` if it is unknown, has fewer than two airports, or
/// names an airport that ADSB.lol could not place.
fn route(callsign: Callsign, dto: &RouteDto) -> Option<FlightRoute> {
    let codes: Vec<&str> = dto.airport_codes.split('-').map(str::trim).collect();
    if dto.airport_codes == "unknown" || codes.len() < 2 || codes.len() != dto.airports.len() {
        return None;
    }
    let airports = codes
        .iter()
        .zip(&dto.airports)
        .map(|(code, airport)| {
            // `_airports` drops airports it cannot place, so a code that does
            // not match its airport means the list is shifted.
            if !airport.icao.eq_ignore_ascii_case(code) {
                return None;
            }
            Some(RouteAirport {
                code: code.to_ascii_uppercase(),
                iata: non_empty(airport.iata.as_deref()),
                name: non_empty(airport.name.as_deref()),
                position: Position {
                    latitude: Latitude::from_degrees(airport.lat).ok()?,
                    longitude: Longitude::from_degrees(airport.lon).ok()?,
                },
            })
        })
        .collect::<Option<Vec<_>>>()?;
    Some(FlightRoute { callsign, airports })
}

fn non_empty(text: Option<&str>) -> Option<String> {
    text.map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const NONE: Vec<FlightRoute> = Vec::new();

    fn query(callsign: &str, lat: f64, lon: f64) -> RouteQuery {
        RouteQuery {
            callsign: Callsign::new(callsign).unwrap(),
            position: Position {
                latitude: Latitude::from_degrees(lat).unwrap(),
                longitude: Longitude::from_degrees(lon).unwrap(),
            },
        }
    }

    fn airport(icao: &str, iata: &str, lat: f64, lon: f64) -> serde_json::Value {
        json!({"name": format!("{icao} Airport"), "icao": icao, "iata": iata,
               "location": "", "countryiso2": "", "lat": lat, "lon": lon,
               "alt_feet": 0.0, "alt_meters": 0.0})
    }

    fn decode_json(value: &serde_json::Value, planes: &[RouteQuery]) -> Vec<FlightRoute> {
        decode(&serde_json::to_vec(value).unwrap(), planes).unwrap()
    }

    #[test]
    fn the_request_names_callsign_lat_and_lng() {
        let body = encode(&[query("DLH400", 50.0, 8.5)]).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            value,
            json!({"planes": [{"callsign": "DLH400", "lat": 50.0, "lng": 8.5}]})
        );
    }

    #[test]
    fn a_known_route_decodes_in_flight_order() {
        let answer = json!([{
            "callsign": "DLH400", "number": "400", "airline_code": "DLH",
            "airport_codes": "EDDF-KJFK", "_airport_codes_iata": "FRA-JFK",
            "_airports": [airport("EDDF", "FRA", 50.03, 8.57), airport("KJFK", "JFK", 40.64, -73.78)],
            "plausible": true,
        }]);
        let routes = decode_json(&answer, &[query("DLH400", 50.0, 8.5)]);
        assert_eq!(routes.len(), 1);
        let route = &routes[0];
        assert_eq!(route.callsign.as_str(), "DLH400");
        let codes: Vec<_> = route.airports.iter().map(|a| a.code.as_str()).collect();
        assert_eq!(codes, ["EDDF", "KJFK"]);
        assert_eq!(route.airports[0].iata.as_deref(), Some("FRA"));
        assert_eq!(route.airports[0].name.as_deref(), Some("EDDF Airport"));
        assert!((route.airports[1].position.longitude.degrees() + 73.78).abs() < 1e-9);
    }

    #[test]
    fn unknown_short_and_partly_placed_routes_are_dropped() {
        let answer = json!([
            {"callsign": "AAA1", "airport_codes": "unknown", "_airports": []},
            {"callsign": "BBB2", "airport_codes": "EDDF", "_airports": [airport("EDDF", "FRA", 50.0, 8.5)]},
            // KXXX could not be placed, so `_airports` is one short.
            {"callsign": "CCC3", "airport_codes": "EDDF-KXXX-KJFK",
             "_airports": [airport("EDDF", "FRA", 50.0, 8.5), airport("KJFK", "JFK", 40.6, -73.8)]},
            {"callsign": "DDD4", "airport_codes": "EDDF-KJFK",
             "_airports": [airport("EDDF", "", 50.0, 8.5), airport("KJFK", "JFK", 95.0, -73.8)]},
        ]);
        let planes = [
            query("AAA1", 0.0, 0.0),
            query("BBB2", 0.0, 0.0),
            query("CCC3", 0.0, 0.0),
            query("DDD4", 0.0, 0.0),
        ];
        assert_eq!(decode_json(&answer, &planes), NONE);
    }

    #[test]
    fn only_routes_that_were_asked_for_are_kept_in_request_order() {
        let answer = json!([
            {"callsign": "ZZZ9", "airport_codes": "EDDF-KJFK",
             "_airports": [airport("EDDF", "FRA", 50.0, 8.5), airport("KJFK", "JFK", 40.6, -73.8)]},
            {"callsign": "DLH400", "airport_codes": "EDDF-KJFK",
             "_airports": [airport("EDDF", "FRA", 50.0, 8.5), airport("KJFK", "JFK", 40.6, -73.8)]},
        ]);
        let routes = decode_json(&answer, &[query("DLH400", 50.0, 8.5)]);
        assert_eq!(routes.len(), 1);
        assert_eq!(routes[0].callsign.as_str(), "DLH400");
        assert_eq!(routes[0].airports[1].iata.as_deref(), Some("JFK"));
    }

    #[test]
    fn an_empty_body_means_no_routes() {
        assert_eq!(decode(b"", &[query("DLH400", 50.0, 8.5)]).unwrap(), NONE);
        assert_eq!(decode(b" \n", &[]).unwrap(), NONE);
    }

    #[test]
    fn a_body_of_another_shape_is_an_error() {
        assert!(decode(br#"{"routes": []}"#, &[]).is_err());
        assert!(decode(b"not json", &[]).is_err());
    }
}
