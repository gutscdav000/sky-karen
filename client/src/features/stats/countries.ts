// The country below a position, from a 0.25° grid of the globe's outlines:
// near a border or a coast the answer can be the neighbour, and very small
// states have no cell. The grid loads with the first statistics of a region.

/** The country's name; undefined over sea. */
export type CountryAt = (lat: number, lon: number) => string | undefined;

let loaded: Promise<CountryAt> | undefined;

export function loadCountryAt(): Promise<CountryAt> {
  loaded ??= import("./countries.json").then(
    ({ default: grid }) => decode(grid),
    (error) => {
      loaded = undefined; // ask again next time
      throw error;
    },
  );
  return loaded;
}

/** `runs` holds `country:length` in base 36, from the south-west corner on. */
function decode(grid: {
  perDegree: number;
  names: string[];
  runs: string;
}): CountryAt {
  const { perDegree, names } = grid;
  const rows = 180 * perDegree;
  const columns = 360 * perDegree;
  const cells = new Uint8Array(rows * columns);
  let end = 0;
  for (const run of grid.runs.split(" ")) {
    const [country, length] = run.split(":");
    const from = end;
    end += parseInt(length, 36);
    cells.fill(parseInt(country, 36), from, end);
  }
  const cell = (degrees: number, count: number) =>
    Math.min(count - 1, Math.max(0, Math.floor(degrees * perDegree)));
  return (lat, lon) =>
    names[cells[cell(lat + 90, rows) * columns + cell(lon + 180, columns)] - 1];
}
