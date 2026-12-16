//! sky-karen: flight tracking.
//!
//! - [`domain`] holds provider-neutral aviation types.
//! - [`opensky`] is the OpenSky Network client for real-time tracking.
//!
//! Configuration and wiring live in the binary (`main.rs`), not here.

pub mod domain;
pub mod opensky;
