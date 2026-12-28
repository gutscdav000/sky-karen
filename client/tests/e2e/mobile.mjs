// UI end-to-end. Only a touch viewport exposes clipped links and overlapping controls.
// Frame route and Chase stay adjacent and tappable after rotation.
import assert from "node:assert/strict";
import { airport } from "./airport.mjs";
import { testPage } from "./harness.mjs";
export async function mobile(browser, url) {
  const { page, blocked } = await testPage(browser, url, {
    viewport: { width: 320, height: 568 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: "reduce",
  });
  try {
    await page.goto(url + "#/fusion");
    const chase = page.getByRole("button", { name: "Chase", exact: true });
    await page.locator("canvas[data-engine]").waitFor();
    await page.evaluate(() => document.fonts.ready);
    for (const [width, height] of [
      [320, 568],
      [844, 390],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      const frame = await page.getByTitle("Frame route").boundingBox();
      const button = await chase.boundingBox();
      const controls = await page.locator("#orbit-controls").boundingBox();
      assert.ok(
        button &&
          controls &&
          button.x >= frame.x + frame.width - 1 &&
          button.x + button.width < controls.x + controls.width &&
          button.y - controls.y >= 3 &&
          controls.y + controls.height - (button.y + button.height) >= 3 &&
          Math.abs(button.y - frame.y) < 5 &&
          button.height >= 44,
        "Chase must fit next to Frame route at " + width,
      );
      const combobox = page.getByRole("combobox");
      assert.equal(
        await combobox.getAttribute("placeholder"),
        "Flights or airports",
      );
      assert.ok(
        await combobox.evaluate(placeholderFits),
        "the search placeholder must fit at " + width,
      );
      const search = await combobox.boundingBox();

      assert.ok(
        frame.y - search.y - search.height > height * 0.39,
        "leave room to rotate the globe at " + width,
      );
      if (width === 390) await pinch(page);
      await chase.tap();
      await page.getByRole("button", { name: "Exit chase" }).tap();
      assert.equal(await page.getByRole("heading").textContent(), "BA178");
    }
    await airport(page);
    assert.deepEqual(blocked, [], "requests that left the preview server");
  } finally {
    await page.close();
  }
}

// Whether an input's placeholder fits its content box without clipping.
function placeholderFits(input) {
  const style = getComputedStyle(input, "::placeholder");
  const c = document.createElement("canvas").getContext("2d");
  c.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const box =
    input.clientWidth -
    parseFloat(style.paddingLeft) -
    parseFloat(style.paddingRight);
  return c.measureText(input.placeholder).width <= box;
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
