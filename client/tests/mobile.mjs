// UI end-to-end. Only a touch viewport exposes clipped links and overlapping controls.
// The five destinations must remain tappable without scrolling after rotation.
import assert from "node:assert/strict";
export async function mobile(browser, url) {
  const page = await browser.newPage({
    viewport: { width: 320, height: 568 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(10000);
  try {
    await page.goto(url + "#/blue-hour");
    const links = page.getByRole("navigation").getByRole("link");
    await links.first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    for (const [width, height] of [
      [320, 568],
      [844, 390],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      const targets = await links.evaluateAll((els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect();
          return (
            r.left >= 0 &&
            r.right <= innerWidth &&
            r.height >= 44 &&
            r.width >= 44 &&
            el.contains(
              document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
            )
          );
        }),
      );
      assert.deepEqual(
        targets,
        Array(5).fill(true),
        "all five destinations fit at " + width,
      );
      await page.getByRole("link", { name: "Fusion" }).tap();
      await page.getByTitle("Map style").waitFor();
      const search = await page.getByRole("textbox").boundingBox();
      const frame = await page.getByTitle("Frame route").boundingBox();
      assert.ok(
        frame.y - search.y - search.height > height * 0.39,
        "leave room to rotate the globe at " + width,
      );
      if (width === 390) await pinch(page);
      await page.getByRole("link", { name: "Blue Hour" }).tap();
      await page.getByTitle("Map style").waitFor({ state: "hidden" });
    }
  } finally {
    await page.close();
  }
}

// Touch integration. Spreading two fingers should increase the visible distance
// between the airport labels without selecting another flight or zooming the page.
async function pinch(page) {
  const client = await page.context().newCDPSession(page);
  const touch = (type, xs) =>
    client.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: xs.map((x, id) => ({ id, x, y: 400 })),
    });
  const labelWidth = (min) => {
    const layer = document.querySelector("#traffic");
    const c = layer.getContext("2d");
    const { data, width } = c.getImageData(0, 0, layer.width, layer.height);
    let lo = width,
      hi = 0;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 200) continue;
      const x = ((i - 3) / 4) % width;
      lo = Math.min(lo, x);
      hi = Math.max(hi, x);
    }
    return hi - lo > min ? hi - lo : false;
  };
  const before = await (await page.waitForFunction(labelWidth, 90)).jsonValue();
  await touch("touchStart", [135, 255]);
  await touch("touchMove", [115, 275]);
  await touch("touchEnd", []);
  const after = await (
    await page.waitForFunction(labelWidth, before * 1.1)
  ).jsonValue();
  assert.ok(after > before * 1.1, "pinch spreads airport labels");
  assert.equal(await page.evaluate(() => visualViewport.scale), 1);
  assert.equal(await page.getByRole("heading").textContent(), "BA178");
}
