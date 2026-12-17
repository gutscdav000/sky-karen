//! Hides a route when the aircraft is nowhere near it.
//!
//! Route databases map a callsign to its usual route, but airlines reuse
//! callsigns and the data goes stale. If the aircraft is far from every leg of
//! the route, the route is probably wrong for this flight and should not show.

use crate::domain::{Meters, Position};

/// The mean earth radius in meters (IUGG).
const EARTH_RADIUS_M: f64 = 6_371_008.8;

/// The distance check applied to a route before it is shown.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RoutePlausibility {
    /// The largest distance from the nearest leg's great-circle path at which
    /// a route still counts as plausible.
    pub max_distance: Meters,
}

impl Default for RoutePlausibility {
    /// 300 km: wide enough for airways, holds and diversions around the
    /// direct path, narrow enough to reject a callsign flying another route.
    fn default() -> Self {
        Self {
            max_distance: Meters(300_000.0),
        }
    }
}

impl RoutePlausibility {
    /// Whether `aircraft` is within [`max_distance`](Self::max_distance) of
    /// the route through `airports` (in flight order). Fewer than two
    /// airports is never plausible.
    #[must_use]
    pub fn accepts(&self, aircraft: Position, airports: &[Position]) -> bool {
        distance_to_route(aircraft, airports).is_some_and(|d| d.0 <= self.max_distance.0)
    }
}

/// The distance from `point` to the nearest leg of the route, along the
/// earth's surface; `None` with fewer than two airports.
#[must_use]
pub fn distance_to_route(point: Position, airports: &[Position]) -> Option<Meters> {
    airports
        .windows(2)
        .map(|leg| distance_to_leg(point, leg[0], leg[1]))
        .min_by(f64::total_cmp)
        .map(|radians| Meters(radians * EARTH_RADIUS_M))
}

/// The angular distance (radians) from `p` to the shorter great-circle arc
/// from `a` to `b`.
fn distance_to_leg(p: Position, a: Position, b: Position) -> f64 {
    let (p, a, b) = (unit(p), unit(a), unit(b));
    let normal = cross(a, b);
    let length = norm(normal);
    // Same or opposite points: no unique great circle, so use the endpoints.
    if length < 1e-12 {
        return angle(p, a).min(angle(p, b));
    }
    let normal = scale(normal, 1.0 / length);
    // The point's projection onto the great circle lies between `a` and `b`
    // exactly when it is on the inner side of both end planes.
    let within = dot(cross(a, p), normal) >= 0.0 && dot(cross(p, b), normal) >= 0.0;
    if within {
        dot(p, normal).clamp(-1.0, 1.0).asin().abs()
    } else {
        angle(p, a).min(angle(p, b))
    }
}

type Vec3 = [f64; 3];

fn unit(position: Position) -> Vec3 {
    let lat = position.latitude.degrees().to_radians();
    let lon = position.longitude.degrees().to_radians();
    [lat.cos() * lon.cos(), lat.cos() * lon.sin(), lat.sin()]
}

