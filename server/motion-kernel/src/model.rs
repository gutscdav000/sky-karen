//! The motion model's per-frame work: a port of `MotionModel` in
//! `client/src/motion/model.ts`. The aircraft ids, the slot table and the
//! config validation stay in TypeScript (`client/src/motion/wasm/`); this
//! side knows aircraft only by slot.

use std::collections::VecDeque;

use crate::EARTH_RADIUS_M;
use crate::curve::{CurveConfig, CurvePoint, Knot, Segment, secant};
use crate::geo::{Vec3, great_circle, length3, normalize_in_place, track};

/// Phase codes, as in `MOTION_PHASES`.
const INTERPOLATED: u8 = 0;
const PREDICTED: u8 = 1;
const STALE: u8 = 2;
const MAX_KNOTS_FACTOR: usize = 4;

/// The `MotionConfig` fields the model reads, plus the draw delay D.
#[derive(Debug, Clone, Copy)]
#[allow(missing_docs)] // Each field is the `MotionConfig` field of the same name.
pub struct Config {
    pub delay_s: f64,
    pub dr_max_s: f64,
    pub back_extrapolate_max_s: f64,
    pub stale_fade_start_s: f64,
    pub stale_remove_s: f64,
    pub error_decay_s: f64,
    pub alt_error_decay_s: f64,
    pub crossfade_km: f64,
    pub crossfade_s: f64,
    pub fade_in_s: f64,
    pub alt_dr_max_s: f64,
    pub buffer_size: usize,
    pub curve: CurveConfig,
}

impl Default for Config {
    /// `DEFAULT_MOTION_CONFIG`, with D = 35 s.
    fn default() -> Self {
        Self {
            delay_s: 35.0,
            dr_max_s: 60.0,
            back_extrapolate_max_s: 60.0,
            stale_fade_start_s: 60.0,
            stale_remove_s: 120.0,
            error_decay_s: 1.5,
            alt_error_decay_s: 4.0,
            crossfade_km: 20.0,
            crossfade_s: 0.4,
            fade_in_s: 0.5,
            alt_dr_max_s: 20.0,
            buffer_size: 6,
            curve: CurveConfig {
                max_hermite_gap_s: 180.0,
                alt_rate_weight: 0.5,
            },
        }
    }
}

/// The old position during a cross-fade.
#[derive(Debug, Clone, Copy)]
pub struct Ghost {
    /// Unit vector.
    pub pos: Vec3,
    /// Altitude, m.
    pub alt: f64,
    /// Heading, degrees.
    pub heading: f64,
    /// Opacity when the cross-fade started.
    pub opacity: f64,
    tau: f64,
}

#[derive(Debug)]
struct Track {
    knots: VecDeque<Knot>,
    appear_tau: Option<f64>,
    heading: f64,
    off: Vec3,
    off_tau: f64,
    alt_off: f64,
    alt_off_tau: f64,
    ghost: Option<Ghost>,
    /// The segment being drawn (`SegmentCache` in TypeScript).
    segment: Option<Segment>,
}

/// The curve at a draw time.
#[derive(Debug, Clone, Copy)]
struct Raw {
    p: CurvePoint,
    phase: u8,
    age: f64,
    opacity: f64,
}

/// The draw state of every slot, laid out as `MotionFrame` lays out its
/// buffer: 12 float64 arrays, then the `drawn` and `phase` byte arrays.
#[derive(Debug, Default)]
pub struct Frame {
    /// pos (3n), vel (3n), alt, heading, speed, vr, opacity, ghostOpacity (n each).
    pub f64s: Vec<f64>,
    /// drawn (n), phase (n).
    pub u8s: Vec<u8>,
    capacity: usize,
}

impl Frame {
    fn reset(&mut self, capacity: usize) {
        self.capacity = capacity;
        self.f64s.resize(12 * capacity, 0.0);
        self.u8s.resize(2 * capacity, 0);
        self.u8s[..capacity].fill(0);
    }

