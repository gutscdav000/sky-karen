//! Unit-vector geometry on a spherical Earth: a port of
//! `client/src/motion/geo.ts`, with the same operation order so that both
//! give the same numbers.

use crate::EARTH_RADIUS_M;

/// A 3-vector.
pub type Vec3 = [f64; 3];

const D2R: f64 = std::f64::consts::PI / 180.0;

/// Dot product.
#[must_use]
pub fn dot(a: &Vec3, b: &Vec3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

/// Length of (x, y, z).
#[must_use]
pub fn length3(x: f64, y: f64, z: f64) -> f64 {
    (x * x + y * y + z * z).sqrt()
}

/// Scales v to unit length in place; a zero vector stays zero.
pub fn normalize_in_place(v: &mut Vec3) {
    let n = length3(v[0], v[1], v[2]);
    if n > 0.0 {
        let k = 1.0 / n;
        v[0] *= k;
        v[1] *= k;
        v[2] *= k;
    }
}

/// Unit vector for a latitude and longitude in degrees.
#[must_use]
pub fn from_lat_lon(lat: f64, lon: f64) -> Vec3 {
    let p = lat * D2R;
    let l = lon * D2R;
    [p.cos() * l.cos(), p.cos() * l.sin(), p.sin()]
}

/// Angle between two unit vectors in radians (stable for small angles).
#[must_use]
pub fn angular_distance(a: &Vec3, b: &Vec3) -> f64 {
    length3(
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    )
    .atan2(dot(a, b))
}

/// The local east and north unit vectors at p. At a pole, east falls back
/// to the +y axis.
#[must_use]
pub fn east_north(p: &Vec3) -> (Vec3, Vec3) {
    let (mut x, mut y, mut z) = (-p[1], p[0], 0.0);
    if length3(x, y, z) < 1e-12 {
        x = 0.0;
        y = 1.0;
        z = 0.0;
    }
    let len = length3(x, y, z);
    if len > 0.0 {
        let k = 1.0 / len;
        x *= k;
        y *= k;
        z *= k;
    }
    let e = [x, y, z];
    let n = [
        p[1] * z - p[2] * y,
        p[2] * x - p[0] * z,
        p[0] * y - p[1] * x,
    ];
    (e, n)
}

/// 3D velocity in m/s for a ground speed and a true track (degrees clockwise
/// from north).
#[must_use]
pub fn velocity(p: &Vec3, gs: f64, track_deg: f64) -> Vec3 {
    let (e, n) = east_north(p);
    let t = track_deg * D2R;
    let (ke, kn) = (gs * t.sin(), gs * t.cos());
    [
        e[0] * ke + n[0] * kn,
        e[1] * ke + n[1] * kn,
        e[2] * ke + n[2] * kn,
    ]
}

/// Track in degrees [0, 360) of a velocity at p.
#[must_use]
pub fn track(p: &Vec3, v: &Vec3) -> f64 {
    let (e, n) = east_north(p);
    let deg = dot(v, &e).atan2(dot(v, &n)) / D2R;
    (deg + 360.0) % 360.0
}

/// Moves along the great circle from p in the direction of velocity v (m/s)
/// for dt seconds (negative dt goes backwards). Returns the position and the
/// velocity there.
#[must_use]
pub fn great_circle(p: &Vec3, v: &Vec3, dt: f64) -> (Vec3, Vec3) {
    let (p0, p1, p2) = (p[0], p[1], p[2]);
    let along = dot(v, p);
    let (t0, t1, t2) = (v[0] - p0 * along, v[1] - p1 * along, v[2] - p2 * along);
    let speed = length3(t0, t1, t2);
    if speed == 0.0 {
        return ([p0, p1, p2], [0.0; 3]);
    }
    let k = 1.0 / speed;
    let (d0, d1, d2) = (t0 * k, t1 * k, t2 * k);
    let a = (speed * dt) / EARTH_RADIUS_M;
    let (cos, sin) = (a.cos(), a.sin());
    let mut pos = [
        p0 * cos + d0 * sin,
        p1 * cos + d1 * sin,
        p2 * cos + d2 * sin,
    ];
    normalize_in_place(&mut pos);
    let vel = [
        (p0 * -sin + d0 * cos) * speed,
        (p1 * -sin + d1 * cos) * speed,
        (p2 * -sin + d2 * cos) * speed,
    ];
    (pos, vel)
}

/// An azimuthal equidistant plane centred on c: points map to metres east
/// and north of c.
#[derive(Debug, Clone, Copy, Default)]
pub struct TangentPlane {
    /// Centre (unit vector).
    pub c: Vec3,
    /// East axis.
    pub e: Vec3,
    /// North axis.
    pub n: Vec3,
}

impl TangentPlane {
    /// The plane centred on the unit vector c.
    #[must_use]
    pub fn at(c: Vec3) -> Self {
        let (e, n) = east_north(&c);
        Self { c, e, n }
    }

    /// Metres east and north of the centre.
    #[must_use]
    pub fn to_plane(&self, p: &Vec3) -> (f64, f64) {
        let c = &self.c;
        let along = dot(p, c);
        let (s0, s1, s2) = (
            p[0] - c[0] * along,
            p[1] - c[1] * along,
            p[2] - c[2] * along,
        );
        let s = length3(s0, s1, s2);
        if s == 0.0 {
            return (0.0, 0.0);
        }
        let r = s.atan2(along) * EARTH_RADIUS_M;
        let (e, n) = (&self.e, &self.n);
        (
            ((s0 * e[0] + s1 * e[1] + s2 * e[2]) / s) * r,
            ((s0 * n[0] + s1 * n[1] + s2 * n[2]) / s) * r,
        )
    }

    /// The unit vector of a point in the plane.
    #[must_use]
    pub fn from_plane(&self, x: f64, y: f64) -> Vec3 {
        let c = &self.c;
        let r = (x * x + y * y).sqrt();
        if r == 0.0 {
            return *c;
        }
        let a = r / EARTH_RADIUS_M;
        let (e, n) = (&self.e, &self.n);
        let (kx, ky) = (x / r, y / r);
        let (cos, sin) = (a.cos(), a.sin());
        let mut out = [
            c[0] * cos + (e[0] * kx + n[0] * ky) * sin,
            c[1] * cos + (e[1] * kx + n[1] * ky) * sin,
            c[2] * cos + (e[2] * kx + n[2] * ky) * sin,
        ];
        normalize_in_place(&mut out);
        out
    }

    /// East and north components of a 3D vector.
    #[must_use]
    pub fn project(&self, v: &Vec3) -> (f64, f64) {
        (dot(v, &self.e), dot(v, &self.n))
    }

    /// 3D vector of east and north components.
    #[must_use]
    pub fn lift(&self, x: f64, y: f64) -> Vec3 {
        let (e, n) = (&self.e, &self.n);
        [
            e[0] * x + n[0] * y,
            e[1] * x + n[1] * y,
            e[2] * x + n[2] * y,
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_quarter_circle_east_from_the_equator_reaches_90_degrees_east() {
        let p = from_lat_lon(0.0, 0.0);
        let speed = 100.0;
        let v = velocity(&p, speed, 90.0);
        let quarter = std::f64::consts::FRAC_PI_2 * EARTH_RADIUS_M / speed;
        let (pos, vel) = great_circle(&p, &v, quarter);
        let want = from_lat_lon(0.0, 90.0);
        for k in 0..3 {
            assert!((pos[k] - want[k]).abs() < 1e-12, "{pos:?}");
        }
        assert!((length3(vel[0], vel[1], vel[2]) - speed).abs() < 1e-9);
        assert!((track(&pos, &vel) - 90.0).abs() < 1e-9);
    }

    #[test]
    fn the_tangent_plane_round_trips_a_point() {
        let plane = TangentPlane::at(from_lat_lon(48.0, 11.0));
        let p = from_lat_lon(48.3, 11.4);
        let (x, y) = plane.to_plane(&p);
        let back = plane.from_plane(x, y);
        for k in 0..3 {
            assert!((back[k] - p[k]).abs() < 1e-12);
        }
    }
}
