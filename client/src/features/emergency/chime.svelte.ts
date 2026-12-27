// The sound of a new emergency squawk (F-22), made with Web Audio: no file to
// load. On by default; the choice is kept in this browser. A browser can
// refuse sound until the user has clicked or typed on the page. Then an event
// stays silent for good: a late sound would mean nothing.

/** The browser parts it needs; any of them can be missing. */
export interface ChimePorts {
  context?: () => AudioContext;
  storage?: Pick<Storage, "getItem" | "setItem">;
  /** Milliseconds the browser gets to start the audio. */
  waitMs?: number;
}

const MEMORY_KEY = "skykaren.emergency-muted";
/** User gestures after which browsers allow sound. */
const GESTURES = ["pointerdown", "pointerup", "touchend", "keydown"] as const;
/** One chime: two tones, high then low, in hertz. */
const TONES = [880, 660];
const TONE_S = 0.22;
/** From one chime to the next. */
const CHIME_S = 0.7;
const VOLUME = 0.2;

export function browserAudio(): ChimePorts {
  let storage: Storage | undefined;
  try {
    storage = localStorage;
  } catch {
    // Storage is blocked.
  }
  return { context: () => new AudioContext(), storage };
}

export class Chime {
  muted = $state(false);
  /** The browser refused the last sound; the next gesture allows sound. */
  blocked = $state(false);
  private audio: { context: AudioContext; volume: GainNode } | undefined;
  /** When the last scheduled chime ends, on the audio clock. */
  private busyUntil = 0;

  constructor(private readonly ports: ChimePorts) {
    try {
      this.muted = ports.storage?.getItem(MEMORY_KEY) === "1";
    } catch {
      // Storage is blocked.
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.audio) this.audio.volume.gain.value = muted ? 0 : VOLUME;
    try {
      this.ports.storage?.setItem(MEMORY_KEY, muted ? "1" : "0");
    } catch {
      // Kept until the page reloads.
    }
  }

  /** Starts the audio at the user's gestures. Returns a function that stops that. */
  arm(target: EventTarget): () => void {
    const start = () => {
      if (!this.muted) void this.start();
    };
    const options = { capture: true, passive: true };
    for (const type of GESTURES) target.addEventListener(type, start, options);
    return () => {
      for (const type of GESTURES)
        target.removeEventListener(type, start, options);
    };
  }

  /** Sounds one chime per event, one after another, if the browser allows it. */
  async play(events: number): Promise<void> {
    if (events < 1 || this.muted) return;
    const audio = await this.start();
    if (!audio || this.muted) return;
    const { context, volume } = audio;
    let at = Math.max(context.currentTime, this.busyUntil);
    for (let i = 0; i < events; i++, at += CHIME_S)
      TONES.forEach((hertz, k) => {
        const from = at + k * TONE_S;
        const tone = context.createOscillator();
        const envelope = context.createGain();
        tone.frequency.value = hertz;
        // A short rise and fall: no clicks.
        envelope.gain.setValueAtTime(0, from);
        envelope.gain.linearRampToValueAtTime(1, from + 0.02);
        envelope.gain.linearRampToValueAtTime(0, from + TONE_S);
        tone.connect(envelope);
        envelope.connect(volume);
        tone.start(from);
        tone.stop(from + TONE_S);
      });
    this.busyUntil = at;
  }

  /** The running audio, or undefined while the browser refuses it. */
  private async start() {
    if (!this.ports.context) return undefined;
    try {
      const audio = (this.audio ??= this.open(this.ports.context()));
      const { context } = audio;
      if (context.state !== "running")
        // Without a gesture, Chrome leaves this promise pending.
        await Promise.race([
          context.resume(),
          new Promise((done) => setTimeout(done, this.ports.waitMs ?? 300)),
        ]);
      this.blocked = context.state !== "running";
      return this.blocked ? undefined : audio;
    } catch {
      this.blocked = true;
      return undefined;
    }
  }

  private open(context: AudioContext) {
    const volume = context.createGain();
    volume.gain.value = VOLUME;
    volume.connect(context.destination);
    return { context, volume };
  }
}
