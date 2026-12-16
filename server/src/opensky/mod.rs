//! Client for the OpenSky Network REST API, scoped to real-time tracking.
//!
//! Supported endpoints:
//! - `GET /states/all`: aircraft states for a region or the whole world, now or
//!   up to one hour back ([`Client::states`]).
//! - `GET /tracks/all?time=0`: the path an aircraft has flown on its current
//!   flight ([`Client::live_track`]).
//!
//! Everything shaped like OpenSky's JSON stays private to this module. Results
//! are the provider-neutral types in [`crate::domain`]; only the query and error
//! types here are OpenSky's own. Provider quirks are recorded in
//! `docs/providers/opensky.md`.
//!
//! Layout, from the top of a request down:
//! - `states.rs`, `tracks.rs`: one file per endpoint, with its request type,
//!   its `Client` method and what its status codes mean.
//! - `client.rs`: [`Client`], its builder, and `Client::call`, the request path
//!   every endpoint shares (credits, logging, 429).
//! - `http.rs`: authorized GET, with one token refresh on 401.
//! - `auth.rs`: OAuth2 client-credentials tokens.
//! - `credits.rs`: [`Bucket`] and the remaining-credit ledger.
//! - `wire.rs`: OpenSky's JSON, decoded into [`crate::domain`] types.
//! - `error.rs`: [`Error`].

mod auth;
mod client;
mod credits;
mod error;
mod http;
mod states;
mod tracks;
mod wire;

pub use auth::Credentials;
pub use client::{Client, ClientBuilder};
pub use credits::Bucket;
pub use error::Error;
pub use states::{Area, At, StatesQuery};
