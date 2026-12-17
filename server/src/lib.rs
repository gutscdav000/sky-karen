//! sky-karen: flight tracking.
//!
//! - [`domain`] holds provider-neutral aviation types.
//! - [`opensky`] is the OpenSky Network client for real-time tracking.
//! - [`adsblol`] is the ADSB.lol client for flight history.
//! - [`net`] holds network types the clients share.
//! - [`live`] decides what live data to fetch, when, and keeps the result.
//!
//! Configuration and wiring live in the binary (`main.rs`), not here.

pub mod adsblol;
pub mod domain;
pub mod live;
pub mod net;
pub mod opensky;
