// The motion model with its per-frame math in WebAssembly: the Rust crate
// server/motion-kernel, built by `npm run wasm`. Same interface and same
// output as MotionModel (the golden motion test runs both); used by the
// motion worker for `?motion=wasm`. See client/README.md ("Motion worker").
//
// The aircraft ids, the slot table and the config stay here; the kernel
// knows aircraft only by slot. Each draw copies the kernel's frame into the
// MotionFrame buffer, so the buffer can still move to the main thread.
import { drawDelayS, motionConfig, type MotionConfig } from "../config.ts";
import { toLatLon, type Vec3 } from "../geo.ts";
import {
  MOTION_PHASES,
  MotionFrame,
  usableSample,
  type DrawState,
  type MotionSample,
} from "../model.ts";

/** The exports of motion_kernel.wasm; see server/motion-kernel/src/ffi.rs. */
export interface MotionKernel {
  memory: WebAssembly.Memory;
  earth_radius_m(): number;
  reset(): void;
  configure(
    delayS: number,
    drMaxS: number,
    backExtrapolateMaxS: number,
    staleFadeStartS: number,
    staleRemoveS: number,
    errorDecayS: number,
    altErrorDecayS: number,
    crossfadeKm: number,
    crossfadeS: number,
    fadeInS: number,
    altDrMaxS: number,
    bufferSize: number,
    maxHermiteGapS: number,
    altRateWeight: number,
  ): void;
  ingest(
    slot: number,
    serverNow: number,
    t: number,
    lat: number,
    lon: number,
    alt: number,
    gs: number,
    trk: number,
    vr: number,
  ): void;
  remove(slot: number): void;
  /** Draws for `capacity` slots; returns how many slots it dropped. */
  draw(serverNow: number, capacity: number): number;
  frame_f64s(): number;
  frame_u8s(): number;
  dropped(): number;
  ghost(slot: number): number;
}

/** Compiles and starts a kernel from the bytes of motion_kernel.wasm. */
export async function instantiateKernel(
  bytes: BufferSource,
): Promise<MotionKernel> {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports as unknown as MotionKernel;
}

/** Float64 fields of a MotionFrame slot; see `MotionFrame.attach`. */
const F64_FIELDS = 12;

export class WasmMotionModel {
  private cfg: MotionConfig;
  /** Slot of each aircraft, in the order the aircraft appeared. */
  private readonly slots = new Map<string, { slot: number }>();
  private readonly out = new MotionFrame(this.slots);
  /** Freed slots, reused before the frame grows. */
  private readonly free: number[] = [];

  /**
   * Takes over `kernel`: one model per kernel instance, since the kernel's
   * state is global to its instance. Drops what the kernel held.
   */
  constructor(
    private readonly kernel: MotionKernel,
    config: Partial<MotionConfig> = {},
  ) {
    this.cfg = motionConfig(config);
    kernel.reset();
    this.configure();
  }

  get config(): Readonly<MotionConfig> {
    return this.cfg;
  }

  get delayS(): number {
    return drawDelayS(this.cfg);
  }

  get size(): number {
    return this.slots.size;
  }

  has(id: string): boolean {
    return this.slots.has(id);
  }

  setNextPollS(seconds: number): void {
    if (seconds === this.cfg.nextPollS) return;
    this.cfg = motionConfig({ ...this.cfg, nextPollS: seconds });
    this.configure();
  }

  ingest(id: string, sample: MotionSample, serverNow: number): void {
    if (!usableSample(sample)) return;
    let entry = this.slots.get(id);
    if (!entry) {
      entry = { slot: this.claimSlot(id) };
      this.slots.set(id, entry);
    }
    this.kernel.ingest(
      entry.slot,
      serverNow,
      sample.t,
      sample.lat,
      sample.lon,
      sample.alt ?? NaN,
      sample.gs ?? NaN,
      sample.trk ?? NaN,
      sample.vr ?? NaN,
    );
  }

