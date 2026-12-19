// Flight mode on phones (F-13): the header toggle shows the details card or
// the flight history, at most one at a time. The playback bar, the camera
// controls and the way back to live stay visible and uncovered in every state.
// The flight history starts collapsed to a one-line chip clear of the map
// centre (F-14); a tap expands it.
// On a desktop screen, both panels show as before and there is no toggle.
import assert from "node:assert/strict";
import { testPage } from "./harness.mjs";

/** True if two boxes share any area. */
const overlap = (a, b) =>
  a.x < b.x + b.width - 0.5 &&
  b.x < a.x + a.width - 0.5 &&
  a.y < b.y + b.height - 0.5 &&
  b.y < a.y + a.height - 0.5;

/** Enter flight mode for DLH4AB (the aircraft with a trace in the fixtures). */
async function track(page) {
  await page.locator("input[placeholder]").fill("dlh4ab");
  await page.keyboard.press("Enter");
  await page.locator("h2", { hasText: "DLH4AB" }).waitFor();
  // Compact screens collapse the card; Track this flight is in its details.
  if (await page.locator("article.collapsed").count())
    await page.getByTitle("Toggle details").click();
  await page.locator("#track").click();
  await page.locator('#map[data-trace-legs="2"]').waitFor();
  await page.locator("#timeline").waitFor();
}

export async function flightPanels(browser, url) {
  for (const [width, height] of [
    [390, 844],
    [844, 390],
  ])
    await phone(browser, url, width, height);
  await desktop(browser, url);
}