    fn write(&mut self, i: usize, d: &Raw, heading: f64, speed: f64, opacity: f64, ghost: f64) {
        let n = self.capacity;
        let f = &mut self.f64s;
        f[i * 3..i * 3 + 3].copy_from_slice(&d.p.pos);
        f[3 * n + i * 3..3 * n + i * 3 + 3].copy_from_slice(&d.p.vel);
        f[6 * n + i] = d.p.alt;
        f[7 * n + i] = heading;
        f[8 * n + i] = speed;
        f[9 * n + i] = d.p.vr;
        f[10 * n + i] = opacity;
        f[11 * n + i] = ghost;
        self.u8s[i] = 1;
        self.u8s[n + i] = d.phase;
    }
}

/// One position report; NaN means unknown.
#[derive(Debug, Clone, Copy)]
#[allow(missing_docs)]
pub struct Sample {
    pub t: f64,
    pub lat: f64,
    pub lon: f64,
    pub alt: f64,
    pub gs: f64,
    pub trk: f64,
    pub vr: f64,
}

/// Every aircraft by slot, and the frame they draw into.
#[derive(Debug, Default)]
pub struct Model {
    cfg: Config,
    tracks: Vec<Option<Track>>,
    /// The last `draw`'s output.
    pub frame: Frame,
    /// Slots the last `draw` dropped (their stale fade ended).
    pub dropped: Vec<u32>,
}

impl Model {
    /// Sets the config; empties the segment caches.
    pub fn configure(&mut self, cfg: Config) {
        self.cfg = cfg;
        for tr in self.tracks.iter_mut().flatten() {
            tr.segment = None;
        }
    }

    /// Adds a sample to the aircraft in `slot`, which the caller has checked
    /// (`usableSample`). An empty slot starts a new aircraft.
    pub fn ingest(&mut self, slot: usize, s: &Sample, server_now: f64) {
        let c = self.cfg;
        let tau = server_now - c.delay_s;
        if slot >= self.tracks.len() {
            self.tracks.resize_with(slot + 1, || None);
        }
        let tr = self.tracks[slot].get_or_insert_with(|| Track {
            knots: VecDeque::with_capacity(c.buffer_size + 1),
            appear_tau: None,
            heading: if s.trk.is_nan() { 0.0 } else { s.trk },
            off: [0.0; 3],
            off_tau: tau,
            alt_off: 0.0,
            alt_off_tau: tau,
            ghost: None,
            segment: None,
        });
        let last = tr.knots.back().copied();
        if last.is_some_and(|k| s.t <= k.t) {
            return;
        }
        let before = if tr.appear_tau.is_some() {
            drawn(&c, tr, tau)
        } else {
            None
        };
        let prev_alt = last.map_or(0.0, |k| k.alt);
        tr.knots.push_back(Knot::new(
            s.t, s.lat, s.lon, s.alt, s.gs, s.trk, s.vr, prev_alt,
        ));
        trim(&c, tr, tau);

        let Some(before) = before else { return };
        let Some(after) = raw(&c, tr, tau) else {
            return;
        };
        let e = [
            before.p.pos[0] - after.p.pos[0],
            before.p.pos[1] - after.p.pos[1],
            before.p.pos[2] - after.p.pos[2],
        ];
        if length3(e[0], e[1], e[2]) * EARTH_RADIUS_M > c.crossfade_km * 1000.0 {
            tr.ghost = Some(Ghost {
                pos: before.p.pos,
                alt: before.p.alt,
                heading: tr.heading,
                opacity: before.opacity,
                tau,
            });
            tr.off = [0.0; 3];
            tr.alt_off = 0.0;
        } else {
            tr.off = e;
            tr.off_tau = tau;
            tr.alt_off = before.p.alt - after.p.alt;
            tr.alt_off_tau = tau;
        }
    }

    /// Removes the aircraft in `slot`.
    pub fn remove(&mut self, slot: usize) {
        if let Some(tr) = self.tracks.get_mut(slot) {
            *tr = None;
        }
    }

