//! The WebAssembly exports: plain numbers in and out, no bindings
//! generator. `client/src/motion/wasm/kernel.ts` is the other side.
//!
//! Results that do not fit in one number (the frame, the dropped slots, a
//! ghost) stay in the model's own vectors; the exports return their address
//! in linear memory, valid until the next call. Taking an address is safe
//! Rust: only the `no_mangle` attributes need the unsafe allowance.
#![allow(unsafe_code)]
// The exports are reachable from JavaScript, not from Rust.
#![allow(unreachable_pub)]

use std::cell::RefCell;

use crate::curve::CurveConfig;
use crate::model::{Config, Model, Sample};

thread_local! {
    static MODEL: RefCell<Model> = RefCell::new(Model::default());
    static GHOST: RefCell<[f64; 5]> = const { RefCell::new([f64::NAN; 5]) };
}

fn with<R>(f: impl FnOnce(&mut Model) -> R) -> R {
    MODEL.with(|m| f(&mut m.borrow_mut()))
}

/// The sphere the kernel uses, for the client's consistency test.
#[unsafe(no_mangle)]
pub extern "C" fn earth_radius_m() -> f64 {
    crate::EARTH_RADIUS_M
}

/// Drops every aircraft.
#[unsafe(no_mangle)]
pub extern "C" fn reset() {
    with(|m| *m = Model::default());
}

/// Sets the config (the `MotionConfig` fields, plus the draw delay D).
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn configure(
    delay_s: f64,
    dr_max_s: f64,
    back_extrapolate_max_s: f64,
    stale_fade_start_s: f64,
    stale_remove_s: f64,
    error_decay_s: f64,
    alt_error_decay_s: f64,
    crossfade_km: f64,
    crossfade_s: f64,
    fade_in_s: f64,
    alt_dr_max_s: f64,
    buffer_size: u32,
    max_hermite_gap_s: f64,
    alt_rate_weight: f64,
) {
    with(|m| {
        m.configure(Config {
            delay_s,
            dr_max_s,
            back_extrapolate_max_s,
            stale_fade_start_s,
            stale_remove_s,
            error_decay_s,
            alt_error_decay_s,
            crossfade_km,
            crossfade_s,
            fade_in_s,
            alt_dr_max_s,
            buffer_size: buffer_size as usize,
            curve: CurveConfig {
                max_hermite_gap_s,
                alt_rate_weight,
            },
        });
    });
}

/// Adds a sample (NaN for unknown fields) to the aircraft in `slot`.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn ingest(
    slot: u32,
    server_now: f64,
    t: f64,
    lat: f64,
    lon: f64,
    alt: f64,
    gs: f64,
    trk: f64,
    vr: f64,
) {
    let s = Sample {
        t,
        lat,
        lon,
        alt,
        gs,
        trk,
        vr,
    };
    with(|m| m.ingest(slot as usize, &s, server_now));
}

/// Removes the aircraft in `slot`.
#[unsafe(no_mangle)]
pub extern "C" fn remove(slot: u32) {
    with(|m| m.remove(slot as usize));
}

/// Draws a frame for `capacity` slots; returns how many slots it dropped.
#[unsafe(no_mangle)]
pub extern "C" fn draw(server_now: f64, capacity: u32) -> u32 {
    with(|m| {
        m.draw(server_now, capacity as usize);
        m.dropped.len() as u32
    })
}

/// Address of the frame's float64 arrays.
#[unsafe(no_mangle)]
pub extern "C" fn frame_f64s() -> u32 {
    with(|m| m.frame.f64s.as_ptr() as u32)
}

/// Address of the frame's byte arrays (`drawn`, `phase`).
#[unsafe(no_mangle)]
pub extern "C" fn frame_u8s() -> u32 {
    with(|m| m.frame.u8s.as_ptr() as u32)
}

/// Address of the slots the last draw dropped (u32 each).
#[unsafe(no_mangle)]
pub extern "C" fn dropped() -> u32 {
    with(|m| m.dropped.as_ptr() as u32)
}

/// Address of 5 float64s: the ghost of `slot` (x, y, z, altitude, heading),
/// all NaN if it has none.
#[unsafe(no_mangle)]
pub extern "C" fn ghost(slot: u32) -> u32 {
    let g = with(|m| {
        m.ghost(slot as usize)
            .map(|g| [g.pos[0], g.pos[1], g.pos[2], g.alt, g.heading])
    });
    GHOST.with(|cell| {
        let mut out = cell.borrow_mut();
        *out = g.unwrap_or([f64::NAN; 5]);
        out.as_ptr() as u32
    })
}
