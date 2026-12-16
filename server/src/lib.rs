//! sky-karen: flight tracking.
//!
//! - [`core`] holds provider-neutral aviation types.
//! - [`opensky`] is the OpenSky Network client for real-time tracking.
//! - [`adsblol`] is the ADSB.lol client for flight history.
//! - [`config`] reads the environment into typed settings.
//! - [`setup`] builds the application's dependencies from that configuration.

pub mod adsblol;
pub mod config;
pub mod core;
pub mod opensky;
pub mod setup;

pub use config::Config;
pub use setup::{App, SetupError, setup};
