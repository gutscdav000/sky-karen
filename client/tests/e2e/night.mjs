// F-26: the day/night shading on desktop and phones. It darkens the night side
// and not the day side, follows the scrubbed time, and starts off on a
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

export async function night(browser, url) {
  for (const [name, options] of [
    ["desktop", {}],
    [
      "phone",
      { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
    ],
    [
      "phone on its side",
      { viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true },
    ],
  ]) {
    const { page, blocked } = await testPage(browser, url, {
      reducedMotion: "reduce",
      ...options,
    });
    const requests = [];
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    try {
      // The simulator stands still at 14:32 UTC: the Sun is near 38° W. Look
      // at the empty Pacific or Atlantic sides, 6 globe radii away.
      for (const [side, lon] of [
        ["night", 142],
        ["day", -38],
      ]) {
        await page.goto("about:blank");
        await page.goto(`${url}?night=1#cam=${lon},0,3,0`);
        await page.locator("#map[data-sun]").waitFor();
        const [sunLon, sunLat] = await sun(page);
        assert.ok(Math.abs(sunLon + 38) < 5, `${name}: Sun at ${sunLon}`);
        assert.ok(Math.abs(sunLat) < 23.5, `${name}: Sun at ${sunLat}`);
        await page.waitForLoadState("networkidle");
        page.on("request", (r) => requests.push(r.url()));
        await setNight(page, false);
        const off = await brightness(page);
        await setNight(page, true);
        const on = await brightness(page);
        page.removeAllListeners("request");
        if (side === "night")
          assert.ok(on < off * 0.8, `${name} night: ${off} → ${on}`);
        else assert.ok(on > off * 0.95, `${name} day: ${off} → ${on}`);
      }
      assert.deepEqual(requests, [], "the toggle asks for nothing");
      if (name === "desktop") await scrubbing(page);
      // The toggle is on screen and nothing covers it.
      await page.getByTitle("Map style").click();
      assert.ok(
        await toggle(page).evaluate((el) => {
          const r = el.getBoundingClientRect();
          return (
            r.left >= 0 &&
            r.top >= 0 &&
            r.right <= innerWidth &&
            r.bottom <= innerHeight &&
            el.contains(
              document.elementFromPoint(
                r.left + r.width / 2,
                r.top + r.height / 2,
              ),
            )
          );
        }),
        `${name}: the toggle can be reached`,
      );
      assert.deepEqual(errors, []);
      assert.deepEqual(blocked, [], "requests that left the preview server");
    } finally {
      await page.close();
    }
  }
  await defaults(browser, url);
}

/** Half a day on the timeline moves the Sun half way round. */
async function scrubbing(page) {
  const before = await sun(page);
  await page
    .locator('#timeline input[type="range"]')
    .fill(String(2 * 3600 + 32 * 60));
  await page.waitForFunction(
    (old) => document.querySelector("#map").dataset.sun !== old,
    before.join(","),
  );
  const after = await sun(page);
  const turned = Math.abs(after[0] - before[0]);
  assert.ok(Math.abs(turned - 180) < 1, `half a day turns it ${turned}°`);
}

/** Off at first on a low-end device, on elsewhere. */
async function defaults(browser, url) {
  for (const [cores, on] of [
    [2, false],
    [8, true],
  ]) {
    const { page } = await testPage(browser, url, { reducedMotion: "reduce" });
    try {
      await page.addInitScript((n) => {
        Object.defineProperty(navigator, "hardwareConcurrency", {
          get: () => n,
        });
        Object.defineProperty(navigator, "deviceMemory", { get: () => 8 });
      }, cores);
      await page.goto(url);
      await page.locator("canvas[data-engine]").waitFor();
      await page.getByTitle("Map style").click();
      assert.equal(
        await toggle(page).getAttribute("aria-pressed"),
        String(on),
        `${cores} cores`,
      );
      assert.equal(await page.locator("#map[data-sun]").count(), on ? 1 : 0);
    } finally {
      await page.close();
    }
  }
}
