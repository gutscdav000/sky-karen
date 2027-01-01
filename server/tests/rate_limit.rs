//! The request limits of `/api/v1`, through the router: what a throttled
//! request gets, whose limit it counts against, and that it reaches neither
//! the viewer registry nor ADSB.lol.
//!
//! The limits use the real clock here, so the tests use rates so low that no
//! token comes back while they run. `src/api/rate_limit.rs` tests refill,
//! expiry and concurrency with its own clock.

use std::future::Future;
use std::net::SocketAddr;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;

use sky_karen::adsblol::{self, Trace, TraceSpan};
use sky_karen::api::{
    self, AppState, BuildInfo, LiveFeed, NotStarted, Rate, RateLimiter, RateLimits,
    TraceCacheSettings, TraceSource,
};
use sky_karen::domain::{BoundingBox, Icao24, Position, Snapshot};
use sky_karen::live::governor::Poll;
use sky_karen::live::{AircraftStore, LiveConfig, LiveService, LiveStatus, StatesSource};
use sky_karen::opensky::Error;

/// An address in one of Cloudflare's published ranges.
const CLOUDFLARE: &str = "173.245.48.9";

/// Counts the history requests that reach ADSB.lol; it has no trace.
struct CountingTraces(Arc<AtomicUsize>);

impl TraceSource for CountingTraces {
    fn trace(
        &self,
        _icao24: Icao24,
        _span: TraceSpan,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Trace>, adsblol::Error>> + Send + '_>> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Box::pin(std::future::ready(Ok(None)))
    }

    fn daily_request_limit(&self) -> u32 {
        500
    }

    fn remaining_requests(&self) -> u32 {
        500
    }
}

struct NoStates;

impl StatesSource for NoStates {
    fn states(&self, _poll: &Poll) -> impl Future<Output = Result<Snapshot, Error>> + Send {
        // The polling loop does not run in these tests.
        std::future::pending()
    }

    fn remaining_credits(&self) -> Option<u32> {
        None
    }
}

/// Counts the viewers that reach the governor's demand registry.
struct CountingFeed {
    registered: Arc<AtomicUsize>,
    live: LiveService<NoStates>,
}

impl LiveFeed for CountingFeed {
    fn register(&self, _id: String, _view: BoundingBox, _selected: Option<Position>) {
        self.registered.fetch_add(1, Ordering::SeqCst);
    }

    fn live_status(&self) -> LiveStatus {
        self.live.status()
    }

    fn with_store(&self, read: &mut dyn FnMut(&AircraftStore)) {
        self.live.read_store(|store| read(store));
    }
}

struct Server {
    router: Router,
    viewers: Arc<AtomicUsize>,
    traces: Arc<AtomicUsize>,
}

/// One request a minute with this burst.
fn burst(n: u32) -> Rate {
    Rate::new(1, n).unwrap()
}

/// Limits that never bind unless a test lowers one.
fn wide() -> RateLimits {
    RateLimits {
        client: burst(1000),
        client_lookups: burst(1000),
        total: burst(1000),
        total_lookups: burst(1000),
        ..RateLimits::default()
    }
}

fn server(limits: RateLimits) -> Server {
    let viewers = Arc::new(AtomicUsize::new(0));
    let traces = Arc::new(AtomicUsize::new(0));
    let feed = CountingFeed {
        registered: Arc::clone(&viewers),
        live: LiveService::new(NoStates, LiveConfig::default(), 1).unwrap(),
    };
    let state = AppState::new(Arc::new(NotStarted), BuildInfo::from_crate())
        .with_live(Arc::new(feed))
        .with_trace(
            CountingTraces(Arc::clone(&traces)),
            TraceCacheSettings::default(),
        )
        .with_rate_limit(RateLimiter::new(limits));
    Server {
        router: api::router(state),
        viewers,
        traces,
    }
}

struct Reply {
    status: StatusCode,
    headers: HeaderMap,
    body: Value,
}