    /// The cross-fade ghost of the aircraft in `slot`, if any.
    #[must_use]
    pub fn ghost(&self, slot: usize) -> Option<&Ghost> {
        self.tracks.get(slot)?.as_ref()?.ghost.as_ref()
    }

    /// Draws every aircraft at `server_now - D` into `frame`, laid out for
    /// `capacity` slots, and lists the slots it drops in `dropped`.
    pub fn draw(&mut self, server_now: f64, capacity: usize) {
        let c = self.cfg;
        let tau = server_now - c.delay_s;
        self.frame.reset(capacity.max(self.tracks.len()));
        self.dropped.clear();
        for (i, slot) in self.tracks.iter_mut().enumerate() {
            let Some(tr) = slot else { continue };
            if tr
                .knots
                .back()
                .is_none_or(|k| tau - k.t >= c.stale_remove_s)
            {
                *slot = None;
                self.dropped.push(i as u32);
                continue;
            }
            let Some(d) = drawn(&c, tr, tau) else {
                continue;
            };
            if tr.appear_tau.is_none_or(|t| tau < t) {
                tr.appear_tau = Some(tau);
            }
            let speed = length3(d.p.vel[0], d.p.vel[1], d.p.vel[2]);
            let heading = if speed > 1e-3 {
                track(&d.p.pos, &d.p.vel)
            } else {
                tr.heading
            };
            let mut opacity = d.opacity;
            let mut ghost = f64::NAN;
            if let Some(g) = &tr.ghost {
                let k = (tau - g.tau) / c.crossfade_s;
                if (0.0..1.0).contains(&k) {
                    opacity *= k;
                    ghost = g.opacity * (1.0 - k);
                } else {
                    tr.ghost = None;
                }
            }
            tr.heading = heading;
            self.frame.write(i, &d, heading, speed, opacity, ghost);
        }
    }
}

/// `Math.max(0, Math.min(1, x))`; NaN stays NaN, as in JavaScript.
fn clamp01(x: f64) -> f64 {
    x.clamp(0.0, 1.0)
}

/// The raw curve plus decaying offsets, with the fade-in and stale opacity.
/// None when tau is too far before the first sample.
fn drawn(c: &Config, tr: &mut Track, tau: f64) -> Option<Raw> {
    let mut out = raw(c, tr, tau)?;
    let k = (-f64::max(0.0, tau - tr.off_tau) / c.error_decay_s).exp();
    let ka = (-f64::max(0.0, tau - tr.alt_off_tau) / c.alt_error_decay_s).exp();
    let fade_in = tr
        .appear_tau
        .map_or(0.0, |t| clamp01((tau - t) / c.fade_in_s));
    let stale =
        1.0 - clamp01((out.age - c.stale_fade_start_s) / (c.stale_remove_s - c.stale_fade_start_s));
    let p = &mut out.p.pos;
    p[0] += tr.off[0] * k;
    p[1] += tr.off[1] * k;
    p[2] += tr.off[2] * k;
    normalize_in_place(p);
    out.p.alt += tr.alt_off * ka;
    out.opacity = fade_in * stale;
    Some(out)
}

