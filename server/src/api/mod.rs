//! The HTTP API, `/api/v1`, as described by `contracts/api-v1.openapi.yaml`.
//!
//! [`router`] builds the routes without binding a port, so tests can call it
//! directly. [`serve`] runs it on a listener until a shutdown signal.

mod aircraft;
mod error;
mod live;
mod meta;
mod routeset;
mod stats;
mod status;
mod trace;

use std::future::Future;
use std::sync::Arc;

use axum::Router;
use axum::http::Uri;
use axum::routing::get;
use tokio::net::TcpListener;
use tower_http::compression::CompressionLayer;
use tower_http::trace::TraceLayer;

use crate::enrichment::{RoutePlausibility, StaticData};
use crate::stats::LatestStats;

pub use aircraft::{LiveFlight, LiveLookup, NoLiveData, source};
pub use error::ApiError;
pub use live::{LiveFeed, LiveResponse, VIEWER_ID_HEADER, server_status};
pub use meta::{LiveMeta, live_meta};
pub use routeset::{RouteSource, RoutesetCacheSettings};
pub use status::{
    BudgetStatus, BuildInfo, LastFetch, LiveHealth, NotStarted, PollIntervals, ServerStatus,
    StatusSource,
};
pub use trace::{LiveTrail, TraceCacheSettings, TraceSource};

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
    stats: Option<Arc<LatestStats>>,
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
            stats: None,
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

    /// Answers `/stats` from `latest`, which a
    /// [`StatsData`](crate::stats::StatsData) fills. Without this call,
    /// `/stats` answers `503`.
    #[must_use]
    pub fn with_stats(mut self, latest: Arc<LatestStats>) -> Self {
        self.stats = Some(latest);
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
    Router::new()
        .route("/api/v1/live", get(live::get_live))
        .route("/api/v1/stats", get(stats::get_stats))
        .route("/api/v1/status", get(status::get_status))
        .route("/api/v1/aircraft/{icao24}", get(aircraft::get_aircraft))
        .route("/api/v1/aircraft/{icao24}/trace", get(trace::get_trace))
        .fallback(unknown_route)
        .with_state(state)
        .layer(CompressionLayer::new().gzip(true))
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
