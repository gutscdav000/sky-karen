// Shared setup for the browser checks. Results must not depend on the runner's
// speed or on the network: pages have a fixed viewport, every wait is on page
// state with one generous limit, and no request leaves the preview server.
import { chromium } from "playwright-core";

/**
 * Google Chrome by default. E2E_BROWSER_PATH runs another Chromium build
 * instead, for example Playwright's own on a machine without Chrome.
 * `options` go to Playwright's launch, for example `{ headless: false }`.
 */
export function launchBrowser(
  args = ["--enable-unsafe-swiftshader"],
  options = {},
) {
  const executablePath = process.env.E2E_BROWSER_PATH;
  return chromium.launch(
    executablePath
      ? { executablePath, args, ...options }
      : { channel: "chrome", args, ...options },
  );
}

/**
 * The limit for every wait. A wait ends as soon as the page reaches the state,
 * so a long limit costs a fast runner nothing and spares a slow one.
 */
export const TIMEOUT_MS = 30000;

/** The basemap style of the airport map (src/rendering/basemap/local.ts). */
export const STYLE_URL = "https://tiles.openfreemap.org/styles/dark";

/** A small local style in place of OpenFreeMap: one point, no tiles, fonts or sprites. */
export const STUB_STYLE = {
  version: 8,
  sources: {
    airport: {
      type: "geojson",
      data: { type: "Point", coordinates: [-82.5332475, 27.9754694] },
    },
  },
  layers: [
    { id: "background", type: "background" },
    { id: "point", type: "circle", source: "airport" },
  ],
};

/**
 * A new page with a fixed viewport (options override it). Requests to other
 * origins never reach the network: the basemap style gets STUB_STYLE, and any
 * other request is aborted and listed in `blocked`. Check that `blocked` is
 * empty at the end. A page.route() registered later takes precedence.
 */
export async function testPage(browser, url, options = {}) {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
    ...options,
  });
  page.setDefaultTimeout(TIMEOUT_MS);
  // Terrarium RGB (128, 0, 0) encodes sea level.
  const terrain = Buffer.from(
    await page.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = c.height = 256;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#800000";
      ctx.fillRect(0, 0, 256, 256);
      return c.toDataURL().split(",")[1];
    }),
    "base64",
  );
  const origin = new URL(url).origin;
  const blocked = [];
  await page.route(
    (u) => /^https?:$/.test(u.protocol) && u.origin !== origin,
    (route) => {
      const target = route.request().url();
      if (
        target.startsWith(
          "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/",
        )
      )
        return route.fulfill({ contentType: "image/png", body: terrain });
      if (target === STYLE_URL) return route.fulfill({ json: STUB_STYLE });
      blocked.push(target);
      return route.abort("blockedbyclient");
    },
  );
  return { page, blocked };
}

/**
 * Moves the ?source=mock-live script to step n (see presentAt and statusAt in
 * src/data/live/mock.ts). The page must have loaded with ?mockStep, which
 * holds the script until this is called.
 */
export async function setMockStep(page, n) {
  await page.evaluate((step) => window.skyKarenMock.setStep(step), n);
}
