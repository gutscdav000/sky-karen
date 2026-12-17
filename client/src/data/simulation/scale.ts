// Development aid: `?simCount=12000` scales the simulator for render tests.
export const maxSimCount = 50000;

/** Read the requested fleet size. Production builds always return undefined. */
export function simCount(search: string, dev: boolean) {
  if (!dev) return;
  const raw = new URLSearchParams(search).get("simCount");
  if (!raw) return;
  const count = Math.floor(Number(raw));
  if (!Number.isFinite(count) || count <= 0) return;
  return Math.min(count, maxSimCount);
}

/** A seeded generator, so one count always gives the same fleet. */
export function seeded(seed = 31) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}