async function phone(browser, url, width, height) {
  const at = ` at ${width}×${height}`;
  const { page, blocked } = await testPage(browser, url, {
    viewport: { width, height },
    hasTouch: true,
    isMobile: true,
    reducedMotion: "reduce",
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.goto(url + "?source=mock-live&mockPoll=2&mockStep=0");
    await page.locator("canvas[data-engine]").waitFor();
    assert.equal(await page.locator("#panel-toggle").count(), 0);
    await track(page);
    const info = page.getByRole("button", { name: "Info", exact: true });
    const history = page.getByRole("button", { name: "History", exact: true });
    const card = page.locator("article.panel");
    const flight = page.locator("#flight");

    /** Assert which panels show, and that nothing covers the bar or the controls. */
    async function expectShown(state) {
      await page.locator(`body[data-flight-panels="${state}"]`).waitFor();
      assert.equal(
        await info.getAttribute("aria-pressed"),
        `${state === "info"}`,
      );
      assert.equal(
        await history.getAttribute("aria-pressed"),
        `${state === "history"}`,
      );
      assert.equal(await card.isVisible(), state === "info", "card" + at);
      assert.equal(
        await flight.isVisible(),
        state === "history",
        "flight" + at,
      );
      const box = async (selector) => {
        const b = await page.locator(selector).boundingBox();
        assert.ok(b, `${selector} visible${at} (${state})`);
        assert.ok(
          b.x >= 0 &&
            b.y >= 0 &&
            b.x + b.width <= width &&
            b.y + b.height <= height,
          `${selector} on screen${at} (${state})`,
        );
        return b;
      };
      const bar = await box("footer");
      const timeline = await box("#timeline");
      const controls = await box("#orbit-controls");
      const tools = await box("#tools");
      const toggle = await box("#panel-toggle");
      const live = await box("#toggle-live");
      assert.ok(timeline.width >= 100, `the timeline keeps its width${at}`);
      for (const b of [
        await info.boundingBox(),
        await history.boundingBox(),
        live,
      ])
        assert.ok(b.width >= 44 && b.height >= 44, `touch target${at}`);
      const shown =
        state === "info" ? card : state === "history" ? flight : undefined;
      // The column scrolls inside its own box: its visible part is the
      // panel clipped to the column.
      const column = await box("section");
      const panel = shown && (await shown.boundingBox());
      const visible = panel && {
        x: panel.x,
        y: Math.max(panel.y, column.y),
        width: panel.width,
        height:
          Math.min(panel.y + panel.height, column.y + column.height) -
          Math.max(panel.y, column.y),
      };
      const named = { bar, controls, tools, toggle, panel: visible };
      for (const [a, b] of [
        ["bar", "toggle"],
        ["bar", "controls"],
        ["bar", "tools"],
        ["bar", "panel"],
        ["controls", "panel"],
        ["controls", "toggle"],
        ["tools", "panel"],
        ["tools", "toggle"],
      ])
        if (named[a] && named[b])
          assert.ok(
            !overlap(named[a], named[b]),
            `${a} and ${b} overlap${at} (${state}): ${JSON.stringify([named[a], named[b]])}`,
          );
    }

    const chip = page.locator("#history-toggle");
    /** Assert the flight history is collapsed to its chip, or expanded. */
    async function expectHistory(expanded) {
      const state = expanded ? "expanded" : "collapsed";
      assert.equal(await chip.getAttribute("aria-expanded"), `${expanded}`);
      assert.equal(await chip.getAttribute("aria-controls"), "flight-body");
      assert.equal(
        await page.locator("#flight-body").isVisible(),
        expanded,
        `the body is ${state}${at}`,
      );
      assert.equal(await page.locator("#back-live").isVisible(), expanded);
      const c = await chip.boundingBox();
      assert.ok(c.height >= 44, `chip touch target${at}`);
      // The trace credit stays on screen: in the playback bar.
      const credit = page.locator("footer #attribution");
      assert.ok(await credit.isVisible(), `the bar credits${at} (${state})`);
      assert.match(await credit.innerText(), /ADSB\.lol \(ODbL\)/);
      if (expanded) {
        assert.ok(await page.locator("#trace-credit").isVisible());
        return;
      }
      const b = await flight.boundingBox();
      assert.ok(b.height <= 56, `the chip is one line${at}: ${b.height}`);
      assert.ok(b.width <= 220, `the chip is narrow${at}: ${b.width}`);
      const centre = {
        x: width / 2 - 40,
        y: height / 2 - 40,
        width: 80,
        height: 80,
      };
      assert.ok(!overlap(b, centre), `the chip clears the map centre${at}`);
    }

    // Track: the history shows, collapsed to its chip; the details hide.
    await expectShown("history");
    await expectHistory(false);
    // A tap on the chip expands it, another collapses it.
    await chip.tap();
    await expectHistory(true);
    await expectShown("history");
    await chip.tap();
    await expectHistory(false);
    // Expanded, it stays expanded across the toggle.
    await chip.tap();
    // The hidden one shows and replaces the other.
    await info.tap();
    await expectShown("info");
    // The shown one hides: only the map.
    await info.tap();
    await expectShown("none");
    // Scrubbing keeps the choice, and the bar works with both panels hidden.
    const slider = page.getByLabel("Flight history time in UTC");
    await slider.fill("1797432000");
    await page.locator('#timeline[data-at="1797432000"]').waitFor();
    await expectShown("none");
    await page.locator("#to-live").tap();
    await page.locator('#timeline[data-at="live"]').waitFor();
    await history.tap();
    await expectShown("history");
    await expectHistory(true);
    // Live updates keep it too: wait for the next mock poll (2 s).
    const lat = await page.locator("#timeline").getAttribute("data-lat");
    await page.waitForFunction(
      (l) => document.querySelector("#timeline")?.dataset.lat !== l,
      lat,
    );
    await history.tap();
    await expectShown("none");
    // Back to live from the toggle, with the history hidden: the toggle goes
    // and the card follows its usual compact rules again.
    await page.locator("#toggle-live").tap();
    await flight.waitFor({ state: "detached" });
    await page.locator("body:not([data-flight-panels])").waitFor();
    assert.equal(await page.locator("#panel-toggle").count(), 0);
    assert.ok(await card.isVisible(), "the card returns" + at);
    // A new entry starts on the history again, collapsed.
    await track(page);
    await expectShown("history");
    await expectHistory(false);
    await page.keyboard.press("Escape");
    await flight.waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, [], "requests that left the preview server");
  } finally {
    await page.close();
  }
}

async function desktop(browser, url) {
  const { page, blocked } = await testPage(browser, url, {
    viewport: { width: 1280, height: 800 },
    reducedMotion: "reduce",
  });
  try {
    await page.goto(url + "?source=mock-live&mockPoll=2&mockStep=0");
    await page.locator("canvas[data-engine]").waitFor();
    await track(page);
    // No toggle: the card and the history show together, as before.
    assert.equal(await page.locator("#panel-toggle").count(), 0);
    assert.equal(
      await page.evaluate(() => "flightPanels" in document.body.dataset),
      false,
    );
    assert.ok(await page.locator("article.panel").isVisible());
    assert.ok(await page.locator("#flight").isVisible());
    // Not collapsible: the full panel with its own close button.
    assert.equal(await page.locator("#history-toggle").count(), 0);
    assert.ok(await page.locator("#untrack").isVisible());
    assert.ok(await page.locator("#trace-credit").isVisible());
    assert.ok(await page.locator("header aside").isVisible());
    assert.equal(
      await page.locator("footer").evaluate((f) => f.offsetHeight),
      76,
    );
    await page.locator("#back-live").click();
    await page.locator("#flight").waitFor({ state: "detached" });
    assert.deepEqual(blocked, [], "requests that left the preview server");
  } finally {
    await page.close();
  }
}
