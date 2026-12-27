//! sky-karen: flight tracking.
//!
//! - [`domain`] holds provider-neutral aviation types.
//! - [`opensky`] is the OpenSky Network client for real-time tracking.
//! - [`adsblol`] is the ADSB.lol client for flight history.
//! - [`enrichment`] loads aircraft types and routes from local files.
//! - [`live`] decides what live data to fetch, and when, fetches it, and keeps
//!   the in-memory live state built from snapshots.
//! - [`stats`] computes statistics of each global snapshot (F-24).
//! - [`net`] holds network types the clients share.
//! - [`api`] is the HTTP API that the client calls.
//! - [`telemetry`] adds distributed tracing, when the binary turns it on.
//!
//! Configuration and wiring live in the binary (`main.rs`), not here.

pub mod adsblol;
pub mod api;
pub mod domain;
pub mod enrichment;
pub mod live;
pub mod net;
pub mod opensky;
pub mod stats;
pub mod telemetry;
