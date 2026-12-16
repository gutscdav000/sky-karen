//! Contract checks against the real ADSB.lol API.
//!
//! Ignored by default because they spend quota: 1 OpenSky states credit (to
//! find an airborne aircraft) and 3 ADSB.lol requests per run. Run with
//! `just test-live`, which needs the OpenSky credentials. `ADSB_LOL_API_KEY`
//! is used when set; without it the requests count against the keyless quota.
//!
//! These confirm ADSB.lol still behaves the way our fixtures and
//! `docs/providers/adsblol.md` assume.

use sky_karen::adsblol::{self, ApiKey, Settings, TraceSpan};
use sky_karen::domain::{BoundingBox, Icao24};
use sky_karen::opensky::{self, Area, Credentials, StatesQuery};

fn adsblol_client() -> adsblol::Client {
    let key = std::env::var("ADSB_LOL_API_KEY")
        .ok()
        .filter(|key| !key.is_empty())
        .map(|key| ApiKey::parse(&key).unwrap());
    adsblol::Client::new(Settings {
        api_key: key,
        ..Settings::default()
    })
    .unwrap()
}

/// An aircraft that is airborne now, found through OpenSky (the live source).
async fn airborne_aircraft() -> Icao24 {
    let id = std::env::var("OPENSKY_CLIENT_ID").expect("OPENSKY_CLIENT_ID is not set");
    let secret = std::env::var("OPENSKY_CLIENT_SECRET").expect("OPENSKY_CLIENT_SECRET is not set");
    let opensky = opensky::Client::new(Credentials::new(id, secret)).unwrap();
    // A 5° × 5° box around New York: busy, and costs 1 credit.
    let query = StatesQuery::latest(Area::Region(
        BoundingBox::new(38.0, -77.0, 43.0, -72.0).unwrap(),
    ));
    let snapshot = opensky.states(&query).await.unwrap();
    snapshot
        .states
        .iter()
        .filter(|s| !s.on_ground && s.position.is_some() && s.callsign.is_some())
        .map(|s| s.icao24)
        .next()
        .expect("expected an airborne aircraft near New York")
}

#[tokio::test]
#[ignore = "spends OpenSky credits and ADSB.lol quota"]
async fn traces_of_an_airborne_aircraft_decode() {
    let icao24 = airborne_aircraft().await;
    let client = adsblol_client();

    let recent = client
        .trace(icao24, TraceSpan::Recent)
        .await
        .unwrap()
        .expect("ADSB.lol should have a recent trace for an airborne aircraft");
    assert_eq!(recent.icao24, icao24);
    assert_ne!(recent.points, []);
    assert!(recent.points.windows(2).all(|w| w[0].time <= w[1].time));

    // The full trace is written a few minutes behind the recent one, so an
    // aircraft first seen minutes ago may not have one yet.
    if let Some(full) = client.trace(icao24, TraceSpan::Full).await.unwrap() {
        assert_eq!(full.icao24, icao24);
        assert_ne!(full.points, []);
        assert!(full.legs().count() >= 1);
    }
}

#[tokio::test]
#[ignore = "spends ADSB.lol quota"]
async fn an_invalid_key_is_rejected() {
    // Undocumented: ADSB.lol answers 401 here, while no key at all succeeds.
    let client = adsblol::Client::new(Settings {
        api_key: Some(ApiKey::parse("sky-karen-invalid-key").unwrap()),
        ..Settings::default()
    })
    .unwrap();
    let error = client
        .trace("a00001".parse().unwrap(), TraceSpan::Recent)
        .await
        .unwrap_err();
    assert!(matches!(error, adsblol::Error::InvalidApiKey), "{error:?}");
}
