export const clock = (t: number) =>
  new Date(t * 1000).toISOString().slice(11, 19);
export const start = 14 * 3600 + 32 * 60;
export function advance(time: number, elapsed: number, speed: number) {
  return (time + Math.min(1, elapsed) * speed) % 86400;
}
export function nextSpeed(speed: number) {
  return ({ 1: 10, 10: 60, 60: 600, 600: 1 } as Record<number, number>)[speed];
}
