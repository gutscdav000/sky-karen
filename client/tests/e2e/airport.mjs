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
  const map = page.locator('#detail-map[data-status="ready"] canvas');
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
  assert.equal(await map.isVisible(), false);
  await page.getByRole("button", { name: "Exit chase" }).click();
  await map.waitFor();
  assert.equal(await page.locator("output").textContent(), "70°");
  await page.getByTitle("Frame route").click();
  await globe.waitFor();
  assert.equal(await map.isVisible(), false);
}
