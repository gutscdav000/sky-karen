//! WGS-84 coordinates and areas.

use std::fmt;

/// The IUGG mean earth radius in meters: the sphere every great-circle
/// distance uses. Defined in motion-kernel, which the client also runs as
/// WebAssembly; `client/src/domain/earth.ts` holds the same value.
pub const EARTH_RADIUS_M: f64 = motion_kernel::EARTH_RADIUS_M;

/// A WGS-84 latitude in degrees, within -90 to 90.
#[derive(Debug, Clone, Copy, PartialEq, PartialOrd)]
pub struct Latitude(f64);

impl Latitude {
    /// Validates the range; rejects non-finite values.
    ///
    /// # Errors
    /// [`GeoError::LatitudeOutOfRange`] outside -90 to 90.
    pub fn from_degrees(degrees: f64) -> Result<Self, GeoError> {
        if (-90.0..=90.0).contains(&degrees) {
            Ok(Self(degrees))
        } else {
            Err(GeoError::LatitudeOutOfRange(degrees))
        }
    }

    /// The latitude in degrees.
    #[must_use]
    pub const fn degrees(self) -> f64 {
        self.0
    }
}

/// A WGS-84 longitude in degrees, within -180 to 180.
#[derive(Debug, Clone, Copy, PartialEq, PartialOrd)]
pub struct Longitude(f64);

impl Longitude {
    /// Validates the range; rejects non-finite values.
    ///
    /// # Errors
    /// [`GeoError::LongitudeOutOfRange`] outside -180 to 180.
    pub fn from_degrees(degrees: f64) -> Result<Self, GeoError> {
        if (-180.0..=180.0).contains(&degrees) {
            Ok(Self(degrees))
        } else {
            Err(GeoError::LongitudeOutOfRange(degrees))
        }
    }

    /// The longitude in degrees.
    #[must_use]
    pub const fn degrees(self) -> f64 {
        self.0
    }
}

/// A point on the earth's surface. Latitude and longitude always come together.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Position {
    /// North-south coordinate.
    pub latitude: Latitude,
    /// East-west coordinate.
    pub longitude: Longitude,
}

impl fmt::Display for Position {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{:.4},{:.4}",
            self.latitude.degrees(),
            self.longitude.degrees()
        )
    }
}

/// A latitude/longitude rectangle that does not cross the antimeridian.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BoundingBox {
    south: Latitude,
    west: Longitude,
    north: Latitude,
    east: Longitude,
}

impl BoundingBox {
    /// Creates a box from its edges.
    ///
    /// # Errors
    /// An out-of-range coordinate, or a south edge not below the north edge, or a
    /// west edge not below the east edge (which is also how a box crossing the
    /// antimeridian presents).
    pub fn new(south: f64, west: f64, north: f64, east: f64) -> Result<Self, GeoError> {
        let (south, north) = (
            Latitude::from_degrees(south)?,
            Latitude::from_degrees(north)?,
        );
        let (west, east) = (
            Longitude::from_degrees(west)?,
            Longitude::from_degrees(east)?,
        );
        if south >= north {
            return Err(GeoError::EmptyLatitudeRange);
        }
        if west >= east {
            return Err(GeoError::EmptyLongitudeRange);
        }
        Ok(Self {
            south,
            west,
            north,
            east,
        })
    }

    /// Southern edge.
    #[must_use]
    pub const fn south(&self) -> Latitude {
        self.south
    }

    /// Western edge.
    #[must_use]
    pub const fn west(&self) -> Longitude {
        self.west
    }

    /// Northern edge.
    #[must_use]
    pub const fn north(&self) -> Latitude {
        self.north
    }

    /// Eastern edge.
    #[must_use]
    pub const fn east(&self) -> Longitude {
        self.east
    }

    /// Area in square degrees (latitude span times longitude span).
    #[must_use]
    pub fn area_square_degrees(&self) -> f64 {
        (self.north.0 - self.south.0) * (self.east.0 - self.west.0)
    }
}

/// Invalid coordinates or areas.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum GeoError {
    /// Latitude outside -90 to 90, or not a finite number.
    #[error("latitude {0} is outside -90 to 90")]
    LatitudeOutOfRange(f64),
    /// Longitude outside -180 to 180, or not a finite number.
    #[error("longitude {0} is outside -180 to 180")]
    LongitudeOutOfRange(f64),
    /// The southern edge is not below the northern edge.
    #[error("the southern edge must be below the northern edge")]
    EmptyLatitudeRange,
    /// The western edge is not below the eastern edge; boxes may not cross the antimeridian.
    #[error(
        "the western edge must be below the eastern edge (boxes cannot cross the antimeridian)"
    )]
    EmptyLongitudeRange,
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn any_coordinate() -> impl Strategy<Value = f64> {
        prop_oneof![
            -200.0..200.0f64,
            Just(f64::NAN),
            Just(f64::INFINITY),
            Just(f64::NEG_INFINITY),
        ]
    }

    #[test]
    fn area_is_span_times_span_anywhere_on_the_globe() {
        let bbox = BoundingBox::new(38.0, -77.0, 43.0, -72.0).unwrap();
        assert!((bbox.area_square_degrees() - 25.0).abs() < 1e-9);
        let southern = BoundingBox::new(-40.0, 140.0, -30.0, 150.0).unwrap();
        assert!((southern.area_square_degrees() - 100.0).abs() < 1e-9);
    }

    proptest! {
        #[test]
        fn bounding_box_accepts_exactly_the_valid_inputs(
            south in any_coordinate(), west in any_coordinate(),
            north in any_coordinate(), east in any_coordinate(),
        ) {
            let lat_ok = |v: f64| (-90.0..=90.0).contains(&v);
            let lon_ok = |v: f64| (-180.0..=180.0).contains(&v);
            let valid = lat_ok(south) && lat_ok(north) && lon_ok(west) && lon_ok(east)
                && south < north && west < east;
            let result = BoundingBox::new(south, west, north, east);
            prop_assert_eq!(result.is_ok(), valid);
            if let Ok(bbox) = result {
                prop_assert!(bbox.area_square_degrees() > 0.0);
            }
        }
    }
}
