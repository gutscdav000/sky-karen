//! Builds the application's dependencies from a [`Config`].
//!
//! This is the one place that knows how the pieces are wired together.

use std::error::Error as StdError;

use thiserror::Error;

use crate::config::{Config, LogFormat, LoggingConfig, OpenSkyConfig};
use sky_karen::opensky::{self, Client, ClientBuilder};

/// The constructed application: every dependency, ready to use.
#[derive(Debug)]
pub(crate) struct App {
    /// The OpenSky Network client.
    pub opensky: Client,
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
    })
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
    let mut builder: ClientBuilder = Client::builder(config.credentials);
    if let Some(url) = config.api_base_url {
        builder = builder.api_base_url(url.as_str());
    }
    if let Some(url) = config.token_url {
        builder = builder.token_url(url.as_str());
    }
    if let Some(timeout) = config.timeout {
        builder = builder.timeout(timeout);
    }
    builder.build()
}
