/**
 * The request and cost model of docs/weather-radar-feasibility.md. Not part of
 * the app: it only keeps the report's figures reproducible.
 */

/** Viewers with the overlay on at the same time, all day. Assumed. */
export const LOADS = { Low: 5, Typical: 50, High: 500 };

/** Environment Canada publishes a frame every 6 minutes. */
const FRAMES_PER_HOUR = 10;
const FRAMES_PER_DAY = 24 * FRAMES_PER_HOUR;
const HOURS_PER_MONTH = 730;
const GIB = 2 ** 30;

/** The largest of 6 frames measured over 2.5 hours, in bytes. */
const IMAGE_BYTES = { small: 117_379, large: 415_127 };
type ImageSize = keyof typeof IMAGE_BYTES;

/**
 * The largest of 6 coverage masks. Every frame has its own mask, because a
 * radar can fail between two frames. One size serves both image sizes.
 */
const MASK_BYTES = 53_123;

/** Assumed: pans or zooms per viewer and hour that need a new set of tiles. */
const VIEW_CHANGES_PER_HOUR = 60;
const TILE_PX = 256;

/** Assumed: Cloudflare locations that each fetch every frame once. */
const EDGE_LOCATIONS = 20;

/** The droplet's monthly transfer, and the price of more. */
const ALLOWANCE_GIB = 500;
const USD_PER_GIB = 0.01;

/** Our server asks for everything once, for all viewers. */
export function relayRequestsPerDay() {
  const timeChecks = 24 * 60;
  const images = FRAMES_PER_DAY * Object.keys(IMAGE_BYTES).length;
  const coverageMasks = FRAMES_PER_DAY;
  return timeChecks + images + coverageMasks;
}

/** Each browser asks the provider for the frame time, one image and its mask. */
export function directImagesPerDay(viewers: number) {
  return viewers * FRAMES_PER_DAY * 3;
}

/** The most tiles that a view can touch. */
export function tilesInView(width: number, height: number) {
  return (Math.ceil(width / TILE_PX) + 1) * (Math.ceil(height / TILE_PX) + 1);
}

/** Each browser asks for tiles of the radar and the mask, with no cache hits. */
export function tileRequestsPerDay(
  viewers: number,
  width: number,
  height: number,
) {
  const reloads = FRAMES_PER_HOUR + VIEW_CHANGES_PER_HOUR;
  const layers = 2;
  return viewers * tilesInView(width, height) * layers * reloads * 24;
}

/** What all viewers download in a month: an image and its mask per frame. */
export function monthlyGiB(viewers: number, size: ImageSize) {
  const frames = FRAMES_PER_HOUR * HOURS_PER_MONTH;
  return (viewers * frames * (IMAGE_BYTES[size] + MASK_BYTES)) / GIB;
}

/** What the droplet sends in a month if Cloudflare caches the images. */
export function edgeCachedGiB(viewers: number) {
  const { small, large } = IMAGE_BYTES;
  const frames = FRAMES_PER_HOUR * HOURS_PER_MONTH;
  const everyLocation =
    (EDGE_LOCATIONS * frames * (small + large + MASK_BYTES)) / GIB;
  return Math.min(monthlyGiB(viewers, "large"), everyLocation);
}

/** The monthly price of a transfer from the droplet. */
export function overageUsd(gib: number) {
  return Math.max(0, gib - ALLOWANCE_GIB) * USD_PER_GIB;
}
