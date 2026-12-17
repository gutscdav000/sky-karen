// Development aid: `?bench` records how long each globe frame takes.
// `tests/e2e/bench.mjs` reads the samples from `window.__frames`.
export type FrameSamples = {
  /** CPU time of one scene update and render call, in ms. */
  cpu: number[];
  /** The same, plus waiting for the GPU to finish the frame, in ms. */
  finished: number[];
};

export function frameProbe(search: string, canvas: HTMLCanvasElement) {
  if (!new URLSearchParams(search).has("bench")) return;
  const gl = canvas.getContext("webgl2");
  const samples: FrameSamples = { cpu: [], finished: [] };
  (window as unknown as { __frames: FrameSamples }).__frames = samples;
  return function measure<R>(frame: () => R): R {
    const start = performance.now();
    const result = frame();
    const drawn = performance.now();
    gl?.finish();
    samples.cpu.push(drawn - start);
    samples.finished.push(performance.now() - start);
    return result;
  };
}
