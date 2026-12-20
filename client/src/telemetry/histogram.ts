// A latency histogram for per-frame timings: fixed memory, no allocation per
// sample, percentiles within 6.25 %.
//
// Values are whole microseconds. 0 to 15 µs get a bucket each; above that,
// every power of two splits into 16 buckets, up to 2^24 µs (16.8 s). A
// percentile is the middle of its bucket, clamped to the largest sample.

const LINEAR = 16;
const SUB_BITS = 4;
const MAX_US = 2 ** 24 - 1;
const BUCKETS = LINEAR + (24 - SUB_BITS) * LINEAR;

/** The bucket of `us` whole microseconds. */
export function bucketOf(us: number): number {
  if (us < LINEAR) return us;
  const e = 31 - Math.clz32(us);
  return LINEAR + (e - SUB_BITS) * LINEAR + ((us >>> (e - SUB_BITS)) & 15);
}

/** The smallest value of bucket `index`, and its width. */
export function bucketRange(index: number): { low: number; width: number } {
  if (index < LINEAR) return { low: index, width: 1 };
  const e = ((index - LINEAR) >> SUB_BITS) + SUB_BITS;
  const sub = (index - LINEAR) & 15;
  const width = 1 << (e - SUB_BITS);
  return { low: (LINEAR + sub) * width, width };
}

export class Histogram {
  private readonly counts = new Uint32Array(BUCKETS);
  count = 0;
  /** Milliseconds. */
  sum = 0;
  /** Milliseconds. */
  max = 0;

  add(ms: number): void {
    const us = Math.min(MAX_US, Math.max(0, Math.round(ms * 1000)));
    this.counts[bucketOf(us)]++;
    this.count++;
    this.sum += ms;
    if (ms > this.max) this.max = ms;
  }

  /** The q-quantile (0 < q ≤ 1) in milliseconds; 0 with no samples. */
  quantile(q: number): number {
    if (this.count === 0) return 0;
    const rank = Math.max(1, Math.ceil(q * this.count));
    let seen = 0;
    for (let i = 0; i < BUCKETS; i++) {
      seen += this.counts[i];
      if (seen >= rank) {
        const { low, width } = bucketRange(i);
        const mid = width === 1 ? low : low + width / 2;
        return Math.min(mid / 1000, this.max);
      }
    }
    return this.max;
  }

  reset(): void {
    this.counts.fill(0);
    this.count = 0;
    this.sum = 0;
    this.max = 0;
  }
}
