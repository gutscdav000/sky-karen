// The taxonomy of aircraft (F-23): one category per aircraft, from the metadata
// that every live aircraft already has: its address, callsign and ICAO type.
// Pure, so filters use it now and rendering can use it later. A rule needs
// positive evidence; without it the category is `unknown`, never a guess.
import type { AircraftDetails, Flight } from "./flight.ts";
import * as types from "./aircraft-types.ts";
import { OPERATORS } from "./operators.ts";

/** Every category, in display order. To add one: a row here and a rule below. */
export const CATEGORIES = [
  { id: "passenger", label: "Passenger" },
  { id: "cargo", label: "Cargo" },
  { id: "military", label: "Military / government" },
  { id: "business", label: "Business jets" },
  { id: "general", label: "General aviation" },
  { id: "helicopter", label: "Helicopters" },
  { id: "glider", label: "Gliders" },
  { id: "lighter-than-air", label: "Lighter-than-air" },
  { id: "drone", label: "Drones" },
  { id: "ground", label: "Ground vehicles" },
  { id: "other", label: "Other" },
  { id: "unknown", label: "Unknown" },
] as const;
export type Category = (typeof CATEGORIES)[number]["id"];

/**
 * The callsign the aircraft sends. A live flight without one shows its
 * address instead, which is no callsign.
 */
export function sentCallsign(f: Flight): string | undefined {
  const { callsign } = f;
  return callsign && callsign.toLowerCase() !== f.icao24 ? callsign : undefined;
}

/**
 * The ICAO designator of the operator, from an airline-style callsign: three
 * letters, then a digit (`DLH4AB` → `DLH`). Undefined for any other callsign,
 * for example a registration.
 */
export function airlineDesignator(f: Flight): string | undefined {
  return /^([A-Z]{3})\d/.exec(sentCallsign(f) ?? "")?.[1];
}

/**
 * ICAO address blocks that states assign to their armed forces, first and last
 * address, sorted. From readsb (https://github.com/wiedehopf/readsb).
 */
const MILITARY_BLOCKS: readonly (readonly [number, number])[] = [
  [0x010070, 0x01008f], // Egypt
  [0x0a4000, 0x0a4fff], // Algeria
  [0x33ff00, 0x33ffff], // Italy
  [0x350000, 0x37ffff], // Spain
  [0x3aa000, 0x3affff], // France
  [0x3b7000, 0x3bffff], // France
  [0x3ea000, 0x3ebfff], // Germany
  [0x3f4000, 0x3fbfff], // Germany
  [0x400000, 0x40003f], // United Kingdom
  [0x43c000, 0x43cfff], // United Kingdom
  [0x444000, 0x446fff], // Austria
  [0x44f000, 0x44ffff], // Belgium
  [0x457000, 0x457fff], // Bulgaria
  [0x45f400, 0x45f4ff], // Denmark
  [0x468000, 0x4683ff], // Greece
  [0x473c00, 0x473c0f], // Hungary
  [0x478100, 0x4781ff], // Norway
  [0x480000, 0x480fff], // Netherlands
  [0x48d800, 0x48d87f], // Poland
  [0x497c00, 0x497cff], // Portugal
  [0x498420, 0x49842f], // Czech Republic
  [0x4b7000, 0x4b7fff], // Switzerland
  [0x4b8200, 0x4b82ff], // Turkey
  [0x70c070, 0x70c07f], // Oman
  [0x710258, 0x71028f], // Saudi Arabia
  [0x710380, 0x71039f], // Saudi Arabia
  [0x738a00, 0x738aff], // Israel
  [0x7cf800, 0x7cfaff], // Australia
  [0x800200, 0x8002ff], // India
  [0xadf7c8, 0xafffff], // United States
  [0xc20000, 0xc3ffff], // Canada
  [0xe40000, 0xe41fff], // Brazil
];

