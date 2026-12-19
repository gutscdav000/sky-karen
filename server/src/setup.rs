//! Builds the application's dependencies from a [`Config`].
//!
//! This is the one place that knows how the pieces are wired together.

use std::error::Error as StdError;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;

use jiff::Timestamp;

use thiserror::Error;

use crate::config::{Config, LogFormat, LoggingConfig, OpenSkyConfig};
use sky_karen::adsblol;
use sky_karen::api::{self, AppState, BuildInfo};
use sky_karen::enrichment::{
    AircraftDb, AirportDb, LoadError, RouteDb, RoutePlausibility, StaticData, layout,
};
use sky_karen::live::{LiveConfig, LiveService, governor::InvalidConfig};
use sky_karen::opensky::{self, Client};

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
    pub live: Arc<LiveService>,
    /// The HTTP API routes.
    pub router: axum::Router,
    /// Where the HTTP server listens.
    pub http_bind_addr: SocketAddr,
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
}

/// Installs logging and constructs the application from `config`.
///
/// # Errors
///
/// Returns [`SetupError`] if logging is already initialized or a dependency
/// rejects its configuration.
pub(crate) fn setup(config: Config) -> Result<App, SetupError> {
    init_logging(config.logging)?;
    let opensky = build_opensky(config.opensky)?;
    let adsblol = adsblol::Client::new(config.adsblol)?;
    let live = Arc::new(build_live(opensky.clone(), config.live)?);
    let router = api::router(
        AppState::new(live.clone(), build_info())
            .with_aircraft(
                Arc::new(load_static_data(&config.enrichment_data_dir)),
                live.clone(),
                RoutePlausibility::default(),
            )
            .with_live(live.clone())
            // Free and only for the selected aircraft; it does not spend
            // the daily budget that history requests use.
            .with_routeset(adsblol.clone(), config.routeset_cache)
            // Spends the daily ADSB.lol budget, one request per cache miss.
            .with_trace(adsblol.clone(), config.trace_cache)
            // Free: the trail comes from the OpenSky polls above.
            .with_trail(live.clone()),
    );
    Ok(App {
        live,
        opensky,
        adsblol,
        router,
        http_bind_addr: config.http_bind_addr,
    })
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

fn build_live(opensky: Client, config: LiveConfig) -> Result<LiveService, InvalidConfig> {
    // The seed only spreads 429 retries; it need not be unpredictable.
    let seed = u64::try_from(Timestamp::now().as_nanosecond()).unwrap_or_default();
    LiveService::new(opensky, config, seed)
}

fn init_logging(config: LoggingConfig) -> Result<(), SetupError> {
    let logs = tracing_subscriber::fmt()
        .with_env_filter(config.filter)
        .with_writer(std::io::stderr);
    match config.format {
        LogFormat::Text => logs.try_init(),
        LogFormat::Json => logs.json().try_init(),
    }
    .map_err(SetupError::Logging)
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
