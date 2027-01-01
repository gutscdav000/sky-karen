// A server that answers 429, on a desktop and a phone: the page says that it
// was asked to slow down, asks again no sooner than `Retry-After`, and then
// shows the aircraft and the details. The API is answered here, from the
// contract fixtures; live-e2e.mjs meets the real limits.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { testPage } from "./harness.mjs";

const fixture = (name) =>
  JSON.parse(
    readFileSync(
      new URL(`../../../contracts/fixtures/v1/${name}`, import.meta.url),
    ),
  );
const full = fixture("live-full.json");
const limited = fixture("error-rate_limited.json");
const details = fixture("aircraft.json");
const RETRY_S = limited.error.retry_after_s;

const SCREENS = {
  desktop: {},
  phone: {
    viewport: { width: 320, height: 568 },
    hasTouch: true,
    isMobile: true,
  },
};

/** The fixture snapshot as if the server had just made it. */
function current() {
  const now = Date.now() / 1000;
  const shift = Math.floor(now - full.server_time);
  return {
    ...full,
    server_time: now,
    upd: { ...full.upd, t: full.upd.t.map((t) => t + shift) },
  };
}

export async function rateLimit(browser, url) {
  for (const [screen, options] of Object.entries(SCREENS))
    await onScreen(browser, url, screen, options);
}

async function onScreen(browser, url, screen, options) {
  const { page, blocked } = await testPage(browser, url, {
    reducedMotion: "reduce",
    ...options,
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  /** When each request came, by path. The first of each path is refused. */
  const seen = {};
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const times = (seen[path] ??= []);
    times.push(Date.now());
    if (times.length === 1)
      return route.fulfill({
        status: 429,
        headers: { "Retry-After": String(RETRY_S) },
        json: limited,
      });
    if (path.endsWith("/live")) return route.fulfill({ json: current() });
    if (path.endsWith("/trace"))
      return route.fulfill({
        status: 404,
        json: fixture("error-not_found.json"),
      });
    return route.fulfill({ json: details });
  });
  const waited = (path) => {
    const [first, second] = seen[path];
    return second - first;
  };
  try {
    await page.goto(url + "?source=live");
    const notice = page.locator('#live-loading[data-state="limited"]');
    await notice.waitFor();
    assert.match(
      await notice.innerText(),
      /Too many requests\s+The server limits requests right now\. Retry in \d s\./,
    );
    const box = await notice.boundingBox();
    const { width, height } = page.viewportSize();
    assert.ok(
      box.x >= 0 &&
        box.y >= 0 &&
        box.x + box.width <= width &&
        box.y + box.height <= height,
      `the notice must fit on the ${screen}: ${JSON.stringify(box)}`,
    );
    assert.equal(
      (await page.locator("#feed").textContent()).trim(),
      "Retrying",
    );
    await notice.waitFor({ state: "detached" });
    await page.locator("#feed").waitFor({ state: "detached" });
    // 50 ms: the two clock reads are on different sides of a request.
    const polled = waited("/api/v1/live");
    assert.ok(polled >= RETRY_S * 1000 - 50, `${screen}: ${polled} ms`);

    // The details of a selected aircraft arrive after one refusal.
    await page.locator("input[placeholder]").fill("DLH4AB");
    await page.locator("#results button").first().click();
    await page.locator("#reg", { hasText: details.reg }).waitFor({
      state: "attached",
    });
    const asked = waited("/api/v1/aircraft/3c6444");
    assert.ok(asked >= RETRY_S * 1000 - 50, `${screen}: ${asked} ms`);
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, [], "requests that left the preview server");
  } finally {
    await page.close();
  }
}
