//! The client's motion model in Rust: the per-frame math of
//! `client/src/motion/` (geo.ts, curve.ts and model.ts), compiled to
//! WebAssembly for the motion worker's `?motion=wasm` mode.
//!
//! The TypeScript model stays the reference: the client's golden motion test
//! runs both and holds them to the same fixture. Change both together.

pub mod curve;
pub mod geo;
pub mod model;

#[cfg(target_arch = "wasm32")]
mod ffi;

/// The IUGG mean earth radius in meters: the sphere every great-circle
/// distance uses, on the server and in the client
/// (`client/src/domain/earth.ts`, checked by a client test).
pub const EARTH_RADIUS_M: f64 = 6_371_008.8;
