//! SI-unit quantities. Providers convert into these at their boundary.

use std::fmt;

/// A length or altitude in meters.
#[derive(Debug, Clone, Copy, PartialEq, PartialOrd)]
pub struct Meters(pub f64);

impl fmt::Display for Meters {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:.0} m", self.0)
    }
}

/// A speed or vertical rate in meters per second.
#[derive(Debug, Clone, Copy, PartialEq, PartialOrd)]
pub struct MetersPerSecond(pub f64);

impl fmt::Display for MetersPerSecond {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:.1} m/s", self.0)
    }
}

/// A direction in degrees clockwise from true north, normalized to `[0, 360)`.
#[derive(Debug, Clone, Copy, PartialEq, PartialOrd)]
pub struct Heading(f64);

impl Heading {
    /// Normalizes any finite angle into `[0, 360)`; returns `None` if not finite.
    #[must_use]
    pub fn from_degrees(degrees: f64) -> Option<Self> {
        if !degrees.is_finite() {
            return None;
        }
        let normalized = degrees.rem_euclid(360.0);
        // rem_euclid can round up to exactly 360.0 for tiny negative inputs.
        Some(Self(if normalized >= 360.0 { 0.0 } else { normalized }))
    }

    /// The heading in degrees.
    #[must_use]
    pub const fn degrees(self) -> f64 {
        self.0
    }
}

impl fmt::Display for Heading {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:.0}°", self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn heading_wraps_into_a_single_turn() {
        let degrees = |d: f64| Heading::from_degrees(d).unwrap().degrees();
        assert!((degrees(-90.0) - 270.0).abs() < 1e-9);
        assert!((degrees(450.0) - 90.0).abs() < 1e-9);
        assert!((degrees(115.0) - 115.0).abs() < 1e-9);
    }

    proptest! {
        #[test]
        fn heading_is_always_within_a_full_turn(degrees in proptest::num::f64::ANY) {
            match Heading::from_degrees(degrees) {
                Some(heading) => prop_assert!((0.0..360.0).contains(&heading.degrees())),
                None => prop_assert!(!degrees.is_finite()),
            }
        }
    }
}
