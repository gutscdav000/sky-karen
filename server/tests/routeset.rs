//! ADSB.lol route refinement against a mock server: the client's
//! `routeset` call, and how `/api/v1/aircraft` uses it (plausibility check,
//! cache, and fallback to the local route database). Spends no credits.

use std::num::{NonZeroU32, NonZeroUsize};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use wiremock::matchers::{body_json, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

use sky_karen::adsblol::{Client, Error, RouteQuery, Settings};
use sky_karen::api::{
    self, AppState, BuildInfo, LiveFlight, LiveLookup, NotStarted, RoutesetCacheSettings, source,
};
use sky_karen::domain::{Callsign, Icao24, Latitude, Longitude, Position};
use sky_karen::enrichment::{AircraftDb, AirportDb, RouteDbBuilder, RoutePlausibility, StaticData};
use sky_karen::net::BaseUrl;

const ROUTESET: &str = "/api/0/routeset";

fn position(lat: f64, lon: f64) -> Position {
    Position {
        latitude: Latitude::from_degrees(lat).unwrap(),
        longitude: Longitude::from_degrees(lon).unwrap(),
    }
}

/// Over eastern France: near both Frankfurt-Madrid and Frankfurt-Barcelona.
fn over_france() -> Position {
    position(46.5, 5.0)
}

fn client_with(server: &MockServer, settings: Settings) -> Client {
    Client::new(Settings {
        api_base_url: Some(BaseUrl::parse(&server.uri()).unwrap()),
        ..settings
    })
    .unwrap()
}

fn client(server: &MockServer) -> Client {
    client_with(server, Settings::default())
}

fn airport(icao: &str, iata: &str, name: &str, lat: f64, lon: f64) -> Value {
    json!({"name": name, "icao": icao, "iata": iata, "location": "", "countryiso2": "",
           "lat": lat, "lon": lon, "alt_feet": 0.0, "alt_meters": 0.0})
}

/// ADSB.lol's answer for one callsign flying `codes`, with the airports'
/// data as its source code builds it.
fn answer(callsign: &str, codes: &str) -> Value {
    let airports: Vec<Value> = codes
        .split('-')
        .map(|code| match code {
            "EDDF" => airport(
                "EDDF",
                "FRA",
                "Frankfurt am Main Airport",
                50.033_333,
                8.570_556,
            ),
            "LEBL" => airport("LEBL", "BCN", "Barcelona El Prat", 41.297_078, 2.078_464),
            "LEMD" => airport("LEMD", "MAD", "Madrid Barajas", 40.471_926, -3.56264),
            "KJFK" => airport("KJFK", "JFK", "John F Kennedy", 40.639_801, -73.7789),
            "KLAX" => airport("KLAX", "LAX", "Los Angeles", 33.942_501, -118.408_005),
            other => panic!("no test airport {other}"),
        })
        .collect();
    json!([{
        "callsign": callsign, "number": "4", "airline_code": "DLH",
        "airport_codes": codes, "_airport_codes_iata": "", "_airports": airports,
        "plausible": true,
    }])
}

fn ok(body: &Value) -> ResponseTemplate {
    // The live service answers 201 Created.
    ResponseTemplate::new(201).set_body_json(body)
}

async fn mount(server: &MockServer, response: ResponseTemplate, times: u64) {
    Mock::given(method("POST"))
        .and(path(ROUTESET))
        .respond_with(response)
        .expect(times)
        .mount(server)
        .await;
}

fn dlh4ab() -> RouteQuery {
    RouteQuery {
        callsign: Callsign::new("DLH4AB").unwrap(),
        position: position(50.0, 8.5),
    }
}

// ---- The client --------------------------------------------------------

#[tokio::test]
async fn routeset_posts_the_planes_and_decodes_the_route() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path(ROUTESET))
        .and(body_json(
            json!({"planes": [{"callsign": "DLH4AB", "lat": 50.0, "lng": 8.5}]}),
        ))
        .respond_with(ok(&answer("DLH4AB", "EDDF-LEBL")))
        .expect(1)
        .mount(&server)
        .await;

    let routes = client(&server).routeset(&[dlh4ab()]).await.unwrap();
    assert_eq!(routes.len(), 1);
    let codes: Vec<_> = routes[0].airports.iter().map(|a| a.code.as_str()).collect();
    assert_eq!(codes, ["EDDF", "LEBL"]);
    assert_eq!(
        routes[0].airports[1].name.as_deref(),
        Some("Barcelona El Prat")
    );
}

