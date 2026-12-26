import { geoInterpolate, geoDistance } from "d3-geo";
import type {
  Airport,
  AirPoint,
  Flight,
  FlightPlan,
  Point,
  Position,
} from "../../domain/flight.ts";
import { start } from "../../domain/playback.ts";
import { seeded, simCount } from "./scale.ts";
const ports: Record<string, [string, number, number]> = {
  TPA: ["Tampa", -82.5332475, 27.9754694],
  JFK: ["New York", -73.78, 40.64],
  LHR: ["London", -0.45, 51.47],
  CDG: ["Paris", 2.55, 49],
  MAD: ["Madrid", -3.57, 40.47],
  LIS: ["Lisbon", -9.13, 38.77],
  FRA: ["Frankfurt", 8.57, 50.04],
  AMS: ["Amsterdam", 4.76, 52.31],
  FCO: ["Rome", 12.25, 41.8],
  ATH: ["Athens", 23.94, 37.94],
  IST: ["Istanbul", 28.75, 41.28],
  DXB: ["Dubai", 55.36, 25.25],
  CAI: ["Cairo", 31.4, 30.12],
  ACC: ["Accra", -0.17, 5.6],
  DKR: ["Dakar", -17.49, 14.74],
  CPT: ["Cape Town", 18.6, -33.97],
  NBO: ["Nairobi", 36.93, -1.32],
  CMN: ["Casablanca", -7.59, 33.37],
  GRU: ["São Paulo", -46.47, -23.43],
  GIG: ["Rio de Janeiro", -43.25, -22.81],
  BOG: ["Bogotá", -74.14, 4.7],
  SJU: ["San Juan", -66, 18.44],
  MIA: ["Miami", -80.29, 25.79],
  BOS: ["Boston", -71, 42.36],
  YYZ: ["Toronto", -79.63, 43.68],
  ORD: ["Chicago", -87.91, 41.97],
  ATL: ["Atlanta", -84.43, 33.64],
  DFW: ["Dallas", -97, 32.9],
  MEX: ["Mexico City", -99.07, 19.44],
  LAX: ["Los Angeles", -118.41, 33.94],
  SFO: ["San Francisco", -122.38, 37.62],
  YVR: ["Vancouver", -123.18, 49.19],
  KEF: ["Reykjavík", -22.61, 63.99],
  DUB: ["Dublin", -6.27, 53.42],
  OSL: ["Oslo", 11.1, 60.2],
  HEL: ["Helsinki", 24.96, 60.32],
  WAW: ["Warsaw", 20.97, 52.17],
  DEL: ["New Delhi", 77.1, 28.56],
  SIN: ["Singapore", 103.99, 1.36],
  HND: ["Tokyo", 139.78, 35.55],
  SYD: ["Sydney", 151.18, -33.94],
  HKG: ["Hong Kong", 113.91, 22.31],
  HNL: ["Honolulu", -157.92, 21.32],
  EZE: ["Buenos Aires", -58.54, -34.82],
  PDL: ["Ponta Delgada", -25.7, 37.74],
  RAK: ["Marrakesh", -8, 31.61],
  BCN: ["Barcelona", 2.08, 41.3],
  ZRH: ["Zürich", 8.55, 47.46],
  VIE: ["Vienna", 16.57, 48.11],
  BRU: ["Brussels", 4.48, 50.9],
};
const airport = (code: string): Airport => ({
  code,
  city: ports[code][0],
  point: [ports[code][1], ports[code][2]],
});
const airlines: Record<string, string> = {
  BA: "British Airways",
  DL: "Delta Air Lines",
  UA: "United Airlines",
  AA: "American Airlines",
  AF: "Air France",
  LH: "Lufthansa",
  EK: "Emirates",
  TP: "TAP Air Portugal",
  IB: "Iberia",
  KL: "KLM",
  TK: "Turkish Airlines",
  FI: "Icelandair",
  AC: "Air Canada",
  QF: "Qantas",
  SQ: "Singapore Airlines",
  LA: "LATAM Airlines",
  AT: "Royal Air Maroc",
};
const schedule = `BA178 JFK LHR 54
DL82 ATL CDG 36
UA60 SFO FRA 42
AA38 MIA MAD 48
AF12 CDG JFK 28
LH401 JFK FRA 76
EK202 JFK DXB 62
TP88 GRU LIS 73
IB68 MAD MIA 38
KL602 LAX AMS 65
TK31 IST ATL 16
FI614 JFK KEF 61
AC866 YYZ LHR 24
BA215 LHR BOS 81
AA100 JFK LHR 12
DL178 BOS DUB 42
UA924 ORD LHR 37
EK215 DXB LAX 22
BA58 CPT LHR 63
AF718 CDG DKR 65
AT200 CMN JFK 28
TP186 PDL LIS 67
IB316 MAD ATH 52
KL461 AMS CAI 55
LH590 FRA NBO 37
BA78 ACC LHR 48
TK12 GRU IST 41
LA812 GIG LIS 38
DL41 ATL SJU 66
AA91 MIA BOG 49
UA32 LAX JFK 66
DL70 DFW ATL 56
AC120 YVR YYZ 69
AA66 MEX MIA 54
DL25 BOS MIA 48
UA19 ORD MEX 29
FI52 KEF OSL 58
BA786 LHR HEL 62
KL49 AMS IST 37
TK54 IST SIN 33
EK71 DXB CDG 38
AF22 CDG FCO 54
IB56 MAD RAK 47
BA442 LHR LIS 51
LH22 FRA OSL 32
QF1 SYD SIN 47
SQ12 SIN HND 57
EK52 DXB DEL 45
UA875 SFO HND 62
QF12 LAX SYD 38
LA54 GRU EZE 56
AC23 YVR HKG 77
UA92 HNL SFO 38
SQ88 SIN HKG 39
BA302 CDG LHR 74
BA411 AMS LHR 68
BA907 FRA LHR 87
BA833 DUB LHR 84
BA561 FCO LHR 91
BA473 BCN LHR 92
BA799 HEL LHR 93
BA397 BRU LHR 81
BA713 ZRH LHR 96
BA705 VIE LHR 97
BA216 TPA LHR 32
DL420 ATL TPA 99.8
AA225 TPA MIA 0.5
UA204 ORD TPA 99.4
DL205 TPA JFK 0.6
AA742 DFW MIA 50`;
/** One repeating simulated trip. Only the simulator sees these fields. */
interface Trip {
  path: (fraction: number) => Point;
  /** Seconds from departure to arrival. */
  duration: number;
  /** The route fraction at time 0. */
  offset: number;
  /** Ground speed in knots. */
  speed: number;
  /** Cruise altitude in feet. */
  alt: number;
}
const progress = (trip: Trip, t: number) =>
  (((trip.offset + t / trip.duration) % 1) + 1) % 1;
