// F-24: the statistics dashboard on desktop and on phones, its requests, and
// the way from a number to the map.
import assert from "node:assert/strict";
import { testPage } from "./harness.mjs";

const LIVE = "?source=mock-live&mockPoll=2&mockStep=0";
const drawn = (page, n) => page.locator(`#map[data-aircraft="${n}"]`).waitFor();

export async function stats(browser, url) {
  await desktop(browser, url);
  await phone(browser, url);
  await simulation(browser, url);
}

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

const dialogOf = (page) => page.getByRole("dialog");
const show = (page) => page.getByRole("button", { name: "Statistics" }).click();
const row = (page, name) => dialogOf(page).getByRole("button", { name });

async function desktop(browser, url) {
  const { page, done } = await open(browser, url);
  await page.goto(url + LIVE);
  await drawn(page, 3);
  const toggle = page.getByRole("button", { name: "Statistics" });
  await toggle.focus();
  await page.keyboard.press("Enter");
  const dialog = dialogOf(page);
  await dialog.getByText("not all air traffic").waitFor();
  await dialog
    .getByText(/Global · Snapshot \d\d:\d\d:\d\d UTC\s+· \d+ s old/)
    .waitFor();
  const text = await dialog.innerText();
  for (const part of [
    /Observed\s+6/,
    /Ground state unknown\s+0/,
    /1 with an old position, 1 without a position/,
    /Operator known for 4 of 5 airborne aircraft \(80%\); 1 unknown/,
    /RCH204\s+C17\s+7700/,
    /AAL100\s+A321\s+37,000 ft/,
  ])
    assert.match(text, part);

  // The keys of the map do nothing behind the dialog; Escape closes it.
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(
    await page.evaluate(() => document.activeElement.id),
    "stats-toggle",
  );

  // A group: the map with only its filter.
  await show(page);
  await row(page, /^Military \/ government/).click();
  await dialog.waitFor({ state: "hidden" });
  await drawn(page, 0);
  await page.waitForFunction(() => /cat=military/.test(location.hash));

  // An aircraft that the filter hides is shown and selected.
  await show(page);
  await dialog.locator("#stats-highest + ol").getByText("DLH4AB").click();
  await dialog.waitFor({ state: "hidden" });
  await drawn(page, 3);
  assert.equal(await page.locator("article h2").textContent(), "DLH4AB");

  // The region: what the map has, with the squawks of the live feed (F-22).
  await show(page);
  await dialog.getByRole("button", { name: "Map region" }).click();
  await dialog.getByText(/Map region ·\s+[^·]+·\s+Update/).waitFor();
  const region = await dialog.innerText();
  assert.match(region, /None reported: no aircraft with a known squawk/);
  assert.match(region, /Squawk known for \d of \d aircraft/);
  await dialog.getByRole("button", { name: "Close statistics" }).click();
  await dialog.waitFor({ state: "hidden" });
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
  const dialog = dialogOf(page);
  for (const [width, height] of [
    [390, 844],
    [320, 568],
    [844, 390],
  ]) {
    const at = ` at ${width}×${height}`;
    await page.setViewportSize({ width, height });
    // A tap lands only if nothing covers the button.
    await page.getByRole("button", { name: "Statistics" }).tap();
    await dialog.getByText("Observed", { exact: true }).waitFor();
    const box = await dialog.boundingBox();
    assert.deepEqual(box, { x: 0, y: 0, width, height }, at);
    const overflow = await dialog.evaluate((d) =>
      [d, ...d.querySelectorAll(".scroll, .head, section")]
        .filter((e) => e.scrollWidth > e.clientWidth + 1)
        .map((e) => e.className || e.id),
    );
    assert.deepEqual(overflow, [], `nothing is cut off${at}`);
    const passenger = row(page, /^Passenger/);
    await passenger.scrollIntoViewIfNeeded();
    assert.ok((await passenger.boundingBox()).height >= 44, at);
    await passenger.tap();
    await dialog.waitFor({ state: "hidden" });
    await drawn(page, 2);
    await page.getByRole("button", { name: "Reset filters" }).tap();
    await drawn(page, 3);
  }
  await done();
}

/** Fictional flights are labelled as such, and have no global numbers. */
async function simulation(browser, url) {
  const { page, done } = await open(browser, url);
  await page.goto(url + "?source=sim");
  await page.locator("canvas[data-engine]").waitFor();
  await show(page);
  const dialog = dialogOf(page);
  await dialog.getByText("not real traffic").waitFor();
  await dialog.getByText("Observed", { exact: true }).waitFor();
  assert.ok(await dialog.getByRole("button", { name: "Global" }).isDisabled());
  await done();
}
