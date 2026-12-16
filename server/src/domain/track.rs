//! The path an aircraft has flown.

use jiff::Timestamp;

use super::{Callsign, Heading, Icao24, Meters, Position};

/// The path an aircraft has flown on one flight.
#[derive(Debug, Clone, PartialEq)]
pub struct Track {
    /// Transponder address.
    pub icao24: Icao24,
    /// Callsign, if known.
    pub callsign: Option<Callsign>,
    /// First waypoint time.
    pub started_at: Timestamp,
    /// Last waypoint time.
    pub ended_at: Timestamp,
    /// Waypoints in time order.
    pub waypoints: Vec<Waypoint>,
}

/// One point on a [`Track`].
#[derive(Debug, Clone, PartialEq)]
pub struct Waypoint {
    /// When the aircraft was here.
    pub time: Timestamp,
    /// Where it was, if known.
    pub position: Option<Position>,
    /// Barometric altitude.
    pub barometric_altitude: Option<Meters>,
    /// Direction of travel over ground.
    pub true_track: Option<Heading>,
    /// Whether it was on the ground.
    pub on_ground: bool,
}
