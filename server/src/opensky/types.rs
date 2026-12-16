//! Public query types for the OpenSky client.

use std::fmt;

use jiff::Timestamp;

use crate::domain::BoundingBox;

/// Where to look for aircraft.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Area {
    /// Every aircraft OpenSky currently sees.
    Global,
    /// Aircraft inside a bounding box.
    Region(BoundingBox),
}

/// Which moment to ask about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum At {
    /// The most recent states.
    Latest,
    /// States at a past moment. OpenSky only serves the last hour, at 5-second
    /// resolution; the client checks the limit when the request is sent.
    Time(Timestamp),
}

/// A request for aircraft state vectors.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StatesQuery {
    /// Where to look.
    pub area: Area,
    /// When to look.
    pub at: At,
}

impl StatesQuery {
    /// The latest states for an area.
    #[must_use]
    pub const fn latest(area: Area) -> Self {
        Self {
            area,
            at: At::Latest,
        }
    }

    /// Credits this query will consume from the [`Bucket::States`] budget.
    ///
    /// Regions cost 1 credit up to 25 square degrees, 2 up to 100, 3 up to 400,
    /// and 4 beyond that; a global query costs 4.
    #[must_use]
    pub fn cost(&self) -> u32 {
        match self.area {
            Area::Global => 4,
            Area::Region(bbox) => match bbox.area_square_degrees() {
                a if a <= 25.0 => 1,
                a if a <= 100.0 => 2,
                a if a <= 400.0 => 3,
                _ => 4,
            },
        }
    }
}

/// An OpenSky credit budget. Each bucket has its own daily allowance.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Bucket {
    /// Spent by [`Client::states`](super::Client::states).
    States,
    /// Spent by [`Client::live_track`](super::Client::live_track).
    Tracks,
}

impl fmt::Display for Bucket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::States => "states",
            Self::Tracks => "tracks",
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn region(lat_span: f64, lon_span: f64) -> StatesQuery {
        StatesQuery::latest(Area::Region(
            BoundingBox::new(0.0, 0.0, lat_span, lon_span).unwrap(),
        ))
    }

    #[test]
    fn cost_tiers_change_exactly_at_the_documented_boundaries() {
        assert_eq!(region(5.0, 5.0).cost(), 1); // 25
        assert_eq!(region(5.0, 5.0001).cost(), 2);
        assert_eq!(region(10.0, 10.0).cost(), 2); // 100
        assert_eq!(region(10.0, 10.0001).cost(), 3);
        assert_eq!(region(20.0, 20.0).cost(), 3); // 400
        assert_eq!(region(20.0, 20.0001).cost(), 4);
        assert_eq!(StatesQuery::latest(Area::Global).cost(), 4);
    }

    proptest! {
        #[test]
        fn cost_never_decreases_as_the_region_grows(
            a in 0.001..180.0f64, b in 0.001..360.0f64, grow in 1.0..4.0f64,
        ) {
            let lat = a.min(180.0);
            let small = BoundingBox::new(-90.0, -180.0, -90.0 + lat, -180.0 + b);
            let large = BoundingBox::new(
                -90.0, -180.0, (-90.0 + lat * grow).min(90.0), (-180.0 + b * grow).min(180.0),
            );
            let (small, large) = (small.unwrap(), large.unwrap());
            let cost = |bbox| StatesQuery::latest(Area::Region(bbox)).cost();
            prop_assert!((1..=4).contains(&cost(small)));
            prop_assert!(cost(small) <= cost(large));
        }
    }
}
