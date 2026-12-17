//! Live tracking: what to fetch from OpenSky, when, and the state built from it.
//!
//! - [`governor`] holds the pure polling decisions: which `/states/all` query
//!   to send next, so that polling follows viewer demand and stays inside the
//!   daily credit budget.
//! - The aircraft store keeps the in-memory live state built from snapshots.
//!
//! Everything here is pure logic over [`crate::domain`] types: no I/O, no
//! async, no wire formats.

pub mod governor;
mod store;

pub use store::{
    AircraftStore, Changes, Counts, IngestReport, Sample, StoreConfig, TrackedAircraft, Update,
};
