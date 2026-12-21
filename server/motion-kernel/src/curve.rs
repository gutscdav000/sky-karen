//! The curve between two position reports: a port of
//! `client/src/motion/curve.ts` (`Knot`, `secantTo` and `SegmentCache`).

use crate::EARTH_RADIUS_M;
use crate::geo::{
    TangentPlane, Vec3, angular_distance, dot, from_lat_lon, great_circle, length3,
    normalize_in_place, velocity,
};

/// One position report as a curve knot.
#[derive(Debug, Clone, Copy)]
pub struct Knot {
    /// Unix seconds.
    pub t: f64,
    /// Unit vector of the position.
    pub p: Vec3,
    /// 3D velocity in m/s, or None when the report had none.
    pub v: Option<Vec3>,
    /// Altitude, m.
    pub alt: f64,
    /// Vertical rate, m/s.
    pub vr: f64,
}

impl Knot {
    /// A knot for a report; NaN means unknown. An unknown altitude keeps
    /// `prev_alt`; an unknown rate is 0.
    #[must_use]
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        t: f64,
        lat: f64,
        lon: f64,
        alt: f64,
        gs: f64,
        trk: f64,
        vr: f64,
        prev_alt: f64,
    ) -> Self {
        let p = from_lat_lon(lat, lon);
        Self {
            t,
            p,
            v: (gs.is_finite() && trk.is_finite()).then(|| velocity(&p, gs, trk)),
            alt: if alt.is_finite() { alt } else { prev_alt },
            vr: if vr.is_finite() { vr } else { 0.0 },
        }
    }
}

/// The mean great-circle velocity from knot a to knot b (a.t < b.t).
#[must_use]
pub fn secant(a: &Knot, b: &Knot) -> Vec3 {
    let angle = angular_distance(&a.p, &b.p);
    let along = dot(&a.p, &b.p);
    let (d0, d1, d2) = (
        b.p[0] - a.p[0] * along,
        b.p[1] - a.p[1] * along,
        b.p[2] - a.p[2] * along,
    );
    let n = length3(d0, d1, d2);
    if n == 0.0 {
        return [0.0; 3];
    }
    let k = (angle * EARTH_RADIUS_M) / (b.t - a.t) / n;
    [d0 * k, d1 * k, d2 * k]
}

/// The config fields that shape the curve.
#[derive(Debug, Clone, Copy)]
pub struct CurveConfig {
    /// Segments longer than this use a constant-speed great circle.
    pub max_hermite_gap_s: f64,
    /// Share of the reported vertical rate in the altitude end tangents.
    pub alt_rate_weight: f64,
}

/// A point on the curve.
#[derive(Debug, Clone, Copy, Default)]
pub struct CurvePoint {
    /// Unit vector of the position.
    pub pos: Vec3,
    /// 3D velocity in m/s.
    pub vel: Vec3,
    /// Altitude, m.
    pub alt: f64,
    /// Vertical trend, m/s.
    pub vr: f64,
}

#[derive(Debug, Clone, Copy)]
enum Shape {
    /// Cubic Hermite in a tangent plane at the midpoint, as power-form
    /// polynomials of x and y in u = (tau - t0) / h.
    Hermite {
        plane: TangentPlane,
        x: [f64; 4],
        y: [f64; 4],
    },
    /// Constant-speed great circle from p with velocity v.
    Arc { p: Vec3, v: Vec3 },
}

/// The constants of one segment: everything that depends only on the two
/// knots and the config, so a frame only evaluates polynomials.
#[derive(Debug, Clone, Copy)]
pub struct Segment {
    t0: f64,
    t1: f64,
    h: f64,
    alt: [f64; 4],
    vr: f64,
    vr_rate: f64,
    shape: Shape,
}

impl Segment {
    /// The segment from knot a to knot b (a.t < b.t).
    #[must_use]
    pub fn new(a: &Knot, b: &Knot, c: &CurveConfig) -> Self {
        let h = b.t - a.t;
        let alt = altitude(a, b, c.alt_rate_weight);
        let (m0, m1, m2) = (a.p[0] + b.p[0], a.p[1] + b.p[1], a.p[2] + b.p[2]);
        let shape = if h > c.max_hermite_gap_s || length3(m0, m1, m2) < 1e-9 {
            // Long gap: constant-speed great circle. Hermite tangents scaled by a long h would loop.
            Shape::Arc {
                p: a.p,
                v: secant(a, b),
            }
        } else {
            let mut mid = [m0, m1, m2];
            normalize_in_place(&mut mid);
            let plane = TangentPlane::at(mid);
            let (x0, y0) = plane.to_plane(&a.p);
            let (x1, y1) = plane.to_plane(&b.p);
            // Without a reported velocity, an end tangent is the mean velocity.
            let (mut ax, mut ay) = ((x1 - x0) / h, (y1 - y0) / h);
            let (mut bx, mut by) = (ax, ay);
            if let Some(v) = &a.v {
                (ax, ay) = plane.project(v);
            }
            if let Some(v) = &b.v {
                (bx, by) = plane.project(v);
            }
            Shape::Hermite {
                plane,
                x: hermite(x0, h * ax, x1, h * bx),
                y: hermite(y0, h * ay, y1, h * by),
            }
        };
        Self {
            t0: a.t,
            t1: b.t,
            h,
            alt,
            vr: a.vr,
            vr_rate: (b.vr - a.vr) / h,
            shape,
        }
    }