  remove(id: string): void {
    const entry = this.slots.get(id);
    if (!entry) return;
    this.kernel.remove(entry.slot);
    this.release(id, entry.slot);
  }

  /** As `MotionModel.draw`: the same frame object every time. */
  draw(serverNow: number): MotionFrame {
    const f = this.out;
    const k = this.kernel;
    f.reserve(f.count); // A new buffer if the last one was transferred.
    f.serverNow = serverNow;
    const n = f.capacity;
    const dropped = k.draw(serverNow, n);
    // Read memory.buffer after the call: a memory that grew has a new one.
    const mem = k.memory.buffer;
    if (dropped > 0) {
      const slots = new Uint32Array(mem, k.dropped(), dropped);
      for (const slot of slots) {
        const id = f.ids[slot];
        if (id !== null && id !== undefined) this.release(id, slot);
      }
    }
    new Float64Array(f.buffer, 0, F64_FIELDS * n).set(
      new Float64Array(mem, k.frame_f64s(), F64_FIELDS * n),
    );
    new Uint8Array(f.buffer, F64_FIELDS * 8 * n, 2 * n).set(
      new Uint8Array(mem, k.frame_u8s(), 2 * n),
    );
    return f;
  }

  /** As `MotionModel.adopt`. */
  adopt(buffer: ArrayBuffer): void {
    const f = this.out;
    if (buffer.byteLength < MotionFrame.bytes(Math.max(f.count, 1))) return;
    if (buffer.byteLength % MotionFrame.bytes(1) !== 0) return;
    f.attach(buffer);
  }

  /** As `MotionModel.frame`: draw states as new objects, for tests. */
  frame(serverNow: number): DrawState[] {
    const f = this.draw(serverNow);
    const out: DrawState[] = [];
    for (const [id, { slot: i }] of this.slots) {
      if (!f.drawn[i]) continue;
      const pos: Vec3 = [f.pos[i * 3], f.pos[i * 3 + 1], f.pos[i * 3 + 2]];
      const [lat, lon] = toLatLon(pos);
      out.push({
        id,
        pos,
        lat,
        lon,
        alt: f.alt[i],
        heading: f.heading[i],
        speed: f.speed[i],
        vr: f.vr[i],
        phase: MOTION_PHASES[f.phase[i]],
        opacity: f.opacity[i],
        ghost: this.ghost(i, f.ghostOpacity[i]),
      });
    }
    return out;
  }

  private ghost(slot: number, opacity: number): DrawState["ghost"] {
    if (Number.isNaN(opacity)) return undefined;
    const g = new Float64Array(
      this.kernel.memory.buffer,
      this.kernel.ghost(slot),
      5,
    );
    if (Number.isNaN(g[0])) return undefined;
    const pos: Vec3 = [g[0], g[1], g[2]];
    const [lat, lon] = toLatLon(pos);
    return { pos, lat, lon, alt: g[3], heading: g[4], opacity };
  }

  private configure(): void {
    const c = this.cfg;
    this.kernel.configure(
      this.delayS,
      c.drMaxS,
      c.backExtrapolateMaxS,
      c.staleFadeStartS,
      c.staleRemoveS,
      c.errorDecayS,
      c.altErrorDecayS,
      c.crossfadeKm,
      c.crossfadeS,
      c.fadeInS,
      c.altDrMaxS,
      c.bufferSize,
      c.maxHermiteGapS,
      c.altRateWeight,
    );
  }

  private claimSlot(id: string): number {
    const f = this.out;
    const slot = this.free.pop() ?? f.count++;
    f.reserve(f.count);
    f.ids[slot] = id;
    f.drawn[slot] = 0;
    return slot;
  }

  private release(id: string, slot: number): void {
    this.slots.delete(id);
    this.out.ids[slot] = null;
    this.out.drawn[slot] = 0;
    this.free.push(slot);
  }
}
