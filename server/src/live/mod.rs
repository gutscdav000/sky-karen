//! Live tracking state that the server builds from provider snapshots.
//!
//! Everything here is pure logic over [`crate::domain`] types: no I/O, no
//! async, no wire formats.

mod store;

pub use store::{
    AircraftStore, Changes, Counts, IngestReport, Sample, StoreConfig, TrackedAircraft, Update,
};
