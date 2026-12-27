import data from "./airports.tsv?raw";
import type { Airport } from "../../domain/flight.ts";

// Public domain OurAirports data, https://ourairports.com/data/.
// Open airports with IATA or ICAO codes, larger airports first.
const normalize = (s: string) =>
  s.trim().normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const airports = data
  .trimEnd()
  .split("\n")
  .map((row) => {
    const [iata, icao, name, city, lon, lat] = row.split("\t");
    const port: Airport = {
      code: iata || icao,
      city: city || name,
      point: [Number(lon), Number(lat)],
    };
    return { port, name, iata, icao, key: normalize(name + " " + city) };
  });

/** By IATA and ICAO code; the first airport in the list with a code has it. */
const byCode = new Map<string, (typeof airports)[number]>();
for (const a of airports)
  for (const code of [a.iata, a.icao])
    if (code && !byCode.has(code)) byCode.set(code, a);

export function airportByCode(query: string) {
  return byCode.get(query.trim().toUpperCase())?.port;
}

/** Every code of the airport with this IATA or ICAO code; empty if unknown. */
export function airportCodes(code: string): string[] {
  const a = byCode.get(code);
  return a ? [a.iata, a.icao].filter(Boolean) : [];
}

export function findAirports(query: string) {
  const q = normalize(query);
  if (q.length < 2) return [];
  const code = q.toUpperCase();
  const exact = [],
    prefix = [],
    other = [];
  for (const a of airports) {
    if (a.iata === code || a.icao === code) exact.push(a);
    else if (
      a.key.startsWith(q) ||
      a.iata.startsWith(code) ||
      a.icao.startsWith(code)
    )
      prefix.push(a);
    else if (a.key.includes(q) && other.length < 5) other.push(a);
  }
  return [...exact, ...prefix, ...other].slice(0, 5);
}
