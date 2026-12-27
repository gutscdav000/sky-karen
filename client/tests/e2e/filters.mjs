// F-23: the filter panel on desktop and on a phone, and the search combobox.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { testPage } from "./harness.mjs";
import { scan } from "./pick.mjs";

const LIVE = "?source=mock-live&mockPoll=2&mockStep=0";
const drawn = (page, n) => page.locator(`#map[data-aircraft="${n}"]`).waitFor();
const count = async (page) =>
  (await page.locator("#filter-count").innerText()).replace(/\s+/g, " ").trim();
const chip = (page, name) =>
  page.locator("#filter-panel").getByRole("button", { name });

export async function filters(browser, url) {
  await desktop(browser, url);
  await combobox(browser, url);
  await phone(browser, url);
  await phoneHistory(browser, url);
  await lookups(browser, url);
}

const fixture = (name) =>
  JSON.parse(
    readFileSync(
      new URL(`../../../contracts/fixtures/v1/${name}.json`, import.meta.url),
    ),
  );

/**
 * Clicks a button and returns what the renderer got in the next animation
 * frame: the number of frames it drew since the click, and the aircraft.
 */
const nextFrame = (page, selector, text) =>
  page.evaluate(
    async ([selector, text]) => {
      const button = [...document.querySelectorAll(selector)].find((b) =>
        b.textContent.includes(text),
      );
      const before = skyKarenProbe.drawn().frames;
      button.click();
      await new Promise((r) => requestAnimationFrame(r));
      const { frames, icao24 } = skyKarenProbe.drawn();
      return { frames: frames - before, icao24: [...icao24].sort() };
    },
    [selector, text],
  );

