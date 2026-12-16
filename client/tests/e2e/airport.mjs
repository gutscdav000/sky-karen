import assert from "node:assert/strict";

// Use a small source to exercise the packaged MapLibre worker without a live tile service.
export async function airport(page) {
  await page.route("https://tiles.openfreemap.org/styles/dark", (route) =>
    route.fulfill({
      json: {
        version: 8,
        sources: {
          airport: {
            type: "geojson",
            data: { type: "Point", coordinates: [-82.5332475, 27.9754694] },
          },
        },
        layers: [
          { id: "background", type: "background" },
          { id: "point", type: "circle", source: "airport" },
        ],
      },
    }),
  );
  const globe = page.locator("canvas[data-engine]");
  const map = page.locator(
    '#detail-map[data-mode="map"][data-status="ready"] canvas',
  );
  const chaseMap = page.locator('#detail-map[data-mode="chase"] canvas');
  await page
    .getByRole("slider", { name: "Simulation time in UTC" })
    .press("Home");
  await page.locator("#airport").click();
  assert.match(await page.locator("time").textContent(), /14:32:00/);
  assert.equal(await page.locator("#play").getAttribute("title"), "Play");
  await map.waitFor();
  assert.equal(await globe.isVisible(), false);
  assert.equal(await page.locator("h2").textContent(), "DL420");
  await page.getByTitle("Zoom in", { exact: true }).click();
  await page.getByTitle("Map style").click();
  await page
    .locator("#style-choices")
    .getByText("Blue Hour", { exact: true })
    .click();
  await page.getByRole("slider", { name: "Camera tilt" }).press("End");
  await page.getByRole("button", { name: "Chase", exact: true }).click();
  await globe.waitFor();
  await chaseMap.waitFor();
  assert.equal(await map.isVisible(), false);
  assert.equal(await page.locator("h2").textContent(), "DL420");
  assert.match(await page.locator("time").textContent(), /14:32:00/);
  const aircraft = await brightPixels(page);
  assert.ok(aircraft > 100, "Chase renders the aircraft above the airport map");
  await page.getByTitle("Zoom in", { exact: true }).click();
  assert.ok(
    (await brightPixels(page)) > aircraft * 1.2,
    "Zoom enlarges the aircraft",
  );
  await page.keyboard.press("ArrowUp");
  await chaseMap.waitFor();
  await page.getByRole("button", { name: "Exit chase" }).click();
  await map.waitFor();
  assert.equal(await page.locator("output").textContent(), "70°");
  await page.getByTitle("Frame route").click();
  await globe.waitFor();
  assert.equal(await map.isVisible(), false);
}

// Read the composited Chrome frame, where the aircraft is the brightest
// object near the horizontal center. Exclude the surrounding control panels.
async function brightPixels(page) {
  const { width, height } = page.viewportSize();
  const screenshot = await page.screenshot({
    clip: {
      x: width * 0.3,
      y: height * 0.31,
      width: width * 0.4,
      height: height * 0.33,
    },
  });
  return page.evaluate(async (base64) => {
    const image = new Image();
    image.src = "data:image/png;base64," + base64;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, image.height);
    let bright = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 210 && data[i + 1] > 210 && data[i + 2] > 210) bright++;
    }
    return bright;
  }, screenshot.toString("base64"));
}