#[tokio::test]
async fn routeset_does_not_spend_the_daily_budget() {
    let server = MockServer::start().await;
    mount(&server, ok(&answer("DLH4AB", "EDDF-LEBL")), 3).await;
    let client = client_with(
        &server,
        Settings {
            daily_request_limit: NonZeroU32::new(1),
            ..Settings::default()
        },
    );

    for _ in 0..3 {
        client.routeset(&[dlh4ab()]).await.unwrap();
    }
    assert_eq!(client.remaining_requests(), 1);
}

#[tokio::test]
async fn an_empty_answer_means_no_route() {
    // The live service answered 201 with an empty body (2026-12-17).
    let server = MockServer::start().await;
    mount(&server, ResponseTemplate::new(201), 1).await;
    let routes = client(&server).routeset(&[dlh4ab()]).await.unwrap();
    assert_eq!(routes, Vec::new());
}

#[tokio::test]
async fn no_planes_sends_nothing() {
    let server = MockServer::start().await;
    mount(&server, ok(&json!([])), 0).await;
    assert_eq!(client(&server).routeset(&[]).await.unwrap(), Vec::new());
}

#[tokio::test]
async fn more_than_100_planes_is_refused_before_sending() {
    let server = MockServer::start().await;
    mount(&server, ok(&json!([])), 0).await;
    let planes = vec![dlh4ab(); 101];
    let error = client(&server).routeset(&planes).await.unwrap_err();
    assert!(matches!(error, Error::Configuration(_)), "{error:?}");
}

#[tokio::test]
async fn a_429_pauses_routeset_until_retry_after_has_passed() {
    let server = MockServer::start().await;
    mount(
        &server,
        ResponseTemplate::new(429).insert_header("retry-after", "120"),
        1,
    )
    .await;
    let client = client(&server);

    let first = client.routeset(&[dlh4ab()]).await.unwrap_err();
    assert!(
        matches!(first, Error::RateLimited { retry_after: Some(d) } if d == Duration::from_secs(120)),
        "{first:?}"
    );
    // Sent nothing: the mock expects exactly one request.
    let second = client.routeset(&[dlh4ab()]).await.unwrap_err();
    assert!(
        matches!(second, Error::RateLimited { retry_after: Some(d) }
            if d > Duration::from_secs(110) && d <= Duration::from_secs(120)),
        "{second:?}"
    );
}

#[tokio::test]
async fn a_429_without_retry_after_pauses_for_a_minute() {
    let server = MockServer::start().await;
    mount(&server, ResponseTemplate::new(429), 1).await;
    let client = client(&server);

    let first = client.routeset(&[dlh4ab()]).await.unwrap_err();
    assert!(
        matches!(first, Error::RateLimited { retry_after: None }),
        "{first:?}"
    );
    let second = client.routeset(&[dlh4ab()]).await.unwrap_err();
    assert!(
        matches!(second, Error::RateLimited { retry_after: Some(d) }
            if d > Duration::from_secs(50) && d <= Duration::from_secs(60)),
        "{second:?}"
    );
}

#[tokio::test]
async fn a_slow_answer_times_out() {
    let server = MockServer::start().await;
    mount(
        &server,
        ok(&answer("DLH4AB", "EDDF-LEBL")).set_delay(Duration::from_secs(2)),
        1,
    )
    .await;
    let client = client_with(
        &server,
        Settings {
            routeset_timeout: Some(Duration::from_millis(100)),
            ..Settings::default()
        },
    );
    let error = client.routeset(&[dlh4ab()]).await.unwrap_err();
    assert!(matches!(error, Error::Transport(_)), "{error:?}");
}