const altitude = (trip: Trip, p: number) =>
  Math.round(
    Math.min(trip.alt, Math.min(p, 1 - p) * trip.duration * 30) / 100,
  ) * 100;
const rad = Math.PI / 180;
/** Initial great-circle bearing from a to b, in degrees in [0, 360). */
function bearing([lon1, lat1]: Point, [lon2, lat2]: Point) {
  const dLon = (lon2 - lon1) * rad;
  const y = Math.sin(dLon) * Math.cos(lat2 * rad);
  const x =
    Math.cos(lat1 * rad) * Math.sin(lat2 * rad) -
    Math.sin(lat1 * rad) * Math.cos(lat2 * rad) * Math.cos(dLon);
  return (Math.atan2(y, x) / rad + 360) % 360;
}
function planOf(trip: Trip): FlightPlan {
  return {
    at(fraction): AirPoint {
      const [lon, lat] = trip.path(fraction);
      return { lon, lat, altitude: altitude(trip, fraction) };
    },
    progress: (t) => progress(trip, t),
  };
}
function positionOf(trip: Trip, t: number): Position {
  const p = progress(trip, t);
  const [lon, lat] = trip.path(p);
  const step = 0.0001;
  return {
    lon,
    lat,
    altitude: altitude(trip, p),
    heading: bearing(
      trip.path(Math.max(0, p - step)),
      trip.path(Math.min(1, p + step)),
    ),
    speed: trip.speed,
  };
}
function build(row: string, i: number): Flight {
  const [callsign, from, to, p] = row.split(" ");
  const origin = airport(from).point,
    destination = airport(to).point;
  let distance = geoDistance(origin, destination);
  let path = geoInterpolate(origin, destination);
  let initial = Number(p) / 100;
  if (callsign === "AA742") {
    // Pass north of Tampa at the initial playback time.
    const via: Point = [-82.49, 28.04];
    const first = geoInterpolate(origin, via),
      last = geoInterpolate(via, destination);
    const leg = geoDistance(origin, via);
    distance = leg + geoDistance(via, destination);
    initial = leg / distance;
    path = (fraction: number) =>
      fraction < initial
        ? first(fraction / initial)
        : last((fraction - initial) / (1 - initial));
  }
  const speed = [482, 453, 466, 491, 474][i % 5];
  const duration = Math.round(((distance * 3440) / speed) * 3600);
  const trip: Trip = {
    path,
    duration,
    offset: initial - start / duration,
    speed,
    alt: [37000, 32000, 39000, 35000, 34000, 41000][i % 6],
  };
  return {
    // Fictional addresses in one block, one per simulated aircraft.
    icao24: (0xf00000 + i).toString(16),
    callsign,
    meta: {
      category: "passenger",
      airline: airlines[callsign.slice(0, 2)],
      model: [
        "Boeing 777-300ER",
        "Airbus A330-300",
        "Boeing 787-9",
        "Airbus A350-900",
      ][i % 4],
    },
    route: { from: airport(from), to: airport(to) },
    plan: planOf(trip),
    position: (t) => positionOf(trip, t),
  };
}
export const scheduled = () => schedule.split("\n").map(build);
/** The schedule, padded with seeded random routes up to `count` flights. */
export function simulate(count: number | undefined) {
  const base = scheduled();
  const codes = Object.keys(ports),
    carriers = Object.keys(airlines);
  const random = seeded();
  const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)];
  for (let i = base.length; i < (count ?? 0); i++) {
    const from = pick(codes);
    let to = pick(codes);
    while (to === from) to = pick(codes);
    const row = `${pick(carriers)}${10000 + i} ${from} ${to} ${random() * 100}`;
    base.push(build(row, i));
  }
  return base;
}
// Production builds drop the URL check entirely.
export const flights: readonly Flight[] = simulate(
  import.meta.env.DEV
    ? simCount(globalThis.location?.search ?? "", true)
    : undefined,
);
