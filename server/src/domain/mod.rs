//! Provider-neutral aviation domain types.
//!
//! Nothing here performs I/O or knows about a particular data provider.
//! Provider modules convert their wire formats into these types.

mod aircraft;
mod geo;
mod state;
mod track;
mod units;

pub use aircraft::{
    AircraftCategory, Callsign, Icao24, ParseIcao24Error, ParseSquawkError, Squawk,
};
pub use geo::{BoundingBox, EARTH_RADIUS_M, GeoError, Latitude, Longitude, Position};
pub use state::{AircraftState, PositionSource, Snapshot};
pub use track::{Track, Waypoint};
pub use units::{Heading, Meters, MetersPerSecond};