// ---- /api/v1/aircraft --------------------------------------------------

/// `3c6444` flies `DLH4AB` over France; `abc123` transmits `DLH4AB` but
/// has no position.
struct FakeLive;

impl LiveLookup for FakeLive {
    fn current(&self, icao24: Icao24) -> Option<LiveFlight> {
        match icao24.to_string().as_str() {
            "3c6444" => Some(LiveFlight {
                callsign: Callsign::new("DLH4AB"),
                position: Some(over_france()),
            }),
            "abc123" => Some(LiveFlight {
                callsign: Callsign::new("DLH4AB"),
                position: None,
            }),
            _ => None,
        }
    }
}

/// The local route database says `DLH4AB` flies Frankfurt-Madrid.
fn static_data() -> StaticData {
    let aircraft =
        AircraftDb::parse("3C6444;D-AIUA;A320;00;Airbus A320-214;;Lufthansa;\n".as_bytes())
            .unwrap();
    let mut routes = RouteDbBuilder::default();
    routes
        .add(
            "Callsign,Code,Number,AirlineCode,AirportCodes\n\
             DLH4AB,DLH,4,DLH,EDDF-LEMD\n"
                .as_bytes(),
            Path::new("routes.csv"),
        )
        .unwrap();
    let mut airports = AirportDb::default();
    airports
        .add(
            "Code,Name,ICAO,IATA,Location,CountryISO2,Latitude,Longitude,AltitudeFeet\n\
             EDDF,Frankfurt am Main Airport,EDDF,FRA,Frankfurt,DE,50.033333,8.570556,364\n\
             LEMD,Madrid Barajas,LEMD,MAD,Madrid,ES,40.471926,-3.56264,1998\n"
                .as_bytes(),
            Path::new("airports.csv"),
        )
        .unwrap();
    StaticData {
        aircraft,
        routes: routes.build(),
        airports,
    }
}

fn app(server: &MockServer) -> axum::Router {
    app_with(client(server))
}

fn app_with(client: Client) -> axum::Router {
    api::router(
        AppState::new(Arc::new(NotStarted), BuildInfo::from_crate())
            .with_aircraft(
                Arc::new(static_data()),
                Arc::new(FakeLive),
                RoutePlausibility::default(),
            )
            .with_routeset(
                client,
                RoutesetCacheSettings {
                    ttl: Duration::from_secs(3600),
                    capacity: NonZeroUsize::new(8).unwrap(),
                },
            ),
    )
}

async fn get(app: &axum::Router, uri: &str) -> Value {
    let response = app
        .clone()
        .oneshot(Request::get(uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&body).unwrap()
}

fn destination(body: &Value) -> &Value {
    &body["route"]["to"]["icao"]
}

/// The body names the local database as the route's source, not ADSB.lol.
fn assert_local_route(body: &Value) {
    assert_eq!(destination(body), "LEMD", "{body}");
    assert_eq!(
        body["sources"],
        json!(["OpenSky Network", "tar1090-db", source::STANDING_DATA])
    );
}

#[tokio::test]
async fn a_plausible_routeset_answer_wins_over_the_route_database() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path(ROUTESET))
        .and(body_json(
            json!({"planes": [{"callsign": "DLH4AB", "lat": 46.5, "lng": 5.0}]}),
        ))
        .respond_with(ok(&answer("DLH4AB", "EDDF-LEBL")))
        .expect(1)
        .mount(&server)
        .await;

    let body = get(&app(&server), "/api/v1/aircraft/3c6444").await;
    // The database says Madrid; ADSB.lol says Barcelona, and both are
    // plausible over eastern France.
    assert_eq!(
        body["route"],
        json!({
            "from": {"icao": "EDDF", "iata": "FRA", "name": "Frankfurt am Main Airport",
                     "lat": 50.03333, "lon": 8.57056},
            "to": {"icao": "LEBL", "iata": "BCN", "name": "Barcelona El Prat",
                   "lat": 41.29708, "lon": 2.07846},
        })
    );
    assert_eq!(
        body["sources"],
        json!(["OpenSky Network", "tar1090-db", "ADSB.lol (ODbL 1.0)"])
    );
}

