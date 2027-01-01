//! The HTTP API, `/api/v1`, as described by `contracts/api-v1.openapi.yaml`.
//!
//! [`router`] builds the routes without binding a port, so tests can call it
//! directly. [`serve`] runs it on a listener until a shutdown signal.

mod aircraft;
mod client_ip;
mod error;
mod live;
mod meta;
mod rate_limit;
mod routeset;
mod status;
mod trace;

use std::future::Future;
use std::sync::Arc;

use axum::Router;
use axum::http::Uri;
use axum::middleware::from_fn_with_state;
use axum::routing::get;
use tokio::net::TcpListener;
use tower_http::compression::CompressionLayer;
use tower_http::trace::TraceLayer;

use crate::enrichment::{RoutePlausibility, StaticData};

pub use aircraft::{LiveFlight, LiveLookup, NoLiveData, source};
pub(crate) use client_ip::client_ip;
pub use error::ApiError;
pub use live::{LiveFeed, LiveResponse, VIEWER_ID_HEADER, server_status};
pub use meta::{LiveMeta, live_meta};
pub use rate_limit::{Rate, RateLimiter, RateLimits};
pub use routeset::{RouteSource, RoutesetCacheSettings};
pub use status::{
    BudgetStatus, BuildInfo, LastFetch, LiveHealth, NotStarted, PollIntervals, ServerStatus,
    StatusSource,
};
pub use trace::{LiveTrail, TraceCacheSettings, TraceSource};

// Route patterns that `rate_limit` tells apart.
const STATUS_PATH: &str = "/api/v1/status";
const AIRCRAFT_PATH: &str = "/api/v1/aircraft/{icao24}";
const TRACE_PATH: &str = "/api/v1/aircraft/{icao24}/trace";

/// What the handlers share.
#[derive(Clone)]
pub struct AppState {
    status: Arc<dyn StatusSource>,
    build: Arc<BuildInfo>,
    aircraft: Arc<aircraft::AircraftSources>,
    live: Option<Arc<live::LiveEndpoint>>,
    routeset: Option<Arc<routeset::RoutesetLookup>>,
    trace: Option<Arc<trace::TraceLookup>>,
    trail: Option<Arc<dyn LiveTrail>>,
    rate_limit: Option<Arc<RateLimiter>>,
}

impl AppState {
    /// State whose `/status` answers come from `status`.
    ///
    /// `/aircraft` starts with empty static data and [`NoLiveData`], so it
    /// answers 404 for every address until [`with_aircraft`](Self::with_aircraft)
    /// supplies data.
    pub fn new(status: Arc<dyn StatusSource>, build: BuildInfo) -> Self {
        Self {
            status,
            build: Arc::new(build),
            aircraft: Arc::default(),
            live: None,
            routeset: None,
            trace: None,
            trail: None,
            rate_limit: None,
        }
    }

    /// Answers `/live` from `feed`. Without it, `/live` answers `503`.
    #[must_use]
    pub fn with_live(mut self, feed: Arc<dyn LiveFeed>) -> Self {
        self.live = Some(Arc::new(live::LiveEndpoint::new(feed)));
        self
    }

    /// Answers `/aircraft` from `data` (registration, type, routes,
    /// airports) and `live` (current callsign and position), with routes
    /// checked by `plausibility`.
    #[must_use]
    pub fn with_aircraft(
        mut self,
        data: Arc<StaticData>,
        live: Arc<dyn LiveLookup>,
        plausibility: RoutePlausibility,
    ) -> Self {
        self.aircraft = Arc::new(aircraft::AircraftSources {
            data,
            live,
            plausibility,
        });
        self
    }

    /// Refines `/aircraft` routes with ADSB.lol's free routeset endpoint.
    ///
    /// When the live lookup knows the aircraft's callsign and position,
    /// `/aircraft` asks `client` for the route (answers cached per callsign
    /// by `cache`) and shows it if it passes the plausibility check.
    /// Otherwise, and on any failure, it shows the local route database's
    /// route. Without this call, only the local database is used.
    #[must_use]
    pub fn with_routeset(mut self, client: impl RouteSource, cache: RoutesetCacheSettings) -> Self {
        self.routeset = Some(Arc::new(routeset::RoutesetLookup::new(client, cache)));
        self
    }

