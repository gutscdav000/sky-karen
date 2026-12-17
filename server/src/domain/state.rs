//! Where aircraft are and what they are doing at a moment.

use jiff::Timestamp;

use super::{
    AircraftCategory, Callsign, Heading, Icao24, Meters, MetersPerSecond, Position, Squawk,
};

/// Aircraft states at one moment.
#[derive(Debug, Clone, PartialEq)]
pub struct Snapshot {
    /// The moment the states describe.
    pub time: Timestamp,
    /// One entry per aircraft. Empty when none were seen.
    pub states: Vec<AircraftState>,
}

/// What a provider knows about one aircraft at a moment.
#[derive(Debug, Clone, PartialEq)]
pub struct AircraftState {
    /// Transponder address.
    pub icao24: Icao24,
    /// Callsign, if broadcast.
    pub callsign: Option<Callsign>,
    /// Country of registration, if the provider infers it from the address.
    pub origin_country: Option<String>,
    /// When the position was last updated, if the provider has one.
    ///
    /// Not necessarily recent: a provider can report a position hours old.
    pub last_position_at: Option<Timestamp>,
    /// When any message was last received from the aircraft.
    pub last_contact_at: Timestamp,
    /// Last known position.
    pub position: Option<Position>,
    /// Barometric altitude.
    pub barometric_altitude: Option<Meters>,
    /// Geometric (GNSS) altitude.
    pub geometric_altitude: Option<Meters>,
    /// Whether the aircraft reports being on the ground.
    pub on_ground: bool,
    /// Speed over ground.
    pub ground_speed: Option<MetersPerSecond>,
    /// Direction of travel over ground.
    pub true_track: Option<Heading>,
    /// Climb (positive) or descent (negative) rate.
    pub vertical_rate: Option<MetersPerSecond>,
    /// Transponder code.
    pub squawk: Option<Squawk>,
    /// Special purpose indicator ("ident") flag.
    pub special_purpose_indicator: bool,
    /// How the position was determined.
    pub position_source: Option<PositionSource>,
    /// Emitter category the aircraft reports.
    pub category: Option<AircraftCategory>,
}

/// How a position was determined.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum PositionSource {
    /// Broadcast by the aircraft (ADS-B).
    AdsB,
    /// From an ASTERIX surveillance feed.
    Asterix,
    /// Multilateration from several receivers.
    Mlat,
    /// FLARM collision-avoidance broadcasts.
    Flarm,
}
