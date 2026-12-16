//! Client for ADSB.lol, scoped to history.
//!
//! sky-karen takes live positions from OpenSky. ADSB.lol supplies the past:
//! - `GET /1/trace/full/{hex}` and `/1/trace/recent/{hex}`: one aircraft's
//!   stored positions, about one day back ([`Client::trace`]).
//!
//! Older days are in ADSB.lol's daily GitHub archive, which needs no key and
//! is not read by this client yet.
//!
//! ADSB.lol data is licensed under `ODbL` 1.0. Everything shaped like its JSON
//! stays private to this module; callers only see the types re-exported here.
//! Provider quirks are recorded in `docs/providers/adsblol.md`.

mod budget;
mod client;
mod dto;
mod error;
mod types;

pub use client::{ApiKey, Client, ClientBuilder};
pub use error::Error;
pub use types::{
    AircraftInfo, Altitude, DatabaseFlags, PositionSource, Trace, TracePoint, TraceSpan,
    VerticalRate,
};