fn cross(a: Vec3, b: Vec3) -> Vec3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn dot(a: Vec3, b: Vec3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn norm(a: Vec3) -> f64 {
    dot(a, a).sqrt()
}

fn scale(a: Vec3, k: f64) -> Vec3 {
    [a[0] * k, a[1] * k, a[2] * k]
}

/// The angle between two unit vectors, accurate for small angles too.
fn angle(a: Vec3, b: Vec3) -> f64 {
    norm(cross(a, b)).atan2(dot(a, b))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{Latitude, Longitude};
    use proptest::prelude::*;

    fn pos(lat: f64, lon: f64) -> Position {
        Position {
            latitude: Latitude::from_degrees(lat).unwrap(),
            longitude: Longitude::from_degrees(lon).unwrap(),
        }
    }

    /// One degree of arc on the mean sphere.
    const DEGREE_M: f64 = EARTH_RADIUS_M * std::f64::consts::PI / 180.0;

    fn km(meters: Meters) -> f64 {
        meters.0 / 1000.0
    }

    #[test]
    fn on_the_equator_the_distance_is_the_latitude() {
        let leg = [pos(0.0, 0.0), pos(0.0, 10.0)];
        let d = distance_to_route(pos(2.0, 5.0), &leg).unwrap();
        assert!((d.0 - 2.0 * DEGREE_M).abs() < 1.0, "{d}");
    }

    #[test]
    fn beyond_an_end_the_distance_is_to_that_airport() {
        let leg = [pos(0.0, 0.0), pos(0.0, 10.0)];
        let d = distance_to_route(pos(0.0, 13.0), &leg).unwrap();
        assert!((d.0 - 3.0 * DEGREE_M).abs() < 1.0, "{d}");
        let d = distance_to_route(pos(0.0, -4.0), &leg).unwrap();
        assert!((d.0 - 4.0 * DEGREE_M).abs() < 1.0, "{d}");
    }

    #[test]
    fn the_nearest_leg_wins() {
        // An L-shaped route: east along the equator, then north.
        let route = [pos(0.0, 0.0), pos(0.0, 10.0), pos(10.0, 10.0)];
        let d = distance_to_route(pos(5.0, 11.0), &route).unwrap();
        assert!((km(d) - DEGREE_M / 1000.0 * 0.996).abs() < 2.0, "{d}");
    }

    #[test]
    fn the_path_follows_the_great_circle_not_the_parallel() {
        // Two points at 60 N, 90 degrees apart: the great circle bows north,
        // so a point on the 60 N parallel halfway is far from it.
        let leg = [pos(60.0, 0.0), pos(60.0, 90.0)];
        let d = distance_to_route(pos(60.0, 45.0), &leg).unwrap();
        assert!(km(d) > 700.0, "{d}");
        let on_arc = distance_to_route(pos(67.79, 45.0), &leg).unwrap();
        assert!(km(on_arc) < 5.0, "{on_arc}");
    }

    #[test]
    fn same_airport_twice_measures_to_that_airport() {
        let leg = [pos(10.0, 10.0), pos(10.0, 10.0)];
        let d = distance_to_route(pos(11.0, 10.0), &leg).unwrap();
        assert!((d.0 - DEGREE_M).abs() < 1.0, "{d}");
    }

    #[test]
    fn fewer_than_two_airports_is_never_plausible() {
        let check = RoutePlausibility::default();
        assert!(!check.accepts(pos(0.0, 0.0), &[]));
        assert!(!check.accepts(pos(0.0, 0.0), &[pos(0.0, 0.0)]));
    }

    #[test]
    fn the_limit_is_inclusive_and_configurable() {
        let leg = [pos(0.0, 0.0), pos(0.0, 10.0)];
        let aircraft = pos(2.0, 5.0);
        let d = distance_to_route(aircraft, &leg).unwrap();
        assert!(RoutePlausibility { max_distance: d }.accepts(aircraft, &leg));
        assert!(
            !RoutePlausibility {
                max_distance: Meters(d.0 - 1.0)
            }
            .accepts(aircraft, &leg)
        );
        assert!(!RoutePlausibility::default().accepts(pos(3.0, 5.0), &leg));
        assert!(RoutePlausibility::default().accepts(pos(2.5, 5.0), &leg));
    }

    proptest! {
        #[test]
        fn distance_is_never_more_than_to_either_airport(
            plat in -89.0..89.0f64, plon in -179.0..179.0f64,
            alat in -89.0..89.0f64, alon in -179.0..179.0f64,
            blat in -89.0..89.0f64, blon in -179.0..179.0f64,
        ) {
            let (p, a, b) = (pos(plat, plon), pos(alat, alon), pos(blat, blon));
            let to_leg = distance_to_route(p, &[a, b]).unwrap().0;
            let to_a = distance_to_route(p, &[a, a]).unwrap().0;
            let to_b = distance_to_route(p, &[b, b]).unwrap().0;
            prop_assert!(to_leg >= 0.0);
            prop_assert!(to_leg <= to_a.min(to_b) + 1e-6);
        }

        #[test]
        fn airports_themselves_are_on_the_route(
            alat in -89.0..89.0f64, alon in -179.0..179.0f64,
            blat in -89.0..89.0f64, blon in -179.0..179.0f64,
        ) {
            let (a, b) = (pos(alat, alon), pos(blat, blon));
            prop_assert!(distance_to_route(a, &[a, b]).unwrap().0 < 1e-3);
            prop_assert!(distance_to_route(b, &[a, b]).unwrap().0 < 1e-3);
        }
    }
}
