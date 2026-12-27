//! The client's aircraft taxonomy (F-23) on the server: one category per
//! aircraft, from its address, callsign and ICAO type.
//!
//! Not implemented yet.

use crate::domain::Icao24;

/// What an aircraft is used for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(missing_docs)]
pub enum Category {
    Passenger,
    Cargo,
    Military,
    Business,
    General,
    Helicopter,
    Glider,
    LighterThanAir,
    Drone,
    Ground,
    Other,
    Unknown,
}

impl Category {
    /// Every category, in the client's display order.
    pub const ALL: [Self; 12] = [
        Self::Passenger,
        Self::Cargo,
        Self::Military,
        Self::Business,
        Self::General,
        Self::Helicopter,
        Self::Glider,
        Self::LighterThanAir,
        Self::Drone,
        Self::Ground,
        Self::Other,
        Self::Unknown,
    ];

    /// The id that the client and the API use.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Passenger => "passenger",
            Self::Cargo => "cargo",
            Self::Military => "military",
            Self::Business => "business",
            Self::General => "general",
            Self::Helicopter => "helicopter",
            Self::Glider => "glider",
            Self::LighterThanAir => "lighter-than-air",
            Self::Drone => "drone",
            Self::Ground => "ground",
            Self::Other => "other",
            Self::Unknown => "unknown",
        }
    }
}

/// The category of an aircraft; [`Category::Unknown`] when its data does not
/// tell.
#[must_use]
pub fn category_of(_icao24: Icao24, _callsign: Option<&str>, _type_code: Option<&str>) -> Category {
    Category::Unknown
}