    /// Whether this is the segment from a time t0 to a time t1.
    #[must_use]
    #[allow(clippy::float_cmp)] // Knot times are exact keys: a track's times are unique.
    pub fn spans(&self, t0: f64, t1: f64) -> bool {
        self.t0 == t0 && self.t1 == t1
    }

    /// The curve at tau.
    #[must_use]
    pub fn evaluate(&self, tau: f64) -> CurvePoint {
        let dt = tau - self.t0;
        let h = self.h;
        let u = dt / h;
        let alt = poly(&self.alt, u);
        let vr = self.vr + self.vr_rate * dt;
        let (pos, vel) = match &self.shape {
            Shape::Arc { p, v } => great_circle(p, v, dt),
            Shape::Hermite { plane, x, y } => (
                plane.from_plane(poly(x, u), poly(y, u)),
                plane.lift(slope(x, u) / h, slope(y, u) / h),
            ),
        };
        CurvePoint { pos, vel, alt, vr }
    }
}

/// Power-form coefficients of the cubic Hermite from p0 to p1, with end
/// tangents m0 and m1 per unit u.
fn hermite(p0: f64, m0: f64, p1: f64, m1: f64) -> [f64; 4] {
    [
        p0,
        m0,
        3.0 * (p1 - p0) - 2.0 * m0 - m1,
        2.0 * (p0 - p1) + m0 + m1,
    ]
}

fn poly(s: &[f64; 4], u: f64) -> f64 {
    ((s[3] * u + s[2]) * u + s[1]) * u + s[0]
}

fn slope(s: &[f64; 4], u: f64) -> f64 {
    (3.0 * s[3] * u + 2.0 * s[2]) * u + s[1]
}

/// Altitude between two samples: cubic Hermite whose end tangents blend the
/// vertical rate with the mean climb rate, limited so it never overshoots.
fn altitude(a: &Knot, b: &Knot, w: f64) -> [f64; 4] {
    let h = b.t - a.t;
    let s = (b.alt - a.alt) / h;
    let ma = limited_slope(a.vr, s, w);
    let mb = limited_slope(b.vr, s, w);
    hermite(a.alt, h * ma, b.alt, h * mb)
}

/// JavaScript's `Math.sign`: 0 for ±0, unlike `f64::signum`.
fn sign(x: f64) -> f64 {
    if x > 0.0 {
        1.0
    } else if x < 0.0 {
        -1.0
    } else {
        x
    }
}

fn limited_slope(vr: f64, s: f64, w: f64) -> f64 {
    let m = w * vr + (1.0 - w) * s;
    #[allow(clippy::float_cmp)] // Exact, as in curve.ts.
    if s == 0.0 || sign(m) != sign(s) {
        return 0.0;
    }
    sign(s) * m.abs().min(3.0 * s.abs())
}

#[cfg(test)]
mod tests {
    use super::*;

    const C: CurveConfig = CurveConfig {
        max_hermite_gap_s: 180.0,
        alt_rate_weight: 0.5,
    };

    fn knot(t: f64, lat: f64, lon: f64, alt: f64) -> Knot {
        Knot::new(t, lat, lon, alt, 230.0, 45.0, 0.0, 0.0)
    }

    #[test]
    fn the_curve_passes_through_both_knots() {
        let (a, b) = (
            knot(0.0, 50.0, 8.0, 10_000.0),
            knot(30.0, 50.05, 8.07, 10_300.0),
        );
        let s = Segment::new(&a, &b, &C);
        for (tau, k) in [(0.0, a), (30.0, b)] {
            let p = s.evaluate(tau);
            for i in 0..3 {
                assert!((p.pos[i] - k.p[i]).abs() < 1e-12);
            }
            assert!((p.alt - k.alt).abs() < 1e-6);
        }
    }

    #[test]
    fn altitude_never_overshoots_the_samples() {
        let mut a = knot(0.0, 50.0, 8.0, 1_000.0);
        a.vr = 50.0;
        let b = knot(30.0, 50.05, 8.07, 1_100.0);
        let s = Segment::new(&a, &b, &C);
        for k in 0..=30 {
            let alt = s.evaluate(f64::from(k)).alt;
            assert!((1_000.0 - 1e-9..=1_100.0 + 1e-9).contains(&alt), "{alt}");
        }
    }

    #[test]
    fn sign_matches_javascript() {
        assert!(sign(0.0) == 0.0 && sign(-0.0) == 0.0);
        assert!((sign(-3.0) + 1.0).abs() < f64::EPSILON);
    }
}
