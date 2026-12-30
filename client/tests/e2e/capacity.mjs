// A full server, on a desktop and a phone: the page says so, asks again on its
// own, shows aircraft once it has a slot, and gives the slot back when it is
// hidden or left. The API is answered here, from the contract fixtures.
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
const rejected = fixture("error-at_capacity.json");
// The first backoff (2 s) then sets the wait, so the check is quick.
rejected.error.retry_after_s = 1;

const SCREENS = {
  desktop: {},
  phone: {
    viewport: { width: 320, height: 568 },
    hasTouch: true,
    isMobile: true,
  },
  "phone, landscape": {
    viewport: { width: 667, height: 375 },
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

/** Hides or shows the page as the browser does for a tab or app switch. */
const setVisible = (page, visible) =>
  page.evaluate(
    (state) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => state,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    },
    visible ? "visible" : "hidden",
  );

export async function capacity(browser, url) {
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
  let isFull = true;
  const polls = [];
  // Recorded in the page: Playwright does not see the requests of a page that
  // is being left. live-e2e.mjs checks that they reach a real server.
  await page.addInitScript(() => {
    const send = globalThis.fetch.bind(globalThis);
    globalThis.fetch = async (input, init) => {
      if (init?.method !== "DELETE") return send(input, init);
      const line = `${input} ${init.headers["X-Viewer-Id"]} ${init.keepalive}\n`;
      sessionStorage.releases = (sessionStorage.releases ?? "") + line;
      return new Response(null, { status: 204 });
    };
  });
  const releases = () => page.evaluate(() => sessionStorage.releases ?? "");
  const release = (id) => `/api/v1/session ${id} true\n`;
  await page.route("**/api/v1/**", (route) => {
    const request = route.request();
    polls.push({ id: request.headers()["x-viewer-id"], at: Date.now() });
    return isFull
      ? route.fulfill({
          status: 503,
          headers: { "Retry-After": "1" },
          json: rejected,
        })
      : route.fulfill({ json: current() });
  });
  try {
    await page.goto(url + "?source=live");
    const notice = page.locator('#live-loading[data-state="capacity"]');
    await notice.waitFor();
    assert.match(
      await notice.innerText(),
      /Sky Karen is at capacity right now\.\s+Please try again shortly\. This page retries in \d s\./,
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
      "At capacity",
    );

    // It asks again by itself, but not at once.
    const deadline = Date.now() + 15_000;
    while (polls.length < 2 && Date.now() < deadline)
      await page.waitForTimeout(50);
    const waited = polls[1].at - polls[0].at;
    assert.ok(waited >= 1900, `${screen}: retried after ${waited} ms`);
    isFull = false;
    await notice.waitFor({ state: "detached" });
    await page.locator("#feed").waitFor({ state: "detached" });

    // Hidden: the slot is free. Shown: it asks for a new one.
    const held = polls.at(-1).id;
    const before = polls.length;
    await setVisible(page, false);
    await page.waitForTimeout(200);
    assert.equal(await releases(), release(held), screen);
    assert.equal(polls.length, before, "a hidden page polls nothing");
    const again = page.waitForRequest((r) => r.url().includes("/api/v1/live"));
    await setVisible(page, true);
    const next = (await again).headers()["x-viewer-id"];
    assert.notEqual(next, held);

    // Left for another page: the browser itself sends the signals.
    // The other page has the same origin, so it can read the record.
    await page.goto(url + "terrain.txt");
    assert.equal(await releases(), release(held) + release(next), screen);
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, [], "requests that left the preview server");
  } finally {
    await page.close();
  }
}
