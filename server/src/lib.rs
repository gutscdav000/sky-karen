//! sky-karen: flight tracking.
//!
//! - [`domain`] holds provider-neutral aviation types.
//! - [`opensky`] is the OpenSky Network client for real-time tracking.
//! - [`adsblol`] is the ADSB.lol client for flight history.
//! - [`enrichment`] loads aircraft types and routes from local files.
//! - [`net`] holds network types the clients share.
//! - [`api`] is the HTTP API that the client calls.
//!
//! Configuration and wiring live in the binary (`main.rs`), not here.

pub mod adsblol;
pub mod api;
pub mod domain;
pub mod enrichment;
pub mod net;
pub mod opensky;
