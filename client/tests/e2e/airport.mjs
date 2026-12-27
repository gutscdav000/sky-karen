import assert from "node:assert/strict";
import { STUB_STYLE, STYLE_URL } from "./harness.mjs";

// Use a small source to exercise the packaged MapLibre worker without a live tile service.
export async function airport(page) {
  const styleUrl = STYLE_URL;
  let release;
  const delayed = new Promise((resolve) => {
    release = resolve;
  });
  await page.route(styleUrl, async (route) => {
    await delayed;
    await route.fulfill({ json: STUB_STYLE });
  });
  // Earlier camera tests may have already warmed the map. Start cold, without
  // the view they left in the URL hash (a reload restores it).
  await page.evaluate(() =>
    history.replaceState(null, "", location.pathname + location.search),
  );
  await page.reload();
  await page.locator("canvas[data-engine]").waitFor();
  const globe = page.locator("canvas[data-engine]:not([data-local-jets])");
  const map = page.locator(
    '#detail-map[data-mode="map"][data-status="ready"] canvas',
  );
  const chaseMap = page.locator('#detail-map[data-mode="chase"] canvas');
  // Hold the style request to reproduce zooming faster than the map can load.
  const request = page.waitForRequest(styleUrl);
  await page.getByRole("combobox").fill("DL420");
  await page.getByRole("combobox").press("Enter");
  await request;
  assert.ok(
    await globe.isVisible(),
    "The short route is framed in 3D while tiles preload",
  );
  await page.getByTitle("Zoom in", { exact: true }).click();
  await page.getByText("Loading map…").waitFor();
  assert.ok(
    await globe.isVisible(),
    "The globe stays visible during a slow download",
  );
  release();
  await map.waitFor();
  await page.getByTitle("Zoom out", { exact: true }).click();
  await globe.waitFor();
  await page
    .getByRole("slider", { name: "Simulation time in UTC" })
    .press("Home");
  await page.locator("#airport").click();
  assert.match(await page.locator("time").textContent(), /14:32:00/);
  assert.equal(await page.locator("#play").getAttribute("title"), "Play");
  await map.waitFor();
  assert.equal(await globe.isVisible(), false);
  await page.locator("canvas[data-local-jets]").waitFor();
  await page.locator('#detail-map[data-terrain="on"]').waitFor();
  if (page.viewportSize().width >= 1000) {
    // Isolate the WebGL aircraft from the route and text on the black stub map.
    const hideLabels = await page.addStyleTag({
      content: "#traffic {visibility:hidden}",
    });
    try {
      assert.ok(
        (await brightPixels(page)) > 60,
        "Local jets are visible without canvas glyphs",
      );
    } finally {
      await hideLabels.evaluate((el) => el.remove());
    }
  }
  assert.equal(await page.locator("h2").textContent(), "DL420");
  await page.getByTitle("Zoom in", { exact: true }).click();
  await page.getByTitle("Map style").click();
  await page
    .locator("#style-choices")
    .getByText("Blue Hour", { exact: true })
    .click();
  // Phones keep the tilt slider behind the toolbar's tilt button.
  const tiltButton = page.locator("#tilt-toggle");
  if (await tiltButton.isVisible()) await tiltButton.click();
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
  assert.equal(
    await page.locator("#orbit-controls output").textContent(),
    "70°",
  );
  await page.getByTitle("Frame route").click();
  await globe.waitFor();
  assert.equal(await map.isVisible(), false);

  // BA178 starts at cruise altitude, beyond the former 5,000 ft cutoff.
  await page.getByRole("combobox").fill("BA178");
  await page.getByRole("combobox").press("Enter");
  await page.getByRole("button", { name: "Chase", exact: true }).click();
  await chaseMap.waitFor();
  await page.locator("#play").click();
  await page.waitForFunction(
    () => !document.querySelector("time").textContent.startsWith("14:32:00"),
  );
  await chaseMap.waitFor();
  await globe.waitFor();
  await page.locator("#play").click();
  await page.getByRole("button", { name: "Exit chase" }).click();
  await chaseMap.waitFor({ state: "hidden" });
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
