//! Measures `/api/v1/live` encoding for a busy sky: time and size of full
//! snapshots, cached copies, `bbox` responses and deltas; and the statistics
//! that each global snapshot costs.
//!
//! Run `just live-measure [aircraft] [data dir]` (defaults 9000 and `data`).
//! The aircraft are synthetic, spread over the globe with fixed pseudo-random
//! positions. If the enrichment files are in the data folder, `meta` is
//! filled from them; otherwise every `meta` is empty.
//!
//! Each figure is one request through the real router, gzip layer included,
//! so "gzip" times include compression. Nothing here calls OpenSky.

use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{Request, header};
use http_body_util::BodyExt;
use jiff::{SignedDuration, Timestamp};
use tower::ServiceExt;

use sky_karen::api::{self, AppState, BuildInfo, LiveFeed, NoLiveData, NotStarted};
use sky_karen::domain::{
    AircraftState, BoundingBox, Callsign, Heading, Icao24, Latitude, Longitude, Meters,
    MetersPerSecond, Position, PositionSource, Snapshot,
};
use sky_karen::enrichment::{
    AircraftDb, AirportDb, RouteDb, RoutePlausibility, StaticData, layout,
};
use sky_karen::live::governor::{Status, Tier};
use sky_karen::live::{AircraftStore, Intervals, LastFetch, LiveStatus, StoreConfig};
use sky_karen::stats::Stats;

struct Feed {
    store: RwLock<AircraftStore>,
    now: RwLock<Timestamp>,
}

impl LiveFeed for Feed {
    fn register(&self, _id: String, _view: BoundingBox, _selected: Option<Position>) {}

    fn live_status(&self) -> LiveStatus {
        LiveStatus {
            server_time: *self.now.read().unwrap(),
            status: Status::Ok,
            governor_status: Status::Ok,
            tier: Tier::Full,
            budgets: Vec::new(),
            last_fetch: LastFetch::default(),
            intervals: Intervals {
                overview: SignedDuration::from_secs(30),
                focus: None,
            },
            next_poll_s: 30,
            epoch: 0,
            viewers: 0,
        }
    }

    fn with_store(&self, read: &mut dyn FnMut(&AircraftStore)) {
        read(&self.store.read().unwrap());
    }
}

/// A small fixed pseudo-random generator, so every run measures the same sky.
struct Lcg(u64);

impl Lcg {
    fn unit(&mut self) -> f64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        #[allow(clippy::cast_precision_loss)]
        let value = (self.0 >> 11) as f64 / (1u64 << 53) as f64;
        value
    }
}

struct Plane {
    icao24: Icao24,
    callsign: Option<Callsign>,
    lat: f64,
    lon: f64,
    track: f64,
}

fn planes(count: u32, rng: &mut Lcg) -> Vec<Plane> {
    let airlines = [
        "DLH", "RYR", "BAW", "AAL", "UAL", "DAL", "AFR", "KLM", "EZY", "SWA",
    ];
    (0..count)
        .map(|i| {
            let airline = airlines[(i as usize) % airlines.len()];
            Plane {
                icao24: Icao24::new(0x40_0000 + i * 37).expect("a valid address"),
                callsign: Callsign::new(&format!("{airline}{}", 100 + i % 9000)),
                lat: rng.unit() * 140.0 - 70.0,
                lon: rng.unit() * 359.0 - 179.5,
                track: rng.unit() * 359.9,
            }
        })
        .collect()
}

fn snapshot(planes: &[Plane], time: Timestamp, step: f64) -> Snapshot {
    let states = planes
        .iter()
        .map(|p| {
            // About 7 km along the track per step: 230 m/s for 30 s.
            let lat = (p.lat + step * 0.063 * p.track.to_radians().cos()).clamp(-89.0, 89.0);
            let lon = (p.lon + step * 0.063 * p.track.to_radians().sin()).clamp(-179.9, 179.9);
            AircraftState {
                icao24: p.icao24,
                callsign: p.callsign.clone(),
                origin_country: None,
                last_position_at: Some(time - SignedDuration::from_secs(3)),
                last_contact_at: time,
                position: Some(Position {
                    latitude: Latitude::from_degrees(lat).unwrap(),
                    longitude: Longitude::from_degrees(lon).unwrap(),
                }),
                barometric_altitude: Some(Meters(10_668.0)),
                geometric_altitude: Some(Meters(10_972.8)),
                on_ground: false,
                ground_speed: Some(MetersPerSecond(231.5)),
                true_track: Heading::from_degrees(p.track),
                vertical_rate: Some(MetersPerSecond(0.0)),
                squawk: None,
                special_purpose_indicator: false,
                position_source: Some(PositionSource::AdsB),
                category: None,
            }
        })
        .collect();
    Snapshot { time, states }
}

