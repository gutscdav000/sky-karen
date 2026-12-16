//! sky-karen: flight tracking.
//!
//! - [`domain`] holds provider-neutral aviation types.
//! - [`opensky`] is the OpenSky Network client for real-time tracking.
//! - [`config`] reads the environment into typed settings.
//! - [`setup`] builds the application's dependencies from that configuration.

pub mod config;
pub mod domain;
pub mod opensky;
pub mod setup;

pub use config::Config;
pub use setup::{App, SetupError, setup};
