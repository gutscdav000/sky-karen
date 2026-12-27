// The Earth's size and the length units the app converts between. The server
// uses the same radius (`server/src/domain/geo.rs`).

/** The IUGG mean Earth radius in metres: the sphere every distance uses. */
export const EARTH_RADIUS_M = 6_371_008.8;
/** Metres in one international foot. */
export const METRES_PER_FOOT = 0.3048;
export const FEET_PER_METRE = 1 / METRES_PER_FOOT;
export const KNOTS_PER_MPS = 3600 / 1852;
/** The Earth radius in feet, to scale an altitude onto the unit globe. */
export const EARTH_RADIUS_FT = EARTH_RADIUS_M / METRES_PER_FOOT;
export const EARTH_RADIUS_KM = EARTH_RADIUS_M / 1000;
/**
 * The vector map (Web Mercator) ends at 85.05° north and south, and does not
 * scroll past its edge. A view that reaches past it shows the globe.
 */
export const MAX_MAP_LAT = 85;