    /// Answers `/aircraft/{icao24}/trace` from ADSB.lol's trace endpoint,
    /// through a cache set up by `cache`, and adds the client's daily
    /// budget to `/status` as provider `adsblol`, bucket `trace`. Without
    /// this call, the trace endpoint answers `503 upstream_unavailable`.
    #[must_use]
    pub fn with_trace(mut self, client: impl TraceSource, cache: TraceCacheSettings) -> Self {
        self.trace = Some(Arc::new(trace::TraceLookup::new(client, cache)));
        self
    }

    /// Appends `trail`, the live service's recent positions, to every
    /// `/aircraft/{icao24}/trace` answer: the points newer than ADSB.lol's
    /// last one, which add `OpenSky Network` to `sources` and
    /// `attribution`. Without this call, the trace is ADSB.lol's alone.
    #[must_use]
    pub fn with_trail(mut self, trail: Arc<dyn LiveTrail>) -> Self {
        self.trail = Some(trail);
        self
    }

    /// Answers a request over the limits of `limiter` with `429
    /// rate_limited`, before its handler runs, and adds the limiter's counts
    /// to `/status`. Without this call, nothing is limited.
    #[must_use]
    pub fn with_rate_limit(mut self, limiter: RateLimiter) -> Self {
        self.rate_limit = Some(Arc::new(limiter));
        self
    }
}

impl std::fmt::Debug for AppState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppState")
            .field("build", &self.build)
            .finish_non_exhaustive()
    }
}

/// The `/api/v1` routes, with gzip compression and request logging.
///
/// Every path that no route matches gets `404 not_found` in the contract's
/// error shape.
pub fn router(state: AppState) -> Router {
    routes(state).layer(TraceLayer::new_for_http())
}

/// The `/api/v1` routes with gzip compression, without a request span
/// layer: [`router`] adds the plain one, and the telemetry module adds one
/// that joins the client's trace.
pub fn routes(state: AppState) -> Router {
    let rate_limit = state.rate_limit.clone();
    let routes = Router::new()
        .route("/api/v1/live", get(live::get_live))
        .route(STATUS_PATH, get(status::get_status))
        .route(AIRCRAFT_PATH, get(aircraft::get_aircraft))
        .route(TRACE_PATH, get(trace::get_trace))
        .fallback(unknown_route)
        .with_state(state)
        .layer(CompressionLayer::new().gzip(true));
    match rate_limit {
        // Around everything above, so a new route is limited by default.
        Some(limiter) => routes.layer(from_fn_with_state(limiter, rate_limit::enforce)),
        None => routes,
    }
}

async fn unknown_route(uri: Uri) -> ApiError {
    ApiError::NotFound(format!("no route for {}", uri.path()))
}

/// Serves `router` on `listener` until `shutdown` completes, then finishes
/// the requests in flight and returns. Handlers see each client's address
/// as `ConnectInfo<SocketAddr>`.
///
/// # Errors
///
/// Returns the I/O error that stopped the server.
pub async fn serve(
    listener: TcpListener,
    router: Router,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await
}

/// Completes on Ctrl-C, or on SIGTERM on Unix.
pub async fn shutdown_signal() {
    let ctrl_c = async {
        if let Err(error) = tokio::signal::ctrl_c().await {
            tracing::error!(%error, "cannot listen for Ctrl-C");
            std::future::pending::<()>().await;
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(error) => {
                tracing::error!(%error, "cannot listen for SIGTERM");
                std::future::pending::<()>().await;
            }
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => tracing::info!("Ctrl-C received, shutting down"),
        () = terminate => tracing::info!("SIGTERM received, shutting down"),
    }
}