async function open(browser, url, options = {}) {
  const { page, blocked } = await testPage(browser, url, {
    reducedMotion: "reduce",
    ...options,
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const done = async () => {
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, [], "requests that left the preview server");
    await page.close();
  };
  return { page, done };
}

async function desktop(browser, url) {
  const { page, done } = await open(browser, url);
  // ?fps=60: every animation frame draws, also on a slow machine.
  await page.goto(url + LIVE + "&probe=1&fps=60");
  await drawn(page, 3);
  assert.equal(await count(page), "3 / 3 aircraft");
  const toggle = page.getByRole("button", { name: /^Filters/ });
  await toggle.focus();
  await page.keyboard.press("Enter");
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");

  // One click, one frame: the next frame draws exactly the new list.
  const next = async (selector, text, icao24) =>
    assert.deepEqual(
      await nextFrame(page, selector, text),
      { frames: 1, icao24 },
      `the frame after ${text || selector}`,
    );
  const chips = "#filter-panel button";
  await next(chips, "Unknown", ["a1b2c3"]);
  await next(chips, "Passenger", ["3c6444", "4ca1b2", "a1b2c3"]);
  await next(chips, "Unknown", ["3c6444", "4ca1b2"]);
  await page.getByText("Advanced filters").click();
  await next(chips, "30,000–40,000 ft", ["3c6444"]);
  await next(chips, "400–500 kt", ["3c6444"]);
  await next("#filter-reset", "", ["3c6444", "4ca1b2", "a1b2c3"]);
  await page.getByText("Advanced filters").click();
  await next(chips, "Unknown", ["a1b2c3"]);
  assert.equal(await count(page), "1 / 3 aircraft");
  const unknown = chip(page, /^Unknown/).first();
  assert.equal(await unknown.getAttribute("aria-pressed"), "true");

  // OR within the dimension, AND across dimensions.
  await chip(page, /^Passenger/).click();
  await drawn(page, 3);
  await page.getByText("Advanced filters").click();
  const operator = page.getByLabel("Operator", { exact: true });
  await operator.fill("ryanair");
  await operator.press("Enter");
  await drawn(page, 1);

  // The search finds only what the filters show.
  const search = page.getByRole("combobox", { name: /^Search/ });
  await search.fill("DLH4AB");
  assert.equal(await page.getByRole("option", { name: /DLH4AB/ }).count(), 0);
  await search.fill("RYR12KP");
  await page.getByRole("option", { name: /RYR12KP/ }).waitFor();
  await search.press("Escape");

  // The link keeps the filters.
  await page.waitForFunction(() => location.hash.includes("op=RYANAIR"));
  await page.reload();
  await drawn(page, 1);
  assert.equal(await count(page), "1 / 3 aircraft");

  await page.getByRole("button", { name: "Reset filters" }).click();
  await drawn(page, 3);
  await page.waitForFunction(() => !/cat=|op=/.test(location.hash));
  await done();

  // Nothing passes: nothing is under the pointer anywhere.
  const { page: sim, done: simDone } = await open(browser, url);
  await sim.goto(url + "#op=NOBODY");
  await sim.locator("canvas[data-engine]").waitFor();
  await drawn(sim, 0);
  assert.equal(await scan(sim, "pointer"), undefined);
  assert.equal(await sim.locator("article").count(), 0);
  await sim.getByRole("button", { name: "Reset filters" }).click();
  await sim.locator('#map:not([data-aircraft="0"])').waitFor();
  assert.ok(await scan(sim, "pointer"));
  await simDone();
}

/** The search is an ARIA combobox: the arrows move, Enter picks. */
async function combobox(browser, url) {
  const { page, done } = await open(browser, url);
  await page.goto(url);
  await page.locator("canvas[data-engine]").waitFor();
  const search = page.getByRole("combobox", { name: /^Search/ });
  assert.equal(await search.getAttribute("aria-expanded"), "false");
  await search.fill("LHR");
  assert.equal(await search.getAttribute("aria-expanded"), "true");
  const active = () =>
    page.evaluate(() => {
      const id = document.activeElement.getAttribute("aria-activedescendant");
      return id && document.getElementById(id)?.textContent.trim();
    });
  assert.equal(await active(), null);
  const options = page.getByRole("option");
  const label = async (i) => (await options.nth(i).textContent()).trim();
  await search.press("ArrowDown");
  assert.equal(await active(), await label(0));
  await search.press("ArrowUp");
  assert.equal(await active(), await label((await options.count()) - 1));
  await search.press("ArrowDown");
  await search.press("ArrowDown");
  assert.equal(await active(), await label(1));
  assert.equal(await options.nth(1).getAttribute("aria-selected"), "true");
  // Airports come first; the first flight is after them.
  const flight = page.locator("#results button:not(.airport-result)").first();
  const callsign = (await flight.locator("b").textContent()).trim();
  while ((await flight.getAttribute("aria-selected")) !== "true")
    await search.press("ArrowDown");
  await search.press("Enter");
  assert.equal(await page.locator("h2").textContent(), callsign);
  assert.equal(await search.getAttribute("aria-expanded"), "false");
  await done();
}

async function phone(browser, url) {
  const { page, done } = await open(browser, url, {
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  await page.goto(url + LIVE);
  await drawn(page, 3);
  const toggle = page.getByRole("button", { name: /^Filters/ });
  const panel = page.locator("#filter-panel");
  for (const [width, height] of [
    [390, 844],
    [320, 568],
    [844, 390],
  ]) {
    await page.setViewportSize({ width, height });
    await toggle.tap();
    const box = await panel.boundingBox();
    assert.ok(
      box.x >= 0 &&
        box.y >= 0 &&
        box.x + box.width <= width &&
        box.y + box.height <= height,
      `the panel fits the screen at ${width}: ${JSON.stringify(box)}`,
    );
    const cargo = chip(page, /^Cargo/);
    assert.ok((await cargo.boundingBox()).height >= 40);
    // A tap lands only if nothing covers the chip.
    await cargo.tap();
    await drawn(page, 0);
    // The phone bar has no room for the word "aircraft".
    assert.equal(await count(page), "0 / 3");
    await page.getByRole("button", { name: "Reset filters" }).tap();
    await drawn(page, 3);
    await toggle.tap();
    await panel.waitFor({ state: "detached" });
  }
  await done();
}

/** Flight history on a phone keeps the filters within reach. */
async function phoneHistory(browser, url) {
  const { page, done } = await open(browser, url, {
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  for (const [width, height] of [
    [390, 844],
    [320, 568],
    [844, 390],
  ]) {
    const at = ` at ${width}×${height}`;
    await page.setViewportSize({ width, height });
    await page.goto("about:blank");
    await page.goto(url + LIVE + "#sel=3c6444&flight=1&cs=DLH");
    await page.locator('#map[data-trace-legs="2"]').waitFor();
    assert.equal(await count(page), "1 / 3", at);
    const search = page.getByRole("combobox", { name: /^Search/ });
    await search.fill("RYR12KP");
    assert.equal(
      await page.getByRole("option", { name: /RYR12KP/ }).count(),
      0,
    );
    await search.fill("");
    await search.press("Escape");
    // A tap lands only if nothing covers the button.
    const toggle = page.getByRole("button", { name: /^Filters/ });
    await toggle.tap();
    const box = await page.locator("#filter-panel").boundingBox();
    assert.ok(
      box.x >= 0 && box.y >= 0 && box.x + box.width <= width,
      `the panel fits the screen${at}: ${JSON.stringify(box)}`,
    );
    assert.ok(box.y + box.height <= height, `the panel fits${at}`);
    await chip(page, /^Passenger/).tap();
    await toggle.tap();
    await page.locator("#history-toggle").tap();
    await page.locator("#trace-state").waitFor();
    await page.locator("#history-toggle").tap();
    await page.getByRole("button", { name: "Reset filters" }).tap();
    // Still in the history, and the search finds every aircraft again.
    assert.ok(await page.locator("#history-toggle").isVisible(), at);
    await search.fill("RYR12KP");
    await page.getByRole("option", { name: /RYR12KP/ }).waitFor();
  }
  await done();
}

/** Hiding the selected aircraft and showing it again looks nothing up again. */
async function lookups(browser, url) {
  const { page, done } = await open(browser, url);
  const seen = [];
  // Failed lookups are not kept: a second one would be a second request.
  await page.route("**/api/v1/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/live")) {
      const body = fixture("live-full");
      const shift = Math.floor(Date.now() / 1000 - body.server_time);
      body.server_time += shift;
      body.upd.t = body.upd.t.map((t) => t + shift);
      return route.fulfill({ json: body });
    }
    seen.push(pathname);
    return route.fulfill({
      status: 503,
      json: fixture("error-upstream_unavailable"),
    });
  });
  await page.goto(url + "?source=live");
  await drawn(page, 3);
  const search = page.getByRole("combobox", { name: /^Search/ });
  await search.fill("DLH4AB");
  await search.press("Enter");
  await page.getByText("Aircraft details unavailable").waitFor();
  assert.equal(seen.length, 1, seen.join());
  await page.getByRole("button", { name: /^Filters/ }).click();
  await chip(page, /^Cargo/).click();
  await page.locator("article").waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Reset filters" }).click();
  await page.getByRole("button", { name: /^Filters/ }).click();
  // The answer it already had, without a new lookup.
  await page.getByText("Aircraft details unavailable").waitFor();
  assert.equal(seen.length, 1, seen.join());
  await done();
}
