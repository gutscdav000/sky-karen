//! Contract checks against the real OpenSky API.
//!
//! Ignored by default because they spend credits (about 1 states credit and up
//! to 8 tracks credits per run). Run with `just test-live`, which needs
//! `OPENSKY_CLIENT_ID` and `OPENSKY_CLIENT_SECRET` in the environment.
//!
//! These confirm OpenSky still behaves the way our fixtures and
//! `docs/providers/opensky.md` assume.

use sky_karen::core::{BoundingBox, Icao24};
use sky_karen::opensky::{Area, Bucket, Client, Credentials, StatesQuery};

fn client() -> Client {
    let id = std::env::var("OPENSKY_CLIENT_ID").expect("OPENSKY_CLIENT_ID is not set");
    let secret = std::env::var("OPENSKY_CLIENT_SECRET").expect("OPENSKY_CLIENT_SECRET is not set");
    Client::new(Credentials::new(id, secret)).unwrap()
}

/// A 5° × 5° box around New York: busy, and costs 1 credit.
fn new_york() -> StatesQuery {
    StatesQuery::latest(Area::Region(
        BoundingBox::new(38.0, -77.0, 43.0, -72.0).unwrap(),
    ))
}

#[tokio::test]
#[ignore = "spends OpenSky credits"]
async fn region_snapshot_decodes_and_reports_credits() {
    let client = client();
    let query = new_york();
    assert_eq!(query.cost(), 1);

    let snapshot = client.states(&query).await.unwrap();
    assert!(
        !snapshot.states.is_empty(),
        "expected traffic near New York"
    );
    assert!(snapshot.states.iter().any(|s| s.position.is_some()));
    assert!(snapshot.states.iter().any(|s| s.callsign.is_some()));
    assert!(client.remaining_credits(Bucket::States).is_some());
}

#[tokio::test]
#[ignore = "spends OpenSky credits"]
async fn live_track_of_an_airborne_aircraft_decodes() {
    let client = client();
    let snapshot = client.states(&new_york()).await.unwrap();
    let airborne = snapshot
        .states
        .iter()
        .find(|s| !s.on_ground && s.position.is_some())
        .expect("expected an airborne aircraft near New York");

    // OpenSky may not have built a track yet for a just-detected flight.
    if let Some(track) = client.live_track(airborne.icao24).await.unwrap() {
        assert_eq!(track.icao24, airborne.icao24);
        assert!(!track.waypoints.is_empty());
        assert!(track.started_at <= track.ended_at);
    }
    assert!(client.remaining_credits(Bucket::Tracks).is_some());
}

#[tokio::test]
#[ignore = "spends OpenSky credits"]
async fn live_track_of_an_unknown_aircraft_is_none() {
    // Address 000000 is not assigned to any aircraft.
    let track = client().live_track(Icao24::new(0).unwrap()).await.unwrap();
    assert_eq!(track, None);
}
