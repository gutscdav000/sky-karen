//! Provider-neutral records the indexes hold.
//!
//! Text is stored as `Box<str>` (two words, no spare capacity) or in a shared
//! pool, and empty source fields as `None`, to keep the indexes compact.

use std::fmt;

use crate::domain::Position;

/// An airport code as routes use it: three or four ASCII letters or digits,
/// such as `KJFK`. Stored inline in four bytes, uppercase.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct AirportCode([u8; 4]);

impl AirportCode {
    /// Parses three or four ASCII alphanumerics; lowercase is uppercased.
    /// Returns `None` for anything else.
    #[must_use]
    pub fn new(raw: &str) -> Option<Self> {
        let bytes = raw.as_bytes();
        if !(3..=4).contains(&bytes.len()) || !bytes.iter().all(u8::is_ascii_alphanumeric) {
            return None;
        }
        let mut code = [0u8; 4];
        for (slot, byte) in code.iter_mut().zip(bytes) {
            *slot = byte.to_ascii_uppercase();
        }
        Some(Self(code))
    }

    /// The code text, such as `KJFK`.
    #[must_use]
    pub fn as_str(&self) -> &str {
        let len = self.0.iter().position(|&b| b == 0).unwrap_or(4);
        // Only ASCII alphanumerics are ever stored, so this cannot fail.
        std::str::from_utf8(&self.0[..len]).unwrap_or_default()
    }
}

impl fmt::Display for AirportCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl fmt::Debug for AirportCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "AirportCode({})", self.as_str())
    }
}

/// What the aircraft database knows about one airframe. Borrows its text
/// from the [`AircraftDb`](super::AircraftDb) it came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AircraftRecord<'a> {
    pub(super) registration: Option<&'a str>,
    pub(super) type_code: Option<&'a str>,
    pub(super) type_name: Option<&'a str>,
    pub(super) year: Option<u16>,
    pub(super) operator: Option<&'a str>,
}

impl<'a> AircraftRecord<'a> {
    /// The registration (tail number), such as `N401AN`.
    #[must_use]
    pub fn registration(&self) -> Option<&'a str> {
        self.registration
    }

    /// The ICAO type designator, such as `B738`.
    #[must_use]
    pub fn type_code(&self) -> Option<&'a str> {
        self.type_code
    }

    /// The type designator if it has the ICAO form: 2 to 4 uppercase letters
    /// or digits, the API contract's pattern. The database also holds others.
    #[must_use]
    pub fn icao_type(&self) -> Option<&'a str> {
        self.type_code.filter(|code| {
            (2..=4).contains(&code.len())
                && code
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        })
    }

    /// The free-text type description, such as `BOEING 737-800`.
    #[must_use]
    pub fn type_name(&self) -> Option<&'a str> {
        self.type_name
    }

    /// The year of manufacture, when known.
    #[must_use]
    pub fn year(&self) -> Option<u16> {
        self.year
    }

    /// The owner or operator, such as `American Airlines`.
    #[must_use]
    pub fn operator(&self) -> Option<&'a str> {
        self.operator
    }
}

/// The airports a callsign flies through, in order: origin first, destination
/// last, stops between. Always at least two airports. Borrows from the
/// [`RouteDb`](super::RouteDb) it came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Route<'a> {
    pub(super) airports: &'a [AirportCode],
}

impl<'a> Route<'a> {
    /// The airports in flight order.
    #[must_use]
    pub fn airports(&self) -> &'a [AirportCode] {
        self.airports
    }

    /// The first airport.
    #[must_use]
    pub fn origin(&self) -> AirportCode {
        self.airports[0]
    }

    /// The last airport.
    #[must_use]
    pub fn destination(&self) -> AirportCode {
        self.airports[self.airports.len() - 1]
    }
}

/// One airport's display data.
#[derive(Debug, Clone, PartialEq)]
pub struct Airport {
    pub(super) iata: Option<Box<str>>,
    pub(super) name: Box<str>,
    pub(super) position: Position,
}

impl Airport {
    /// The three-letter IATA code, such as `JFK`, when it has one.
    #[must_use]
    pub fn iata(&self) -> Option<&str> {
        self.iata.as_deref()
    }

    /// The airport's name.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// The airport's reference point.
    #[must_use]
    pub fn position(&self) -> Position {
        self.position
    }
}

/// Turns an empty or blank field into `None`.
pub(super) fn text(field: &str) -> Option<Box<str>> {
    let trimmed = field.trim();
    (!trimmed.is_empty()).then(|| trimmed.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn only_icao_type_designators_pass() {
        let icao_type = |code| {
            let record = AircraftRecord {
                registration: None,
                type_code: Some(code),
                type_name: None,
                year: None,
                operator: None,
            };
            record.icao_type()
        };
        for good in ["A20N", "C1"] {
            assert_eq!(icao_type(good), Some(good));
        }
        for bad in ["A", "B7378", "b738"] {
            assert_eq!(icao_type(bad), None);
        }
    }

    #[test]
    fn airport_codes_accept_three_or_four_alphanumerics() {
        assert_eq!(AirportCode::new("KJFK").unwrap().as_str(), "KJFK");
        assert_eq!(AirportCode::new("jfk").unwrap().as_str(), "JFK");
        assert_eq!(AirportCode::new("00AK").unwrap().as_str(), "00AK");
        assert!(AirportCode::new("AB").is_none());
        assert!(AirportCode::new("ABCDE").is_none());
        assert!(AirportCode::new("K-FK").is_none());
        assert!(AirportCode::new("").is_none());
    }

    #[test]
    fn route_ends_are_first_and_last() {
        let codes: Vec<_> = ["KJFK", "KORD", "KLAX"]
            .iter()
            .map(|c| AirportCode::new(c).unwrap())
            .collect();
        let route = Route { airports: &codes };
        assert_eq!(route.origin().as_str(), "KJFK");
        assert_eq!(route.destination().as_str(), "KLAX");
    }

    #[test]
    fn blank_text_is_absent() {
        assert_eq!(text(""), None);
        assert_eq!(text("  "), None);
        assert_eq!(text(" B738 ").as_deref(), Some("B738"));
    }

    proptest! {
        #[test]
        fn airport_code_round_trips(raw in "[A-Z0-9]{3,4}") {
            let code = AirportCode::new(&raw).unwrap();
            prop_assert_eq!(code.as_str(), raw.as_str());
            prop_assert_eq!(AirportCode::new(code.as_str()), Some(code));
        }
    }
}
