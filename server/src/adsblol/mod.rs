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
//!
//! Layout, from the top of a request down:
//! - `trace.rs`: one file per endpoint, with its `Client` method and what its
//!   status codes mean.
//! - `client.rs`: [`Client`], its [`Settings`] and defaults, and
//!   `Client::call`, the request path every endpoint shares (budget, logging,
//!   429).
//! - `http.rs`: GET with the optional [`ApiKey`] header; 401 is
//!   [`Error::InvalidApiKey`].
//! - `budget.rs`: the client's own count against the daily quota.
//! - `dto.rs`: ADSB.lol's JSON, decoded into the types in `types.rs`.
//! - `types.rs`: [`Trace`] and the other public result types.
//! - `error.rs`: [`Error`].

mod budget;
mod client;
mod dto;
mod error;
mod http;
mod trace;
mod types;

pub use client::{Client, Settings};
pub use error::Error;
pub use http::{ApiKey, InvalidApiKeyFormat};
pub use types::{
    AircraftInfo, Altitude, DatabaseFlags, PositionSource, Trace, TracePoint, TraceSpan,
    VerticalRate,
};
