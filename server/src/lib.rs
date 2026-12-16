//! sky-karen: flight tracking.
//!
//! - [`domain`] holds provider-neutral aviation types.
//! - [`opensky`] is the OpenSky Network client for real-time tracking.
//! - [`adsblol`] is the ADSB.lol client for flight history.
//!
//! Configuration and wiring live in the binary (`main.rs`), not here.

pub mod adsblol;
pub mod domain;
pub mod opensky;
