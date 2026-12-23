// A tap target on screen: a centre, the radius a tap may land within, and
// what the tap selects.
export type Hit<T> = { x: number; y: number; radius: number; value: T };

// What a tap at (x, y) selects: the nearest of the targets whose radius
// contains it. On an exact tie the first in list order wins.
export function pick<T>(hits: readonly Hit<T>[], x: number, y: number) {
  let best: Hit<T> | undefined;
  let bestDistance = Infinity;
  for (const h of hits) {
    const distance = Math.hypot(x - h.x, y - h.y);
    if (distance < h.radius && distance < bestDistance) {
      best = h;
      bestDistance = distance;
    }
  }
  return best?.value;
}