/// The sample curve at tau, without offsets. None when tau is too far
/// before the first sample.
fn raw(c: &Config, tr: &mut Track, tau: f64) -> Option<Raw> {
    let ks = &tr.knots;
    let n = ks.len() - 1;
    let (first, last) = (ks[0], ks[n]);
    if tau < first.t {
        let back = first.t - tau;
        // At least D back: a sample as new as the server's poll is about D ahead of tau.
        if back > f64::max(c.back_extrapolate_max_s, c.delay_s) {
            return None;
        }
        let (pos, vel) = great_circle(&first.p, &velocity_at(ks, 0), -back);
        return Some(Raw {
            p: CurvePoint {
                pos,
                vel,
                alt: first.alt - first.vr * back.min(c.alt_dr_max_s),
                vr: if back <= c.alt_dr_max_s {
                    first.vr
                } else {
                    0.0
                },
            },
            phase: PREDICTED,
            age: tau - last.t,
            opacity: 0.0,
        });
    }
    if tau >= last.t {
        let age = tau - last.t;
        let (pos, mut vel) = great_circle(&last.p, &velocity_at(ks, n), age.min(c.dr_max_s));
        let phase = if age == 0.0 {
            INTERPOLATED
        } else if age <= c.dr_max_s {
            PREDICTED
        } else {
            STALE
        };
        if phase == STALE {
            vel = [0.0; 3];
        }
        return Some(Raw {
            p: CurvePoint {
                pos,
                vel,
                alt: last.alt + last.vr * age.min(c.alt_dr_max_s),
                vr: if phase == STALE || age > c.alt_dr_max_s {
                    0.0
                } else {
                    last.vr
                },
            },
            phase,
            age,
            opacity: 0.0,
        });
    }
    let mut i = n - 1;
    while ks[i].t > tau {
        i -= 1;
    }
    let (a, b) = (ks[i], ks[i + 1]);
    let segment = match tr.segment {
        Some(s) if s.spans(a.t, b.t) => s,
        _ => *tr.segment.insert(Segment::new(&a, &b, &c.curve)),
    };
    Some(Raw {
        p: segment.evaluate(tau),
        phase: INTERPOLATED,
        age: tau - last.t,
        opacity: 0.0,
    })
}

/// The dead-reckoning velocity of end knot ks[i] (the first or the last):
/// its reported velocity, else the secant of its segment, else zero.
fn velocity_at(ks: &VecDeque<Knot>, i: usize) -> Vec3 {
    if let Some(v) = ks[i].v {
        return v;
    }
    if ks.len() < 2 {
        return [0.0; 3];
    }
    if i == 0 {
        secant(&ks[0], &ks[1])
    } else {
        secant(&ks[i - 1], &ks[i])
    }
}

/// Keeps at most `buffer_size` samples, but never drops the segment being drawn.
fn trim(c: &Config, tr: &mut Track, tau: f64) {
    let n = c.buffer_size;
    let ks = &mut tr.knots;
    while ks.len() > n && (ks[1].t <= tau || ks.len() > n * MAX_KNOTS_FACTOR) {
        ks.pop_front();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(t: f64, lon: f64) -> Sample {
        Sample {
            t,
            lat: 45.0,
            lon,
            alt: 10_000.0,
            gs: 230.0,
            trk: 90.0,
            vr: 0.0,
        }
    }

    #[test]
    fn an_aircraft_fades_in_moves_and_is_dropped_when_stale() {
        let mut m = Model::default();
        m.configure(Config::default());
        m.ingest(0, &sample(1000.0, 10.0), 1000.0);
        m.ingest(0, &sample(1030.0, 10.09), 1030.0);
        m.draw(1040.0, 4);
        assert_eq!(m.frame.u8s[0], 1, "drawn");
        assert_eq!(
            m.frame.f64s[10 * 4],
            0.0,
            "first frame: fade-in starts at 0"
        );
        m.draw(1041.0, 4);
        assert!(m.frame.f64s[10 * 4] > 0.99, "faded in after fadeInS");
        let heading = m.frame.f64s[7 * 4];
        assert!((heading - 90.0).abs() < 1.0, "{heading}");
        m.draw(1030.0 + 35.0 + 120.0, 4);
        assert_eq!(m.dropped, [0]);
        assert_eq!(m.frame.u8s[0], 0);
    }

    #[test]
    fn an_older_sample_is_ignored() {
        let mut m = Model::default();
        m.ingest(2, &sample(1000.0, 10.0), 1000.0);
        m.ingest(2, &sample(990.0, 11.0), 1000.0);
        m.draw(1035.0, 4);
        let pos = &m.frame.f64s[6..9];
        let want = crate::geo::from_lat_lon(45.0, 10.0);
        assert!((pos[1] - want[1]).abs() < 1e-12);
    }
}
