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

mod auth;
mod client;
mod credits;
mod dto;
mod error;
mod http;
mod types;

pub use auth::Credentials;
pub use client::{Client, ClientBuilder};
pub use credits::Bucket;
pub use error::Error;
pub use types::{Area, At, StatesQuery};
