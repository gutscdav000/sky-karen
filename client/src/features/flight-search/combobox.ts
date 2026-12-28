// The keys of a search box with a list of results (an ARIA combobox), for the
// header search and the airport board's picker. Pure: no DOM.

/**
 * The index the arrow key makes active in a list of `n` options: from none
 * (-1) to the first or the last, and round at the ends. -1 for an empty list.
 */
export function step(active: number, by: 1 | -1, n: number): number {
  if (!n) return -1;
  if (active < 0 || active >= n) return by > 0 ? 0 : n - 1;
  return (active + by + n) % n;
}

/** The option Enter picks: the active one, else the first. */
export function chosen<T>(
  options: readonly T[],
  active: number,
): T | undefined {
  return options[active] ?? options[0];
}
