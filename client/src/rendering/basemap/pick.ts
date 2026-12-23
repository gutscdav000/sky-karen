// A tap target on screen: a centre, the radius a tap may land within, and
// what the tap selects.
export type Hit<T> = { x: number; y: number; radius: number; value: T };

// What a tap at (x, y) selects.
export function pick<T>(hits: readonly Hit<T>[], x: number, y: number) {
  return hits.find((h) => Math.hypot(x - h.x, y - h.y) < h.radius)?.value;
}
