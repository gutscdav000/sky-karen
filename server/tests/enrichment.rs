//! Static enrichment loaded from the hand-made fixture tree in
//! `tests/fixtures/enrichment/`, which copies the layout `just enrichment-data`
//! writes into `data/`. Uses only the public API.

use std::path::{Path, PathBuf};

use sky_karen::domain::{Icao24, Latitude, Longitude, Meters, Position};
use sky_karen::enrichment::{
    AircraftDb, AirportCode, AirportDb, LoadError, RouteDb, RoutePlausibility, StaticData,
};

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/enrichment")
}

fn position(lat: f64, lon: f64) -> Position {
    Position {
        latitude: Latitude::from_degrees(lat).unwrap(),
        longitude: Longitude::from_degrees(lon).unwrap(),
    }
}

fn icao(hex: &str) -> Icao24 {
    hex.parse().unwrap()
}

#[test]
fn loads_the_whole_fixture_tree() {
    let data = StaticData::load(&fixtures()).unwrap();

    let aircraft = data.aircraft.get(icao("a4d849")).unwrap();
    assert_eq!(aircraft.registration(), Some("N401AN"));
    assert_eq!(aircraft.type_code(), Some("B738"));
    assert_eq!(aircraft.type_name(), Some("BOEING 737-800"));
    assert_eq!(aircraft.operator(), Some("American Airlines"));

    let route = data.routes.get("AAL1").unwrap();
    let codes: Vec<&str> = route.airports().iter().map(AirportCode::as_str).collect();
    assert_eq!(codes, ["KJFK", "KLAX"]);

    let jfk = data.airports.get("KJFK").unwrap();
    assert_eq!(jfk.iata(), Some("JFK"));
    assert_eq!(jfk.name(), "John F Kennedy International Airport");
    assert!((jfk.position().latitude.degrees() - 40.639_801).abs() < 1e-9);
    assert!((jfk.position().longitude.degrees() + 73.778_9).abs() < 1e-9);
}

#[test]
fn aircraft_file_is_gunzipped_and_bad_rows_are_counted_not_fatal() {
    let db = AircraftDb::load(&fixtures().join("aircraft.csv.gz")).unwrap();
    // Four rows have a valid address; `ZZZZZZ` does not.
    assert_eq!(db.len(), 4);
    assert_eq!(db.skipped_rows(), 1);
    // Quotes in the description are literal text, not CSV quoting.
    let glider = db.get(icao("48479c")).unwrap();
    assert_eq!(glider.type_name(), Some("Grob G102 \"CLUB ASTIR III B\""));
    assert_eq!(glider.year(), None);
    // Empty fields are absent, not empty strings.
    let miscode = db.get(icao("000001")).unwrap();
    assert_eq!(miscode.registration(), None);
    assert_eq!(miscode.type_code(), None);
    assert_eq!(miscode.operator(), Some("Miscode - VARIOUS"));
}

#[test]
fn routes_come_only_from_all_files_and_skip_bad_rows() {
    let db = RouteDb::load_dir(&fixtures().join("standing-data/routes")).unwrap();
    // AAL-1.csv holds a conflicting AAL1 row; only `*-all.csv` files count.
    let codes: Vec<&str> = db
        .get("AAL1")
        .unwrap()
        .airports()
        .iter()
        .map(AirportCode::as_str)
        .collect();
    assert_eq!(codes, ["KJFK", "KLAX"]);
    assert!(db.get("BAW1").is_some());
    assert_eq!(db.get("AAL7").unwrap().airports().len(), 3);
    // AALBAD has no airports; AALODD has a code longer than four characters.
    assert!(db.get("AALBAD").is_none());
    assert!(db.get("AALODD").is_none());
    assert_eq!(db.len(), 4);
    assert_eq!(db.skipped_rows(), 2);
}

#[test]
fn airports_handle_quoted_fields_and_skip_bad_coordinates() {
    let db = AirportDb::load_dir(&fixtures().join("standing-data/airports")).unwrap();
    assert_eq!(
        db.get("KORD").unwrap().name(),
        "Chicago O'Hare International Airport"
    );
    assert_eq!(db.get("EGLL").unwrap().iata(), Some("LHR"));
    assert!(db.get("KBAD").is_none());
    assert_eq!(db.len(), 4);
    assert_eq!(db.skipped_rows(), 1);
}

#[test]
fn a_missing_directory_is_an_error() {
    let err = StaticData::load(&fixtures().join("does-not-exist")).unwrap_err();
    assert!(matches!(err, LoadError::Io { .. }), "{err:?}");
}

#[test]
fn plausible_route_hides_routes_far_from_the_aircraft() {
    let data = StaticData::load(&fixtures()).unwrap();
    let check = RoutePlausibility::default();

    // Over Kansas, near the JFK-LAX great circle.
    let near = position(39.0, -98.0);
    assert!(data.plausible_route("AAL1", near, &check).is_some());

    // Over Florida, about 1,400 km from the path.
    let far = position(28.0, -81.0);
    assert!(data.plausible_route("AAL1", far, &check).is_none());

    // A wider limit accepts it again.
    let wide = RoutePlausibility {
        max_distance: Meters(2_000_000.0),
    };
    assert!(data.plausible_route("AAL1", far, &wide).is_some());

    // Unknown callsign: nothing to show.
    assert!(data.plausible_route("NOPE1", near, &check).is_none());
}

#[test]
fn plausible_route_uses_the_nearest_leg_of_a_multi_leg_route() {
    let data = StaticData::load(&fixtures()).unwrap();
    let check = RoutePlausibility::default();
    // North of Chicago: about 390 km from a direct JFK-LAX line, but about
    // 225 km from ORD on the JFK-ORD-LAX route.
    let near_ord = position(44.0, -88.0);
    assert!(data.plausible_route("AAL1", near_ord, &check).is_none());
    assert!(data.plausible_route("AAL7", near_ord, &check).is_some());
}

#[test]
fn a_route_with_an_unknown_airport_is_hidden() {
    let data = StaticData::load(&fixtures()).unwrap();
    // AAL100 goes to EGLL, which exists, so it resolves; the point is about
    // 45 km from the JFK-LHR great circle.
    assert!(
        data.plausible_route(
            "AAL100",
            position(52.0, -40.0),
            &RoutePlausibility::default()
        )
        .is_some()
    );
    let airports = AirportDb::default();
    let route = data.routes.get("AAL1").unwrap();
    assert!(airports.resolve(route).is_none());
}

#[test]
fn current_route_checks_plausibility_only_with_a_position() {
    let data = StaticData::load(&fixtures()).unwrap();
    let check = RoutePlausibility::default();
    let codes = |route: Option<sky_karen::enrichment::Route<'_>>| -> Vec<String> {
        route.map_or_else(Vec::new, |r| {
            r.airports().iter().map(|c| c.as_str().to_owned()).collect()
        })
    };

    // No position: the database route, unchecked.
    assert_eq!(
        codes(data.current_route("AAL1", None, &check)),
        ["KJFK", "KLAX"]
    );
    // Near the path: shown; far from it: hidden.
    let near = Some(position(39.0, -98.0));
    assert_eq!(
        codes(data.current_route("AAL1", near, &check)),
        ["KJFK", "KLAX"]
    );
    let far = Some(position(28.0, -81.0));
    assert!(data.current_route("AAL1", far, &check).is_none());
    // Unknown callsign: nothing either way.
    assert!(data.current_route("NOPE1", None, &check).is_none());
}
