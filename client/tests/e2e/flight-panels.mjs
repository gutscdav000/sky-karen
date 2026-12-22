// Flight mode on phones (F-13): the header toggle shows the details card or
// the flight history, at most one at a time. The playback bar, the camera
// controls and the way back to live stay visible and uncovered in every state.
// The flight history starts collapsed to a one-line chip clear of the map
// centre (F-14); a tap expands it.
// On a desktop screen, both panels show as before and there is no toggle.
// Outside flight mode the card is a bottom sheet (F-15): it peeks above the
// playback bar, expands to the details, and the camera toolbar rides on its
// top edge without ever covering it.
import assert from "node:assert/strict";
import { testPage } from "./harness.mjs";

/** Set E2E_SHOTS to a directory to save screenshots of the sheet states. */
const SHOTS = process.env.E2E_SHOTS;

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
  // Compact screens collapse the card; View flight history is in its details.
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
  ]) {
    await sheet(browser, url, width, height);
    await phone(browser, url, width, height);
  }
  await desktop(browser, url);
}

/** True if the point lies inside the box. */
const inside = (b, x, y) =>
  x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height;

async function sheet(browser, url, width, height) {
  const at = ` at ${width}×${height}`;
  const portrait = height > width;
  const { page, blocked } = await testPage(browser, url, {
    viewport: { width, height },
    hasTouch: true,
    isMobile: true,
    reducedMotion: "reduce",
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const shot = (name) =>
    SHOTS &&
    page.screenshot({ path: `${SHOTS}/sheet-${width}x${height}-${name}.png` });
  try {
    await page.goto(url + "?source=mock-live&mockPoll=2&mockStep=0");
    await page.locator("canvas[data-engine]").waitFor();
    await page.locator("input[placeholder]").fill("dlh4ab");
    await page.keyboard.press("Enter");
    await page.locator("h2", { hasText: "DLH4AB" }).waitFor();
    await page.locator("input[placeholder]").blur();
    const card = page.locator("article.panel");
    const toggle = page.getByTitle("Toggle details");
    const chase = page.locator("#chase");

    /** The card, toolbar, zoom buttons and bar: on screen, apart, tappable. */
    async function layout(state) {
      const where = `${at} (${state})`;
      // The toolbar follows the sheet's height a frame later.
      await page.waitForFunction(() => {
        const a = document.querySelector("article.panel");
        const c = document.querySelector("#orbit-controls");
        if (!a || !c) return false;
        const x = a.getBoundingClientRect();
        const y = c.getBoundingClientRect();
        return y.bottom <= x.top + 0.5 || y.left >= x.right - 0.5;
      });
      const boxes = {};
      for (const [name, selector] of [
        ["card", "article.panel"],
        ["controls", "#orbit-controls"],
        ["tools", "#tools"],
        ["bar", "footer"],
        ["search", ".search"],
      ]) {
        let b = await page.locator(selector).boundingBox();
        assert.ok(b, `${selector} visible${where}`);
        // Landscape: the card is in the left column, which scrolls; its
        // visible part is the card clipped to the column.
        if (name === "card" && !portrait) {
          const column = await page.locator("section").boundingBox();
          const top = Math.max(b.y, column.y);
          const bottom = Math.min(b.y + b.height, column.y + column.height);
          b = { ...b, y: top, height: bottom - top };
        }
        assert.ok(
          b.x >= -0.5 &&
            b.y >= -0.5 &&
            b.x + b.width <= width + 0.5 &&
            b.y + b.height <= height + 0.5,
          `${selector} on screen${where}`,
        );
        boxes[name] = b;
      }
      for (const [a, b] of [
        ["controls", "card"],
        ["controls", "tools"],
        ["controls", "bar"],
        ["card", "bar"],
        ["card", "tools"],
      ])
        assert.ok(
          !overlap(boxes[a], boxes[b]),
          `${a} and ${b} overlap${where}: ${JSON.stringify([boxes[a], boxes[b]])}`,
        );
      for (const button of await page.locator("#orbit-controls button").all())
        if (await button.isVisible()) {
          const b = await button.boundingBox();
          assert.ok(b.width >= 44 && b.height >= 44, `touch target${where}`);
        }
      return boxes;
    }

    // The peek: one row above the playback bar, the map centre clear.
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    let boxes = await layout("peek");
    if (portrait) {
      assert.ok(boxes.card.height <= 80, `the peek is one row${at}`);
      assert.ok(
        Math.abs(boxes.card.y + boxes.card.height - boxes.bar.y) <= 12,
        `the peek docks on the bar${at}`,
      );
      // Route, flight level and speed, once the details have loaded.
      await page.locator(".peek .summary", { hasText: "FRA → MAD" }).waitFor();
      await page
        .locator(".peek span", { hasText: /^FL\d{3} · \d+ kt$/ })
        .waitFor();
    }
    for (const b of [boxes.card, boxes.controls])
      assert.ok(
        !inside(b, width / 2, height / 2),
        `the map centre stays visible${at}`,
      );
    await shot("peek");

    // Expand from the handle; the details scroll inside the sheet, and the
    // toolbar moves up with it.
    await toggle.tap();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    await page.locator("#reg").waitFor();
    const peekControls = boxes.controls;
    boxes = await layout("expanded");
    if (portrait) {
      assert.ok(
        boxes.controls.y < peekControls.y - 100,
        `the toolbar rides on the sheet${at}`,
      );
      assert.ok(boxes.card.height <= height * 0.7, `the sheet height${at}`);
      // Everything fits without scrolling, in under half the screen.
      assert.ok(
        await card.evaluate((el) => el.scrollHeight <= el.clientHeight),
        `the sheet does not scroll${at}`,
      );
      assert.ok(
        boxes.card.height <= 360,
        `a short sheet${at}: ${boxes.card.height}`,
      );
      const track = await page.locator("#track").boundingBox();
      assert.ok(
        inside(boxes.card, track.x + 1, track.y + track.height - 1),
        `View flight history reachable${at}`,
      );
    }
    await shot("expanded");

    if (portrait) {
      // Drag the handle down: the sheet goes back to the peek.
      const grip = await page.locator(".identity h2").boundingBox();
      const x = grip.x + grip.width / 2;
      const y = grip.y + grip.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      for (let i = 1; i <= 6; i++) await page.mouse.move(x, y + i * 25);
      await page.mouse.up();
      await page.locator("article.panel.collapsed").waitFor();
      // A tap on the peek row opens it again; the chevron closes it.
      await page.locator(".identity h2").tap();
      await page.locator("article.panel:not(.collapsed)").waitFor();
      await toggle.tap();
      await page.locator("article.panel.collapsed").waitFor();
      await layout("peek again");
    }

    // Tilt opens above the toolbar and works; a tap elsewhere closes it.
    const tilt = page.locator("#tilt-toggle");
    await tilt.tap();
    assert.equal(await tilt.getAttribute("aria-expanded"), "true");
    const pop = await page.locator("#tilt-pop").boundingBox();
    assert.ok(pop, `the tilt slider shows${at}`);
    assert.ok(!overlap(pop, await card.boundingBox()), `tilt and card${at}`);
    assert.ok(!overlap(pop, boxes.tools), `tilt and zoom buttons${at}`);
    await page.getByLabel("Camera tilt").fill("40");
    assert.equal(await page.locator("#tilt-pop output").innerText(), "40°");
    assert.equal(await tilt.getAttribute("aria-label"), "Tilt 40°");
    await page.locator("header strong").tap();
    assert.equal(await tilt.getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator("#tilt-pop").isVisible(), false);
    await page.getByTitle("Return to overhead view").tap();
    assert.equal(await tilt.getAttribute("aria-label"), "Tilt 0°");

    // Chase from the toolbar, with the sheet open, and back.
    await toggle.tap();
    await page.getByRole("button", { name: "Chase", exact: true }).tap();
    await page.getByRole("button", { name: "Exit chase" }).waitFor();
    assert.equal(await tilt.isVisible(), false, "no tilt while chasing");
    await layout("chase");
    await shot("chase");
    await chase.tap();
    await page.getByRole("button", { name: "Chase", exact: true }).waitFor();
    await layout("after chase");
    // Frame route stays reachable by its name.
    assert.ok(
      await page.getByRole("button", { name: "Frame route" }).isEnabled(),
    );

    // Closing the card drops the toolbar onto the bar.
    await page.getByTitle("Close details").tap();
    await card.waitFor({ state: "hidden" });
    await page.waitForFunction(() => {
      const c = document
        .querySelector("#orbit-controls")
        .getBoundingClientRect();
      const bar = document.querySelector("footer").getBoundingClientRect();
      return bar.top - c.bottom >= 0 && bar.top - c.bottom <= 20;
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, [], "requests that left the preview server");
  } finally {
    await page.close();
  }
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
    // No room on phones: the altitude legend is not rendered.
    assert.equal(await page.locator("#altitude-legend").count(), 0, at);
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
      // Visibility changes before ResizeObserver publishes the sheet height.
      // Measure the controls and card only after they use the same layout.
      await page.waitForFunction(() => {
        const card = document.querySelector("article.panel");
        return (
          card &&
          document.body.style.getPropertyValue("--sheet") ===
            card.offsetHeight + "px"
        );
      });
      const bar = await box("footer");
      const timeline = await box("#timeline");
      const controls = await box("#orbit-controls");
      const tools = await box("#tools");
      const toggle = await box("#panel-toggle");
      const live = await box("#toggle-exit");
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
      // The details card is a bottom sheet outside the column on portrait
      // phones; its whole box shows.
      const fixed =
        shown &&
        (await shown.evaluate((el) => getComputedStyle(el).position)) ===
          "fixed";
      const visible = fixed
        ? panel
        : panel && {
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
      // One way out, on the chip itself: an X, whether or not it is expanded.
      assert.equal(await page.locator("#back-live").count(), 0);
      const x = await page.locator("#exit-flight").boundingBox();
      assert.ok(x.width >= 44 && x.height >= 44, `exit touch target${at}`);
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
    await page.locator("#toggle-exit").tap();
    await flight.waitFor({ state: "detached" });
    await page.locator("body:not([data-flight-panels])").waitFor();
    assert.equal(await page.locator("#panel-toggle").count(), 0);
    assert.ok(await card.isVisible(), "the card returns" + at);
    // A new entry starts on the history again, collapsed.
    await track(page);
    await expectShown("history");
    await expectHistory(false);
    // A tap on the map does not leave the flight; the X on the chip does.
    await page.touchscreen.tap(width / 2, height / 2);
    await expectShown("history");
    await page.locator("#exit-flight").tap();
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
    // The trail's altitude legend shows on large screens, clear of the style picker.
    const legend = page.locator("#altitude-legend");
    assert.ok(await legend.isVisible(), "altitude legend on desktop");
    assert.ok(
      !overlap(
        await legend.boundingBox(),
        await page.locator("#style-picker").boundingBox(),
      ),
      "altitude legend overlaps the style picker",
    );
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/desktop-legend.png` });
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
