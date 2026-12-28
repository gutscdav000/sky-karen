// F-26: the day/night shading on desktop and phones. It darkens the night side
// and brightens the day side, follows the scrubbed time, and starts off on a
// low-end device. It asks for nothing new from the network.
import assert from "node:assert/strict";
import { testPage } from "./harness.mjs";

/** The mean brightness (0 to 255) of a 60 px square in the globe's middle. */
async function brightness(page) {
  const size = page.viewportSize();
  // The camera looks at the middle of the free area; stay clear of panels.
  const box = await page.evaluate(() => {
    const r = document.querySelector("#orbit-controls").getBoundingClientRect();
    return { top: r.top };
  });
  const png = await page.screenshot({
    clip: {
      x: size.width / 2 - 30,
      y: Math.min(size.height / 2, box.top - 70) - 30,
      width: 60,
      height: 60,
    },
  });
  return page.evaluate(async (data) => {
    const image = new Image();
    image.src = "data:image/png;base64," + data;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    const { data: px } = ctx.getImageData(0, 0, image.width, image.height);
    let sum = 0;
    for (let i = 0; i < px.length; i += 4)
      sum += 0.21 * px[i] + 0.72 * px[i + 1] + 0.07 * px[i + 2];
    return sum / (px.length / 4);
  }, png.toString("base64"));
}
const sun = async (page) =>
  (await page.locator("#map").getAttribute("data-sun"))?.split(",").map(Number);
const toggle = (page) => page.locator("#night-toggle");
async function setNight(page, on) {
  await page.getByTitle("Map style").click();
  if ((await toggle(page).getAttribute("aria-pressed")) !== String(on))
    await toggle(page).click();
  await page.keyboard.press("Escape");
  await page.locator(on ? "#map[data-sun]" : "#map:not([data-sun])").waitFor();
  // Two frames: the state above is set while a frame is drawn.
  await page.evaluate(
    () =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
}

/** The brightness without the shading and with it. */
async function compare(page) {
  await setNight(page, false);
  const off = await brightness(page);
  await setNight(page, true);
  return { off, on: await brightness(page) };
}

export async function night(browser, url) {
  const { page, blocked } = await testPage(browser, url, {
    reducedMotion: "reduce",
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  try {
    // The simulator stands still at 14:32 UTC: the Sun is near 38° W. Look
    // straight at the opposite, night side.
    await page.goto(`${url}?night=1#cam=142,0,3,0`);
    await page.locator("#map[data-sun]").waitFor();
    const [lon, lat] = await sun(page);
    assert.ok(Math.abs(lon + 38) < 5, `Sun at longitude ${lon}`);
    assert.ok(Math.abs(lat) < 23.5, `Sun at latitude ${lat}`);
    // Opening the menu loads its pictures; the toggle itself loads nothing.
    await setNight(page, false);
    await page.waitForLoadState("networkidle");
    const requests = [];
    page.on("request", (r) => requests.push(r.url()));
    for (const [name, width, height] of [
      ["desktop", 1280, 720],
      ["phone", 390, 844],
      ["phone on its side", 844, 390],
    ]) {
      await page.setViewportSize({ width, height });
      const { off, on } = await compare(page);
      assert.ok(on < off * 0.8, `${name}, night: ${off} → ${on}`);
      await reachable(page, name);
    }
    // Half a day later on the timeline, the Sun is over the same place.
    await page.setViewportSize({ width: 1280, height: 720 });
    await page
      .locator('#timeline input[type="range"]')
      .fill(String(2 * 3600 + 32 * 60));
    await page.waitForFunction(
      (old) => document.querySelector("#map").dataset.sun !== old,
      `${lon.toFixed(1)},${lat.toFixed(1)}`,
    );
    const turned = Math.abs((await sun(page))[0] - lon);
    assert.ok(Math.abs(turned - 180) < 1, `half a day turns it ${turned}°`);
    const { off, on } = await compare(page);
    assert.ok(on > off + 15, `day: ${off} → ${on}`);
    assert.deepEqual(requests, [], "the shading asks for nothing");
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, [], "requests that left the preview server");
  } finally {
    await page.close();
  }
  await defaults(browser, url);
}

/** The toggle in the open menu is on screen and nothing covers it. */
async function reachable(page, name) {
  await page.getByTitle("Map style").click();
  assert.ok(
    await toggle(page).evaluate((el) => {
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2,
        y = r.top + r.height / 2;
      return (
        r.left >= 0 &&
        r.top >= 0 &&
        r.right <= innerWidth &&
        r.bottom <= innerHeight &&
        el.contains(document.elementFromPoint(x, y))
      );
    }),
    `${name}: the toggle can be reached`,
  );
  await page.keyboard.press("Escape");
}

/** Off at first on a low-end device; tests/day-night.test.ts has the other cases. */
async function defaults(browser, url) {
  const { page } = await testPage(browser, url, { reducedMotion: "reduce" });
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "hardwareConcurrency", {
        get: () => 2,
      });
    });
    await page.goto(url);
    await page.getByTitle("Map style").click();
    assert.equal(await toggle(page).getAttribute("aria-pressed"), "false");
  } finally {
    await page.close();
  }
}
