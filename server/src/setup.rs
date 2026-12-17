//! Builds the application's dependencies from a [`Config`].
//!
//! This is the one place that knows how the pieces are wired together.

use std::error::Error as StdError;
use std::net::SocketAddr;
use std::sync::Arc;

use thiserror::Error;

use crate::config::{Config, LogFormat, LoggingConfig, OpenSkyConfig};
use sky_karen::adsblol;
use sky_karen::api::{self, AppState, BuildInfo, NotStarted};
use sky_karen::opensky::{self, Client};

/// The constructed application: every dependency, ready to use.
#[derive(Debug)]
pub(crate) struct App {
    /// The OpenSky Network client.
    pub opensky: Client,
    /// The ADSB.lol client, for history.
    pub adsblol: adsblol::Client,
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
}

/// Installs logging and constructs the application from `config`.
///
/// # Errors
///
/// Returns [`SetupError`] if logging is already initialized or a dependency
/// rejects its configuration.
pub(crate) fn setup(config: Config) -> Result<App, SetupError> {
    init_logging(config.logging)?;
    Ok(App {
        opensky: build_opensky(config.opensky)?,
        adsblol: adsblol::Client::new(config.adsblol)?,
        router: api::router(AppState::new(Arc::new(NotStarted), build_info())),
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
