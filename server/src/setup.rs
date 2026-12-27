//! Builds the application's dependencies from a [`Config`].
//!
//! This is the one place that knows how the pieces are wired together.

use std::error::Error as StdError;
use std::future::Future;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;

use jiff::Timestamp;
use thiserror::Error;
use tokio::runtime::Handle;
use tracing_subscriber::Layer as _;
use tracing_subscriber::layer::SubscriberExt as _;
use tracing_subscriber::util::SubscriberInitExt as _;

use crate::config::{Config, LogFormat, LoggingConfig, OpenSkyConfig};
use sky_karen::adsblol;
use sky_karen::api::{
    self, AppState, BuildInfo, LiveFeed, LiveLookup, LiveTrail, RouteSource, RoutesetCacheSettings,
    TraceCacheSettings, TraceSource,
};
use sky_karen::domain::Snapshot;
use sky_karen::enrichment::{
    AircraftDb, AirportDb, LoadError, RouteDb, RoutePlausibility, StaticData, layout,
};
use sky_karen::live::governor::{InvalidConfig, Poll};
use sky_karen::live::{LiveConfig, LiveService, StatesSource};
use sky_karen::opensky::{self, Client};
use sky_karen::stats::{LatestStats, StatsData};
use sky_karen::telemetry::{
    self, ExportError, PollSpans, Relay, Telemetry, TracedLiveData, TracedLiveFeed,
    TracedLiveLookup, TracedLiveTrail, TracedRouteSource, TracedStatesSource, TracedTraceSource,
};

/// The constructed application: every dependency, ready to use.
#[derive(Debug)]
pub(crate) struct App {
    /// The OpenSky Network client.
    pub opensky: Client,
    /// The ADSB.lol client, for history.
    pub adsblol: adsblol::Client,
    /// The live service: the governor, the viewer registry and the aircraft
    /// store. The router reads it; it does not poll until
    /// [`LiveService::spawn`] starts it inside a tokio runtime.
    pub live: Arc<LiveService<Source>>,
    /// The HTTP API routes, and the span relay while tracing is on.
    pub router: axum::Router,
    /// Where the HTTP server listens.
    pub http_bind_addr: SocketAddr,
    /// The span exporter while tracing is on. Shut it down after the server
    /// stops, so the last spans are sent.
    pub telemetry: Option<Telemetry>,
}

