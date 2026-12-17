//! Client for ADSB.lol, scoped to history.
//!
//! sky-karen takes live positions from OpenSky. ADSB.lol supplies the past:
//! - `GET /1/trace/full/{hex}` and `/1/trace/recent/{hex}`: one aircraft's
//!   stored positions, about one day back ([`Client::trace`]).
//!
//! It also asks one free question about the present:
//! - `POST /api/0/routeset`: the route a callsign flies, checked against the
//!   aircraft's position ([`Client::routeset`]). It is not counted against
//!   the daily quota, so it does not spend the client's budget. Use it only
//!   for one selected aircraft, never for every live aircraft.
//!
//! Older days are in ADSB.lol's daily GitHub archive, which needs no key and
//! is not read by this client yet.
//!
//! ADSB.lol data is licensed under `ODbL` 1.0. Everything shaped like its JSON
//! stays private to this module; callers only see the types re-exported here.
//! Provider quirks are recorded in `docs/providers/adsblol.md`.
//!
//! Layout, from the top of a request down:
//! - `trace.rs`, `routeset.rs`: one file per endpoint, with its `Client`
//!   method and what its status codes mean. `routeset.rs` also holds its
//!   small JSON shapes.
//! - `client.rs`: [`Client`], its [`Settings`] and defaults, and the request
//!   paths the endpoints share: `Client::call` for metered endpoints
//!   (budget, logging, 429) and `Client::call_free` for free ones (logging,
//!   429 pause, no budget).
//! - `http.rs`: GET and POST with the optional [`ApiKey`] header; 401 is
//!   [`Error::InvalidApiKey`].
//! - `budget.rs`: the client's own count against the daily quota.
//! - `dto.rs`: ADSB.lol's trace JSON, decoded into the types in `types.rs`.
//! - `types.rs`: [`Trace`], [`FlightRoute`] and the other public types.
//! - `error.rs`: [`Error`].

mod budget;
mod client;
mod dto;
mod error;
mod http;
mod routeset;
mod trace;
mod types;

pub use client::{Client, Settings};
pub use error::Error;
pub use http::{ApiKey, InvalidApiKeyFormat};
pub use types::{
    AircraftInfo, Altitude, DatabaseFlags, FlightRoute, PositionSource, RouteAirport, RouteQuery,
    Trace, TracePoint, TraceSpan, VerticalRate,
};