fn static_data(dir: &Path) -> StaticData {
    StaticData {
        aircraft: AircraftDb::load(&dir.join(layout::AIRCRAFT)).unwrap_or_default(),
        routes: RouteDb::load_dir(&dir.join(layout::ROUTES)).unwrap_or_default(),
        airports: AirportDb::load_dir(&dir.join(layout::AIRPORTS)).unwrap_or_default(),
    }
}

struct Measured {
    elapsed: Duration,
    bytes: usize,
}

async fn request(app: &axum::Router, path: &str, gzip: bool) -> Measured {
    let mut builder = Request::get(path);
    if gzip {
        builder = builder.header(header::ACCEPT_ENCODING, "gzip");
    }
    let start = Instant::now();
    let response = app
        .clone()
        .oneshot(builder.body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert!(
        response.status().is_success(),
        "{path}: {}",
        response.status()
    );
    let body = response.into_body().collect().await.unwrap().to_bytes();
    Measured {
        elapsed: start.elapsed(),
        bytes: body.len(),
    }
}

fn report(label: &str, m: &Measured) {
    #[allow(clippy::cast_precision_loss)]
    let kib = m.bytes as f64 / 1024.0;
    println!(
        "{label:<44} {:>8.2} ms {:>10.1} KiB",
        m.elapsed.as_secs_f64() * 1000.0,
        kib
    );
}

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let count: u32 = args.next().and_then(|a| a.parse().ok()).unwrap_or(9_000);
    let dir = PathBuf::from(args.next().unwrap_or_else(|| "data".into()));
    let data = static_data(&dir);
    println!(
        "{count} aircraft; enrichment: {} aircraft, {} routes from {}",
        data.aircraft.len(),
        data.routes.len(),
        dir.display()
    );

    let mut rng = Lcg(42);
    let planes = planes(count, &mut rng);
    let t0 = Timestamp::from_second(1_797_432_608).unwrap();
    let feed = Arc::new(Feed {
        store: RwLock::new(AircraftStore::new(StoreConfig::default())),
        now: RwLock::new(t0),
    });
    feed.store
        .write()
        .unwrap()
        .ingest(&snapshot(&planes, t0, 0.0));
    let data = Arc::new(data);
    // The first run also unpacks the country grid.
    for run in ["first", "next"] {
        let start = Instant::now();
        let stats = Stats::compute(&feed.store.read().unwrap(), &data, t0, 0);
        let measured = Measured {
            elapsed: start.elapsed(),
            bytes: serde_json::to_vec(&stats).unwrap().len(),
        };
        report(&format!("statistics of the snapshot, {run} run"), &measured);
    }
    let app = api::router(
        AppState::new(Arc::new(NotStarted), BuildInfo::from_crate())
            .with_aircraft(data, Arc::new(NoLiveData), RoutePlausibility::default())
            .with_live(feed.clone()),
    );

    println!("{:<44} {:>11} {:>14}", "request", "time", "body");
    report(
        "full, world, first of epoch (builds table)",
        &request(&app, "/api/v1/live", false).await,
    );
    report(
        "full, world, cached",
        &request(&app, "/api/v1/live", false).await,
    );
    report(
        "full, world, cached, gzip",
        &request(&app, "/api/v1/live", true).await,
    );
    let europe = "/api/v1/live?bbox=-10,35,30,60";
    report("full, bbox Europe", &request(&app, europe, false).await);
    report(
        "full, bbox Europe, gzip",
        &request(&app, europe, true).await,
    );

    let t1 = t0 + SignedDuration::from_secs(30);
    feed.store
        .write()
        .unwrap()
        .ingest(&snapshot(&planes, t1, 1.0));
    *feed.now.write().unwrap() = t1;
    report(
        "delta, world, first of epoch (builds table)",
        &request(&app, "/api/v1/live?since=1", false).await,
    );
    report(
        "delta, world, cached, gzip",
        &request(&app, "/api/v1/live?since=1", true).await,
    );
    report(
        "delta, bbox Europe, gzip",
        &request(&app, &format!("{europe}&since=1"), true).await,
    );
    report(
        "full, world, gzip (new epoch)",
        &request(&app, "/api/v1/live", true).await,
    );
}