/// Why [`setup`] failed.
#[derive(Debug, Error)]
pub(crate) enum SetupError {
    /// The global log subscriber could not be installed.
    #[error("could not initialize logging")]
    Logging(#[source] Box<dyn StdError + Send + Sync>),

    /// The OpenSky client could not be built.
    #[error("could not build the OpenSky client")]
    OpenSky(#[from] opensky::Error),

    /// The ADSB.lol client could not be built.
    #[error("could not build the ADSB.lol client")]
    AdsbLol(#[from] adsblol::Error),

    /// The live settings were rejected.
    #[error("could not build the live service")]
    Live(#[from] InvalidConfig),

    /// The span exporter could not be built.
    #[error("could not start tracing")]
    Telemetry(#[from] ExportError),

    /// The span relay could not be built.
    #[error("could not build the span relay")]
    Relay(#[source] reqwest::Error),
}

/// Installs logging and constructs the application from `config`.
///
/// When `config.tracing` is set, it also starts the span exporter, and the
/// application reads its ports through the `Traced*` adapters of
/// [`telemetry`]; otherwise it uses the plain adapters and nothing traces.
/// Call it inside the tokio runtime: the exporter sends from it.
///
/// # Errors
///
/// Returns [`SetupError`] if logging is already initialized or a dependency
/// rejects its configuration.
pub(crate) fn setup(config: Config) -> Result<App, SetupError> {
    let telemetry = config
        .tracing
        .as_ref()
        .map(|settings| Telemetry::start(settings, Handle::current()))
        .transpose()?;
    init_logging(config.logging, telemetry.as_ref())?;
    let opensky = build_opensky(config.opensky)?;
    let adsblol = adsblol::Client::new(config.adsblol)?;
    let data = Arc::new(load_static_data(&config.enrichment_data_dir));
    let caches = (config.routeset_cache, config.trace_cache);
    let stats = Arc::new(LatestStats::default());
    let with_stats = |inner| StatsData::new(inner, data.clone(), stats.clone());
    let (live, router) = match &config.tracing {
        None => {
            let live = Arc::new(
                build_live(Source::Plain(opensky.clone()), config.live)?.map_data(with_stats),
            );
            let ports = Ports {
                feed: live.clone(),
                lookup: live.clone(),
                trail: live.clone(),
                routes: adsblol.clone(),
                traces: adsblol.clone(),
            };
            (
                live.clone(),
                api::router(app_state(&live, ports, data, caches).with_stats(stats)),
            )
        }
        Some(settings) => {
            let spans = Arc::new(PollSpans::default());
            let source = TracedStatesSource::new(opensky.clone(), spans.clone());
            let live = Arc::new(
                build_live(Source::Traced(source), config.live)?
                    .map_data(with_stats)
                    .map_data(|inner| TracedLiveData::new(inner, spans.clone())),
            );
            let ports = Ports {
                feed: Arc::new(TracedLiveFeed::new(live.clone(), spans)),
                lookup: Arc::new(TracedLiveLookup::new(live.clone())),
                trail: Arc::new(TracedLiveTrail::new(live.clone())),
                routes: TracedRouteSource::new(adsblol.clone()),
                traces: TracedTraceSource::new(adsblol.clone()),
            };
            let relay = Arc::new(Relay::new(settings).map_err(SetupError::Relay)?);
            let routes = api::routes(app_state(&live, ports, data, caches).with_stats(stats))
                .merge(relay.routes());
            (live, telemetry::traced_router(routes))
        }
    };
    Ok(App {
        live,
        opensky,
        adsblol,
        router,
        http_bind_addr: config.http_bind_addr,
        telemetry,
    })
}

/// The adapters the HTTP API reads through: the live service and the
/// ADSB.lol client themselves, or their traced wrappers.
struct Ports<R, T> {
    feed: Arc<dyn LiveFeed>,
    lookup: Arc<dyn LiveLookup>,
    trail: Arc<dyn LiveTrail>,
    routes: R,
    traces: T,
}

fn app_state<R: RouteSource, T: TraceSource>(
    live: &Arc<LiveService<Source>>,
    ports: Ports<R, T>,
    data: Arc<StaticData>,
    (routeset_cache, trace_cache): (RoutesetCacheSettings, TraceCacheSettings),
) -> AppState {
    AppState::new(live.clone(), build_info())
        .with_aircraft(data, ports.lookup, RoutePlausibility::default())
        .with_live(ports.feed)
        // Free and only for the selected aircraft; it does not spend
        // the daily budget that history requests use.
        .with_routeset(ports.routes, routeset_cache)
        // Spends the daily ADSB.lol budget, one request per cache miss.
        .with_trace(ports.traces, trace_cache)
        // Free: the trail comes from the OpenSky polls.
        .with_trail(ports.trail)
}

/// The live service's OpenSky source: the client, or the client traced.
#[derive(Debug)]
pub(crate) enum Source {
    /// Tracing is off.
    Plain(Client),
    /// Tracing is on.
    Traced(TracedStatesSource<Client>),
}

impl StatesSource for Source {
    fn states(&self, poll: &Poll) -> impl Future<Output = Result<Snapshot, opensky::Error>> + Send {
        let poll = *poll;
        async move {
            match self {
                Self::Plain(client) => StatesSource::states(client, &poll).await,
                Self::Traced(traced) => traced.states(&poll).await,
            }
        }
    }

    fn remaining_credits(&self) -> Option<u32> {
        match self {
            Self::Plain(client) => StatesSource::remaining_credits(client),
            Self::Traced(traced) => traced.remaining_credits(),
        }
    }
}

/// The crate version, plus the commit from `SKY_KAREN_GIT_COMMIT` if it was
/// set at compile time.
fn build_info() -> BuildInfo {
    BuildInfo {
        commit: option_env!("SKY_KAREN_GIT_COMMIT").map(str::to_owned),
        ..BuildInfo::from_crate()
    }
}

/// Loads each enrichment source from `dir` on its own. A source that cannot
/// be loaded is logged as a warning and left empty, so the server still
/// starts: `/aircraft` then answers 404 or `route: null` instead.
fn load_static_data(dir: &Path) -> StaticData {
    let data = StaticData {
        aircraft: load_or_empty("aircraft", AircraftDb::load(&dir.join(layout::AIRCRAFT))),
        routes: load_or_empty("routes", RouteDb::load_dir(&dir.join(layout::ROUTES))),
        airports: load_or_empty("airports", AirportDb::load_dir(&dir.join(layout::AIRPORTS))),
    };
    tracing::info!(
        dir = %dir.display(),
        aircraft = data.aircraft.len(),
        routes = data.routes.len(),
        airports = data.airports.len(),
        "static enrichment data loaded",
    );
    data
}

fn load_or_empty<T: Default>(source: &'static str, result: Result<T, LoadError>) -> T {
    result.unwrap_or_else(|error| {
        tracing::warn!(
            source,
            %error,
            "static enrichment data not loaded; run `just enrichment-data` or set ENRICHMENT_DATA_DIR",
        );
        T::default()
    })
}

fn build_live(source: Source, config: LiveConfig) -> Result<LiveService<Source>, InvalidConfig> {
    // The seed only spreads 429 retries; it need not be unpredictable.
    let seed = u64::try_from(Timestamp::now().as_nanosecond()).unwrap_or_default();
    LiveService::new(source, config, seed)
}

/// Logs to stderr, filtered by `RUST_LOG`; with `telemetry`, also exports
/// the crate's spans, whatever `RUST_LOG` says.
fn init_logging(config: LoggingConfig, telemetry: Option<&Telemetry>) -> Result<(), SetupError> {
    let logs = tracing_subscriber::fmt::layer().with_writer(std::io::stderr);
    let logs = match config.format {
        LogFormat::Text => logs.boxed(),
        LogFormat::Json => logs.json().boxed(),
    };
    tracing_subscriber::registry()
        .with(logs.with_filter(config.filter))
        .with(telemetry.map(Telemetry::layer))
        .try_init()
        .map_err(|error| SetupError::Logging(Box::new(error)))
}

fn build_opensky(config: OpenSkyConfig) -> Result<Client, opensky::Error> {
    let mut builder = Client::builder(config.credentials);
    if let Some(url) = config.api_base_url {
        builder = builder.api_base_url(url);
    }
    if let Some(url) = config.token_url {
        builder = builder.token_url(url);
    }
    if let Some(timeout) = config.timeout {
        builder = builder.timeout(timeout);
    }
    builder.build()
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    fn fixtures() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/enrichment")
    }

    #[test]
    fn a_missing_data_folder_gives_empty_data_not_an_error() {
        let data = load_static_data(&fixtures().join("does-not-exist"));
        assert!(data.aircraft.is_empty());
        assert!(data.routes.is_empty());
        assert!(data.airports.is_empty());
    }

    #[test]
    fn the_full_fixture_folder_loads_every_source() {
        let data = load_static_data(&fixtures());
        assert!(!data.aircraft.is_empty());
        assert!(!data.routes.is_empty());
        assert!(!data.airports.is_empty());
    }

    #[test]
    fn each_source_loads_on_its_own() {
        // Only the aircraft file is present.
        let dir = std::env::temp_dir().join(format!("sky-karen-setup-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::copy(
            fixtures().join(layout::AIRCRAFT),
            dir.join(layout::AIRCRAFT),
        )
        .unwrap();
        let data = load_static_data(&dir);
        std::fs::remove_dir_all(&dir).unwrap();

        assert!(!data.aircraft.is_empty());
        assert!(data.routes.is_empty());
        assert!(data.airports.is_empty());
    }
}