function inMilitaryBlock(icao24: string): boolean {
  const address = parseInt(icao24, 16);
  for (const [first, last] of MILITARY_BLOCKS) {
    if (address < first) return false;
    if (address <= last) return true;
  }
  return false;
}

/** Every listed type designator with its group: one lookup per aircraft. */
const GROUPS = new Map(
  Object.entries(types).flatMap(([group, designators]) =>
    [...designators].map((d) => [d, group as keyof typeof types] as const),
  ),
);

/** Groups that decide the category before the operator and the address. */
const ALWAYS: Partial<Record<keyof typeof types, Category>> = {
  DRONE: "drone",
  LIGHTER_THAN_AIR: "lighter-than-air",
  GLIDER: "glider",
  GROUND_VEHICLE: "ground",
  MILITARY: "military",
};
/** Groups that decide it for an aircraft that is not military or cargo. */
const CIVIL: Partial<Record<keyof typeof types, Category>> = {
  CARGO: "cargo",
  BUSINESS_JET: "business",
  GENERAL_AVIATION: "general",
  OTHER: "other",
};

function classify(f: Flight): Category {
  const group = GROUPS.get(f.meta?.model ?? "");
  const always = group && ALWAYS[group];
  if (always) return always;
  const designator = airlineDesignator(f);
  const kind = designator && OPERATORS.get(designator)?.kind;
  if (kind === "government" || inMilitaryBlock(f.icao24)) return "military";
  if (group === "HELICOPTER") return "helicopter";
  if (kind === "cargo") return "cargo";
  const civil = group && CIVIL[group];
  if (civil) return civil;
  if (kind === "passenger") return "passenger";
  // An airline with freighters: only a type that has none tells.
  if (kind === "mixed" && group === "AIRLINER") return "passenger";
  if (group === "UTILITY" && !designator) return "general";
  return "unknown";
}

// A source replaces a Flight when its callsign or metadata changes, so the
// answer for one Flight never changes.
const known = new WeakMap<Flight, Category>();

/** The category of an aircraft; `unknown` when its metadata does not tell. */
export function categoryOf(f: Flight): Category {
  let category = known.get(f);
  if (!category) known.set(f, (category = f.meta?.category ?? classify(f)));
  return category;
}

/** The letters of N-numbers: no I and no O. */
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
/** The first civil US address, N1, and the last, N99999. */
const US_FIRST = 0xa00001,
  US_LAST = 0xadf7c7;
/** Suffixes of up to two letters after the digits, the empty one included. */
const SUFFIXES = 1 + 24 * 25;
/** Addresses that share the first 1, 2, 3 and 4 digits. */
const PER_DIGITS = [101711, 10111, 951, 35];

/** The N-number of a civil US address: the FAA assigns both in one order. */
function nNumber(address: number): string | undefined {
  if (!(address >= US_FIRST && address <= US_LAST)) return undefined;
  let rest = address - US_FIRST;
  let out = "N";
  for (let i = 0; i < 4; i++) {
    const digit = Math.floor(rest / PER_DIGITS[i]);
    out += i ? digit : digit + 1;
    rest %= PER_DIGITS[i];
    if (i === 3) break;
    if (rest < SUFFIXES) {
      if (rest === 0) return out;
      const second = (rest - 1) % 25;
      out += LETTERS[Math.floor((rest - 1) / 25)];
      return second ? out + LETTERS[second - 1] : out;
    }
    rest -= SUFFIXES;
  }
  // Four digits, then nothing, one letter or a fifth digit.
  if (rest === 0) return out;
  return out + (rest <= 24 ? LETTERS[rest - 1] : rest - 25);
}

/**
 * The registration: from the details if they are loaded, else decoded from a
 * US address. Undefined for other aircraft: the feed does not send it.
 */
export function registrationOf(
  f: Flight,
  details?: AircraftDetails,
): string | undefined {
  return details?.registration ?? nNumber(parseInt(f.icao24, 16));
}