#[tokio::test]
async fn an_implausible_routeset_answer_falls_back_to_the_route_database() {
    let server = MockServer::start().await;
    mount(&server, ok(&answer("DLH4AB", "KJFK-KLAX")), 1).await;
    let body = get(&app(&server), "/api/v1/aircraft/3c6444").await;
    assert_local_route(&body);
}

#[tokio::test]
async fn a_failed_routeset_call_falls_back_to_the_route_database() {
    let server = MockServer::start().await;
    mount(
        &server,
        ResponseTemplate::new(500).set_body_string("boom"),
        1,
    )
    .await;
    let body = get(&app(&server), "/api/v1/aircraft/3c6444").await;
    assert_local_route(&body);
}

#[tokio::test]
async fn a_slow_routeset_call_falls_back_to_the_route_database() {
    let server = MockServer::start().await;
    mount(
        &server,
        ok(&answer("DLH4AB", "EDDF-LEBL")).set_delay(Duration::from_secs(2)),
        1,
    )
    .await;
    let app = app_with(client_with(
        &server,
        Settings {
            routeset_timeout: Some(Duration::from_millis(100)),
            ..Settings::default()
        },
    ));
    let body = get(&app, "/api/v1/aircraft/3c6444").await;
    assert_local_route(&body);
}

#[tokio::test]
async fn no_routeset_answer_falls_back_to_the_route_database() {
    let server = MockServer::start().await;
    mount(&server, ResponseTemplate::new(201), 1).await;
    let body = get(&app(&server), "/api/v1/aircraft/3c6444").await;
    assert_local_route(&body);
}

#[tokio::test]
async fn a_cached_answer_avoids_a_second_call() {
    let server = MockServer::start().await;
    mount(&server, ok(&answer("DLH4AB", "EDDF-LEBL")), 1).await;
    let app = app(&server);

    for _ in 0..3 {
        let body = get(&app, "/api/v1/aircraft/3c6444").await;
        assert_eq!(destination(&body), "LEBL");
    }
}

#[tokio::test]
async fn a_cached_no_route_avoids_a_second_call_too() {
    let server = MockServer::start().await;
    mount(&server, ok(&json!([])), 1).await;
    let app = app(&server);

    for _ in 0..2 {
        assert_local_route(&get(&app, "/api/v1/aircraft/3c6444").await);
    }
}

#[tokio::test]
async fn a_429_falls_back_and_pauses_further_calls() {
    let server = MockServer::start().await;
    mount(
        &server,
        ResponseTemplate::new(429).insert_header("retry-after", "300"),
        1,
    )
    .await;
    let app = app(&server);

    // Failures are not cached, but the 429 pause keeps the second request
    // from reaching ADSB.lol.
    for _ in 0..2 {
        assert_local_route(&get(&app, "/api/v1/aircraft/3c6444").await);
    }
}

#[tokio::test]
async fn without_a_position_routeset_is_not_asked() {
    let server = MockServer::start().await;
    mount(&server, ok(&answer("DLH4AB", "EDDF-LEBL")), 0).await;
    let body = get(&app(&server), "/api/v1/aircraft/abc123").await;
    // The route database's entry, unchecked, as before.
    assert_eq!(destination(&body), "LEMD");
}

#[tokio::test]
async fn an_aircraft_that_is_not_live_is_not_looked_up() {
    let server = MockServer::start().await;
    mount(&server, ok(&answer("DLH4AB", "EDDF-LEBL")), 0).await;
    let response = app(&server)
        .oneshot(
            Request::get("/api/v1/aircraft/ffffff")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
}
