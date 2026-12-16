export type Point = [number, number];
export interface Flight {
  id: string;
  from: string;
  to: string;
  airline: string;
  model: string;
  distance: number;
  duration: number;
  speed: number;
  alt: number;
  offset: number;
  path: (fraction: number) => Point;
}
export const progress = (f: Flight, t: number) =>
  (((f.offset + t / f.duration) % 1) + 1) % 1;
export const altitude = (f: Flight, p: number) =>
  Math.round(Math.min(f.alt, Math.min(p, 1 - p) * f.duration * 30) / 100) * 100;
export const clock = (t: number) =>
  new Date(t * 1000).toISOString().slice(11, 19);
