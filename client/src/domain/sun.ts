const rad = Math.PI / 180;
/** Unix time of the epoch J2000, 2000-01-01 12:00 UTC. */
const J2000_S = 946728000;
const wrap = (degrees: number) =>
  degrees - 360 * Math.floor((degrees + 180) / 360);

/**
 * Where the Sun is overhead at a time (Unix seconds), in degrees; longitude
 * is from -180 to 180. The low-precision formulas of the Astronomical
 * Almanac: within 0.01 degrees of JPL Horizons from 1970 to 2047.
 */
export function subsolarPoint(t: number): { lon: number; lat: number } {
  const days = (t - J2000_S) / 86400;
  const anomaly = (357.528 + 0.9856003 * days) * rad;
  const ecliptic =
    (280.46 +
      0.9856474 * days +
      1.915 * Math.sin(anomaly) +
      0.02 * Math.sin(2 * anomaly)) *
    rad;
  const obliquity = (23.439 - 0.0000004 * days) * rad;
  const rightAscension = Math.atan2(
    Math.cos(obliquity) * Math.sin(ecliptic),
    Math.cos(ecliptic),
  );
  const sidereal = 280.46062 + 360.98564737 * days;
  return {
    lon: wrap(rightAscension / rad - sidereal),
    lat: Math.asin(Math.sin(obliquity) * Math.sin(ecliptic)) / rad,
  };
}
