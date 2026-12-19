import assert from "node:assert/strict";

// The route used to grow with the globe, obscuring the coastline near JFK.
export async function region(page) {
  await page.setViewportSize({ width: 1334, height: 1286 });
  await page.goto(
    new URL("/?region=JFK&style=altitude#/fusion", page.url()).href,
  );
  const globe = page.locator(
    'canvas[data-surface="regional"]:not([data-local-jets])',
  );
  await globe.waitFor();
  await page
    .locator('#detail-map[data-status="ready"]')
    .waitFor({ state: "attached" });
  assert.equal(await page.getByTitle("Map style").textContent(), "Altitude");
  const screenshot = await page.screenshot({
    clip: { x: 840, y: 390, width: 250, height: 230 },
  });
  const widths = await page.evaluate(async (data) => {
    const image = new Image();
    image.src = "data:image/png;base64," + data;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
    const widths = [];
    for (let x = 0; x < image.width; x++) {
      let count = 0;
      for (let y = 0; y < image.height; y++) {
        const i = 4 * (y * image.width + x);
        if (pixels[i] > 220 && pixels[i + 1] > 140 && pixels[i + 2] < 120)
          count++;
      }
      if (count) widths.push(count);
    }
    return widths.sort((a, b) => a - b);
  }, screenshot.toString("base64"));
  assert.ok(widths.length > 100, "Altitude route is visible near JFK");
  assert.ok(
    widths[Math.floor(widths.length / 2)] <= 6,
    "The diagonal route stays narrow",
  );
  // The fully blended regional fill should hide the blue terrain on inland
  // US land. A competing sphere used to leak hundreds of pixels as we panned.
  for (let step = 0; step < 2; step++) await page.keyboard.press("ArrowLeft");
  const land = await page.screenshot({
    clip: { x: 400, y: 680, width: 174, height: 104 },
  });
  const bluePixels = await page.evaluate(async (data) => {
    const image = new Image();
    image.src = "data:image/png;base64," + data;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
    let blue = 0;
    for (let i = 0; i < pixels.length; i += 4)
      if (pixels[i + 2] - pixels[i] > 15) blue++;
    return blue;
  }, land.toString("base64"));
  assert.ok(
    bluePixels < 100,
    `Unexpected blue terrain pixels on regional land: ${bluePixels}`,
  );
  await page.mouse.move(792, 609);
  await page.mouse.wheel(0, -120);
  await page.locator('#detail-map[data-mode="map"]').waitFor();
  await page.mouse.wheel(0, 120);
  await globe.waitFor();
}