impl Server {
    /// `GET path` from a connection of `peer`, with these headers.
    async fn get(&self, peer: &str, path: &str, headers: &[(&str, &str)]) -> Reply {
        let mut request = Request::get(path);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let mut request = request.body(Body::empty()).unwrap();
        request
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::new(peer.parse().unwrap(), 5000)));
        let response = self.router.clone().oneshot(request).await.unwrap();
        let (parts, body) = response.into_parts();
        let bytes = body.collect().await.unwrap().to_bytes();
        Reply {
            status: parts.status,
            headers: parts.headers,
            body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        }
    }

    /// A `/live` request as Caddy passes it on: from loopback, with the
    /// address that connected to Caddy and what `CF-Connecting-IP` claims.
    async fn live_via_caddy(&self, connected: &str, claimed: &str) -> StatusCode {
        let headers = [
            ("x-forwarded-for", connected),
            ("cf-connecting-ip", claimed),
        ];
        self.get("127.0.0.1", "/api/v1/live", &headers).await.status
    }
}

const LIMITED: StatusCode = StatusCode::TOO_MANY_REQUESTS;
/// `/live` without a snapshot: the request got past the limits.
const PASSED: StatusCode = StatusCode::SERVICE_UNAVAILABLE;

#[tokio::test]
async fn a_throttled_request_gets_429_and_when_to_retry() {
    let server = server(RateLimits {
        client: burst(2),
        ..wide()
    });
    for _ in 0..2 {
        let reply = server.get("192.0.2.1", "/api/v1/live", &[]).await;
        assert_eq!(reply.status, PASSED);
    }
    let reply = server.get("192.0.2.1", "/api/v1/live", &[]).await;
    assert_eq!(reply.status, LIMITED);
    // Not a capacity or budget error: its own code.
    assert_eq!(reply.body["error"]["code"], "rate_limited");
    // One token a minute: the next is at most 60 s away, and not now.
    let header: u64 = reply.headers["retry-after"]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((55..=60).contains(&header), "Retry-After: {header}");
    assert_eq!(reply.body["error"]["retry_after_s"], json!(header));
    // The refused request registered no viewer, so it starts no poll.
    assert_eq!(server.viewers.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn the_429_body_is_the_contract_s() {
    let server = server(RateLimits {
        client: burst(1),
        ..wide()
    });
    server.get("192.0.2.1", "/api/v1/live", &[]).await;
    let reply = server.get("192.0.2.1", "/api/v1/live", &[]).await;
    assert_eq!(reply.status, LIMITED);

    let contract = Path::new(env!("CARGO_MANIFEST_DIR")).join("../contracts/api-v1.openapi.yaml");
    let Ok(text) = std::fs::read_to_string(contract) else {
        eprintln!("skipping: contract not found");
        return;
    };
    let mut root: Value = serde_norway::from_str(&text).unwrap();
    root["$schema"] = json!("https://json-schema.org/draft/2020-12/schema");
    root["$ref"] = json!("#/components/schemas/ErrorRateLimited");
    let validator = jsonschema::validator_for(&root).unwrap();
    assert!(validator.is_valid(&reply.body), "{}", reply.body);
}

#[tokio::test]
async fn one_client_at_its_limit_does_not_slow_another() {
    let server = server(RateLimits {
        client: burst(1),
        ..wide()
    });
    assert_eq!(
        server.get("192.0.2.1", "/api/v1/live", &[]).await.status,
        PASSED
    );
    assert_eq!(
        server.get("192.0.2.1", "/api/v1/live", &[]).await.status,
        LIMITED
    );
    assert_eq!(
        server.get("192.0.2.2", "/api/v1/live", &[]).await.status,
        PASSED
    );
}

#[tokio::test]
async fn a_new_viewer_id_does_not_buy_a_new_limit() {
    let server = server(RateLimits {
        client: burst(1),
        ..wide()
    });
    let first = [("x-viewer-id", "one")];
    let second = [("x-viewer-id", "two")];
    let reply = server.get("192.0.2.1", "/api/v1/live", &first).await;
    assert_eq!(reply.status, PASSED);
    let reply = server.get("192.0.2.1", "/api/v1/live", &second).await;
    assert_eq!(reply.status, LIMITED);
}

#[tokio::test]
async fn visitors_behind_cloudflare_have_their_own_limits() {
    let server = server(RateLimits {
        client: burst(1),
        ..wide()
    });
    assert_eq!(
        server.live_via_caddy(CLOUDFLARE, "203.0.113.1").await,
        PASSED
    );
    assert_eq!(
        server.live_via_caddy(CLOUDFLARE, "203.0.113.1").await,
        LIMITED
    );
    assert_eq!(
        server.live_via_caddy(CLOUDFLARE, "203.0.113.2").await,
        PASSED
    );
}

#[tokio::test]
async fn forged_forwarding_headers_do_not_buy_a_new_limit() {
    let server = server(RateLimits {
        client: burst(1),
        ..wide()
    });
    // Straight to the droplet, past Cloudflare: Caddy names the caller.
    assert_eq!(
        server.live_via_caddy("198.51.100.7", "203.0.113.1").await,
        PASSED
    );
    assert_eq!(
        server.live_via_caddy("198.51.100.7", "203.0.113.2").await,
        LIMITED
    );
    // Only the last hop is Caddy's own; what stands before it is a claim.
    assert_eq!(
        server
            .live_via_caddy("203.0.113.3, 198.51.100.7", "203.0.113.3")
            .await,
        LIMITED
    );
    // Not through the local proxy at all: no header counts.
    let forged = [
        ("x-forwarded-for", CLOUDFLARE),
        ("cf-connecting-ip", "203.0.113.4"),
    ];
    let reply = server.get("192.0.2.1", "/api/v1/live", &forged).await;
    assert_eq!(reply.status, PASSED);
    let reply = server.get("192.0.2.1", "/api/v1/live", &[]).await;
    assert_eq!(reply.status, LIMITED);
}

#[tokio::test]
async fn one_ipv6_network_is_one_client() {
    let server = server(RateLimits {
        client: burst(1),
        ..wide()
    });
    let get = async |peer| server.get(peer, "/api/v1/live", &[]).await.status;
    assert_eq!(get("2001:db8:1:1::1").await, PASSED);
    assert_eq!(get("2001:db8:1:1:ffff::2").await, LIMITED);
    assert_eq!(get("2001:db8:1:2::1").await, PASSED);
}

#[tokio::test]
async fn throttled_lookups_never_reach_adsblol_and_leave_live_alone() {
    let server = server(RateLimits {
        client_lookups: burst(3),
        ..wide()
    });
    let mut limited = 0;
    for n in 0..50 {
        let path = format!("/api/v1/aircraft/{n:06x}/trace");
        let reply = server.get("192.0.2.1", &path, &[]).await;
        limited += usize::from(reply.status == LIMITED);
    }
    assert_eq!(limited, 47);
    assert_eq!(server.traces.load(Ordering::SeqCst), 3);
    // Details share that limit; polling has its own.
    let details = "/api/v1/aircraft/3c6444";
    assert_eq!(server.get("192.0.2.1", details, &[]).await.status, LIMITED);
    let live = server.get("192.0.2.1", "/api/v1/live", &[]).await;
    assert_eq!(live.status, PASSED);
}

#[tokio::test]
async fn all_clients_together_stay_under_the_total() {
    let server = server(RateLimits {
        total: burst(5),
        ..wide()
    });
    let mut passed = 0;
    for n in 0..20 {
        let peer = format!("192.0.2.{n}");
        let reply = server.get(&peer, "/api/v1/live", &[]).await;
        passed += usize::from(reply.status == PASSED);
    }
    assert_eq!(passed, 5);
    // Operators can still see why.
    let status = server.get("198.51.100.1", "/api/v1/status", &[]).await;
    assert_eq!(status.status, StatusCode::OK);
}

#[tokio::test]
async fn unknown_paths_count_too() {
    let server = server(RateLimits {
        client: burst(1),
        ..wide()
    });
    let get = async || server.get("192.0.2.1", "/api/v1/nope", &[]).await.status;
    assert_eq!(get().await, StatusCode::NOT_FOUND);
    assert_eq!(get().await, LIMITED);
}

#[tokio::test]
async fn status_reports_counts_and_no_address() {
    let server = server(RateLimits {
        client: burst(2),
        total: burst(3),
        max_clients: std::num::NonZeroUsize::new(7).unwrap(),
        ..wide()
    });
    for _ in 0..4 {
        server.get("192.0.2.1", "/api/v1/live", &[]).await; // 2 pass, 2 over the client's limit
    }
    for peer in ["192.0.2.2", "192.0.2.3", "192.0.2.4"] {
        server.get(peer, "/api/v1/live", &[]).await; // 1 passes, 2 over the total
    }
    let reply = server.get("192.0.2.2", "/api/v1/status", &[]).await;
    assert_eq!(
        reply.body["rate_limit"],
        json!({
            "allowed": 4, // the status request too
            "throttled_client": 2,
            "throttled_total": 2,
            "clients": 2,
            "clients_limit": 7,
            "evicted": 0,
        })
    );
    assert!(!reply.body.to_string().contains("192.0.2."));
}
