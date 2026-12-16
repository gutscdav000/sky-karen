//! Aircraft identity and transponder values.

use std::fmt;
use std::str::FromStr;

/// The 24-bit ICAO aircraft address assigned to a transponder.
///
/// Parsed from exactly six hexadecimal digits in either case, and always
/// displayed as six lowercase digits (for example `a4d849`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Icao24(u32);

impl Icao24 {
    /// The largest value a 24-bit address can hold.
    pub const MAX: u32 = 0x00FF_FFFF;

    /// Creates an address from its numeric value, or `None` if it exceeds 24 bits.
    #[must_use]
    pub const fn new(value: u32) -> Option<Self> {
        if value <= Self::MAX {
            Some(Self(value))
        } else {
            None
        }
    }

    /// The numeric value of the address.
    #[must_use]
    pub const fn value(self) -> u32 {
        self.0
    }
}

impl fmt::Display for Icao24 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:06x}", self.0)
    }
}

impl FromStr for Icao24 {
    type Err = ParseIcao24Error;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        if s.len() != 6 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(ParseIcao24Error(s.to_owned()));
        }
        u32::from_str_radix(s, 16)
            .map(Self)
            .map_err(|_| ParseIcao24Error(s.to_owned()))
    }
}

/// Returned when a string is not six hexadecimal digits.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("invalid ICAO 24-bit address {0:?}: expected 6 hexadecimal digits")]
pub struct ParseIcao24Error(String);

/// A flight's callsign, such as `DAL1406`.
///
/// Always trimmed and never empty: a blank callsign is modeled as its absence.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Callsign(String);

impl Callsign {
    /// Trims surrounding whitespace; returns `None` if nothing remains.
    #[must_use]
    pub fn new(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        (!trimmed.is_empty()).then(|| Self(trimmed.to_owned()))
    }

    /// The callsign text.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for Callsign {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// A transponder (Mode A) code: four octal digits, such as `7700`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Squawk(u16);

impl Squawk {
    /// The code's numeric value (0 to 0o7777).
    #[must_use]
    pub const fn value(self) -> u16 {
        self.0
    }
}

impl fmt::Display for Squawk {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:04o}", self.0)
    }
}

impl FromStr for Squawk {
    type Err = ParseSquawkError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        if s.len() != 4 || !s.bytes().all(|b| (b'0'..=b'7').contains(&b)) {
            return Err(ParseSquawkError(s.to_owned()));
        }
        u16::from_str_radix(s, 8)
            .map(Self)
            .map_err(|_| ParseSquawkError(s.to_owned()))
    }
}

/// Returned when a string is not four octal digits.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("invalid squawk {0:?}: expected 4 octal digits")]
pub struct ParseSquawkError(String);

/// The ADS-B emitter category an aircraft broadcasts about itself.
///
/// "No information" is not a category: model it as `Option::None`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum AircraftCategory {
    /// Under 15,500 lbs.
    Light,
    /// 15,500 to 75,000 lbs.
    Small,
    /// 75,000 to 300,000 lbs.
    Large,
    /// Large aircraft with high wake vortex, such as the B757.
    HighVortexLarge,
    /// Over 300,000 lbs.
    Heavy,
    /// Over 5 g and 400 knots.
    HighPerformance,
    /// Helicopters and other rotorcraft.
    Rotorcraft,
    /// Gliders and sailplanes.
    Glider,
    /// Balloons and airships.
    LighterThanAir,
    /// Parachutists and skydivers.
    Parachutist,
    /// Ultralights, hang-gliders and paragliders.
    Ultralight,
    /// Unmanned aerial vehicles.
    Unmanned,
    /// Space or trans-atmospheric vehicles.
    Space,
    /// Emergency surface vehicles.
    EmergencySurfaceVehicle,
    /// Service surface vehicles.
    ServiceSurfaceVehicle,
    /// Point obstacles, including tethered balloons.
    PointObstacle,
    /// Cluster obstacles.
    ClusterObstacle,
    /// Line obstacles.
    LineObstacle,
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    proptest! {
        #[test]
        fn icao24_display_round_trips_through_parse(value in 0..=Icao24::MAX) {
            let address = Icao24::new(value).unwrap();
            prop_assert_eq!(address.value(), value);
            let shown = address.to_string();
            prop_assert_eq!(shown.len(), 6);
            prop_assert_eq!(shown.to_lowercase(), shown.clone());
            prop_assert_eq!(shown.parse::<Icao24>().unwrap(), address);
        }

        #[test]
        fn icao24_parse_accepts_only_six_hex_digits(s in "\\PC{0,8}") {
            let valid = s.len() == 6 && s.bytes().all(|b| b.is_ascii_hexdigit());
            prop_assert_eq!(s.parse::<Icao24>().is_ok(), valid);
        }

        #[test]
        fn callsign_is_trimmed_non_empty_and_stable(raw in "\\s{0,3}[A-Z0-9 ]{0,8}\\s{0,3}") {
            match Callsign::new(&raw) {
                Some(callsign) => {
                    prop_assert!(!callsign.as_str().is_empty());
                    prop_assert_eq!(callsign.as_str(), callsign.as_str().trim());
                    prop_assert_eq!(Callsign::new(callsign.as_str()), Some(callsign.clone()));
                }
                None => prop_assert!(raw.trim().is_empty()),
            }
        }

        #[test]
        fn squawk_display_round_trips_through_parse(value in 0u16..=0o7777) {
            let shown = format!("{value:04o}");
            let squawk: Squawk = shown.parse().unwrap();
            prop_assert_eq!(squawk.value(), value);
            prop_assert_eq!(squawk.to_string(), shown);
        }
    }

    #[test]
    fn icao24_rejects_values_wider_than_24_bits() {
        assert!(Icao24::new(Icao24::MAX + 1).is_none());
    }

    #[test]
    fn squawk_rejects_non_octal_digits() {
        assert!("7800".parse::<Squawk>().is_err());
        assert!("770".parse::<Squawk>().is_err());
    }
}
