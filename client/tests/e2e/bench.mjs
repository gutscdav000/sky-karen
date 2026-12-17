// Frame-time benchmark for the globe with a scaled simulator.
// Usage (from client/): npm run bench [-- <aircraft> <frames>]
// Defaults: 12000 aircraft, 300 measured frames. Requires Google Chrome.
// Prints one JSON line per browser variant: update + render CPU time per frame,
// and the same time after gl.finish(), which includes the GPU work.
import { chromium } from "playwright-core";
import { createServer } from "vite";

const count = Number(process.argv[2] ?? 12000);
const frames = Number(process.argv[3] ?? 300);
const warmup = 30;
const variants = {
  gpu: ["--enable-gpu", "--use-angle=metal", "--ignore-gpu-blocklist"],
  swiftshader: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
};
const stat = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return { mean, p95: s[Math.floor(0.95 * s.length)], max: s.at(-1) };
};
const round = (_, v) => (typeof v === "number" ? Math.round(v * 100) / 100 : v);

const server = await createServer({
  server: { host: "127.0.0.1", port: 0 },
  logLevel: "error",
});
await server.listen();
const base = server.resolvedUrls.local[0];
try {
  for (const [variant, args] of Object.entries(variants)) {
    const browser = await chromium.launch({ channel: "chrome", args });
    try {
      const p = await browser.newPage({
        viewport: { width: 1280, height: 720 },
      });
      const errors = [];
      p.on("pageerror", (e) => errors.push(e.message));
      await p.goto(`${base}?simCount=${count}&bench`);
      await p.waitForFunction(
        (n) => window.__frames?.cpu.length >= n,
        warmup + frames,
        { timeout: 600000, polling: 500 },
      );
      const r = await p.evaluate(() => {
        const gl = document
          .querySelector("canvas[data-engine]")
          .getContext("webgl2");
        const info = gl.getExtension("WEBGL_debug_renderer_info");
        return {
          gpu: gl.getParameter(
            info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER,
          ),
          cpu: window.__frames.cpu,
          finished: window.__frames.finished,
        };
      });
      const cut = (xs) => xs.slice(warmup, warmup + frames);
      console.log(
        JSON.stringify(
          {
            variant,
            aircraft: count,
            frames,
            gpu: r.gpu,
            updateRender: stat(cut(r.cpu)),
            withGpuFinish: stat(cut(r.finished)),
            errors,
          },
          round,
        ),
      );
    } finally {
      await browser.close();
    }
  }
} finally {
  await server.close();
}
