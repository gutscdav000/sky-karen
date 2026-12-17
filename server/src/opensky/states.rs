//! `GET /states/all`: aircraft states for an area, now or up to an hour back.

use jiff::{SignedDuration, Timestamp};
use reqwest::StatusCode;

use super::client::Client;
use super::credits::Bucket;
use super::error::Error;
use super::wire;
use crate::domain::{BoundingBox, Snapshot};

/// How far back OpenSky serves state history.
const HISTORY_WINDOW: SignedDuration = SignedDuration::from_hours(1);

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

/// A request for aircraft states.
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

    /// Rejects a past moment OpenSky would not serve, before spending credits.
    fn check_window(&self, now: Timestamp) -> Result<(), Error> {
        match self.at {
            At::Time(requested) if requested > now || requested < now - HISTORY_WINDOW => {
                Err(Error::TimeOutOfRange { requested })
            }
            _ => Ok(()),
        }
    }

    /// The query string. Categories (`extended=1`) are always requested.
    fn params(&self) -> Vec<(&'static str, String)> {
        let mut params = vec![("extended", "1".to_owned())];
        if let Area::Region(bbox) = self.area {
            params.extend([
                ("lamin", bbox.south().degrees().to_string()),
                ("lomin", bbox.west().degrees().to_string()),
                ("lamax", bbox.north().degrees().to_string()),
                ("lomax", bbox.east().degrees().to_string()),
            ]);
        }
        if let At::Time(requested) = self.at {
            params.push(("time", requested.as_second().to_string()));
        }
        params
    }
}

impl Client {
    /// Aircraft states for an area, now or up to one hour back.
    ///
    /// An aircraft's `last_position_at` is `None` when OpenSky has no position
    /// for it. When present it can be far older than the snapshot: values over
    /// two hours old have been observed, so check its age before use.
    ///
    /// Costs [`StatesQuery::cost`] credits from [`Bucket::States`].
    ///
    /// # Errors
    /// [`Error::TimeOutOfRange`] for a moment outside the last hour (checked
    /// before sending), plus the errors described on [`Error`].
    #[tracing::instrument(skip(self, query), fields(cost = query.cost()))]
    pub async fn states(&self, query: &StatesQuery) -> Result<Snapshot, Error> {
        query.check_window(Timestamp::now())?;
        let reply = self
            .call(Bucket::States, "states/all", &query.params())
            .await?;
        match (reply.status, query.at) {
            // OpenSky answers 403 for history it won't serve, e.g. under clock skew.
            (StatusCode::FORBIDDEN, At::Time(requested)) => {
                Err(Error::TimeOutOfRange { requested })
            }
            _ => Ok(wire::decode_snapshot(&reply.success()?)?),
        }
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

    fn at(requested: Timestamp) -> StatesQuery {
        StatesQuery {
            area: Area::Global,
            at: At::Time(requested),
        }
    }

    #[test]
    fn history_window_is_the_last_hour_inclusive() {
        let now: Timestamp = "2026-12-16T12:00:00Z".parse().unwrap();
        let ok = |t: Timestamp| at(t).check_window(now).is_ok();
        assert!(ok(now));
        assert!(ok(now - HISTORY_WINDOW));
        assert!(!ok(now - HISTORY_WINDOW - SignedDuration::from_secs(1)));
        assert!(!ok(now + SignedDuration::from_secs(1)));
        assert!(StatesQuery::latest(Area::Global).check_window(now).is_ok());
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
