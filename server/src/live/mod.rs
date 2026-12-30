//! Live tracking: what to fetch from OpenSky, when, and the state built from it.
//!
//! - [`governor`] holds the pure polling decisions: which `/states/all` query
//!   to send next, so that polling follows viewer demand and stays inside the
//!   daily credit budget.
//! - The session registry admits a limited number of active pages and keeps
//!   what each looks at.
//! - The aircraft store keeps the in-memory live state built from snapshots.
//! - The trails keep a short, thinned history of each aircraft's accepted
//!   positions, which the trace endpoint appends to ADSB.lol's history.
//! - [`LiveService`] runs the governor's polls against OpenSky and writes the
//!   results into the store. It is the only part here that does I/O.
//!
//! The governor, the sessions, the store and the trails are pure logic over
//! [`crate::domain`] types: no I/O, no async, no wire formats.

mod data;
pub mod governor;
mod service;
mod sessions;
mod store;
mod trail;

pub use data::{LiveData, LockedData};
pub use service::{
    Budget, Clock, Intervals, LastFetch, LiveConfig, LiveService, LiveStatus, StatesSource,
    SystemClock,
};
pub use sessions::{DEFAULT_MAX_SESSIONS, NotAdmitted, SessionStats};
pub use store::{
    AircraftStore, Changes, Counts, IngestReport, Sample, StoreConfig, TrackedAircraft, Update,
};
pub use trail::{TrailConfig, TrailPoint, Trails};
