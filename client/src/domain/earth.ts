// The Earth's size and the length units the app converts between. The server
// and the WebAssembly motion kernel use the same radius, defined in
// `server/motion-kernel/src/lib.rs` (tests/motion-wasm.test.ts checks it).

/** The IUGG mean Earth radius in metres: the sphere every distance uses. */
export const EARTH_RADIUS_M = 6_371_008.8;
/** Metres in one international foot. */
export const METRES_PER_FOOT = 0.3048;
export const FEET_PER_METRE = 1 / METRES_PER_FOOT;
/** The Earth radius in feet, to scale an altitude onto the unit globe. */
export const EARTH_RADIUS_FT = EARTH_RADIUS_M / METRES_PER_FOOT;
export const EARTH_RADIUS_KM = EARTH_RADIUS_M / 1000;
