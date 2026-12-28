import { region } from "./region.mjs";
import { airport } from "./airport.mjs";
import { mobile } from "./mobile.mjs";
import { pick, pickNothing } from "./pick.mjs";
import { live } from "./live.mjs";
import { mockLive, mockLiveChase } from "./mock-live.mjs";
import { flightPanels } from "./flight-panels.mjs";
import { overhead } from "./overhead.mjs";
import { airportBoard } from "./airport-board.mjs";
import { share } from "./share.mjs";
import { filters } from "./filters.mjs";
import { emergency } from "./emergency.mjs";
import { follow } from "./follow.mjs";
import { night } from "./night.mjs";
import { launchBrowser, testPage } from "./harness.mjs";
import assert from "node:assert/strict";
import { preview } from "vite";
import { mockLiveRouteFallback } from "./mock-live.mjs";
const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  browser = await launchBrowser();
  await mobile(browser, server.resolvedUrls.local[0]);
  await live(browser, server.resolvedUrls.local[0]);
  await mockLiveRouteFallback(browser, server.resolvedUrls.local[0]);
  await mockLive(browser, server.resolvedUrls.local[0]);
  await mockLiveChase(browser, server.resolvedUrls.local[0]);
  await flightPanels(browser, server.resolvedUrls.local[0]);
  await overhead(browser, server.resolvedUrls.local[0]);
  await airportBoard(browser, server.resolvedUrls.local[0]);
  await share(browser, server.resolvedUrls.local[0]);
  await filters(browser, server.resolvedUrls.local[0]);
  await emergency(browser, server.resolvedUrls.local[0]);
  await follow(browser, server.resolvedUrls.local[0]);
  await night(browser, server.resolvedUrls.local[0]);
  const { page: p, blocked } = await testPage(
    browser,
    server.resolvedUrls.local[0],
    { reducedMotion: "reduce" },
  );
  const errors = [];
  p.on("pageerror", (error) => errors.push(error.message));
  await p.goto(server.resolvedUrls.local[0]);
  await p.locator("canvas[data-engine]").waitFor();
  assert.equal(await p.getByRole("navigation").count(), 0);
  await pick(p);
  await pickNothing(p);
  await p.locator("input[placeholder]").fill("BA178");
  await p.locator("#results button").first().click();
  assert.equal(await p.locator("h2").textContent(), "BA178");
  await p.locator("#speed").click();
  await p.locator("#play").click();
  await p.waitForFunction(
    () => !document.querySelector("time").textContent.startsWith("14:32:00"),
  );
  await p.locator("#play").click();
  await p.locator("#reset").click();
  assert.match(await p.locator("time").textContent(), /14:32:00/);
  const tilt = p.getByRole("slider", { name: "Camera tilt" });
  const chase = p.getByRole("button", { name: "Chase", exact: true });
  const exit = p.getByRole("button", { name: "Exit chase" });
  async function chooseStyle(style) {
    await p.getByTitle("Map style").click();
    await p.locator("#style-choices").getByText(style, { exact: true }).click();
  }
  for (const style of ["Blue Hour", "Altitude", "Orbit"]) {
    await chooseStyle(style);
    await tilt.press("End");
    await p.waitForFunction(
      () => document.querySelector("#orbit-controls output").value === "70°",
    );
    const time = await p.locator("time").textContent();
    await chase.click();
    assert.equal(await p.getByTitle("Map style").textContent(), style);
    assert.equal(await tilt.isVisible(), false);
    await p.keyboard.press("ArrowRight");
    await p.getByTitle("Zoom in").click();
    await exit.click();
    assert.equal(await tilt.inputValue(), "70");
    assert.equal(await p.getByRole("heading").textContent(), "BA178");
    assert.equal(await p.locator("time").textContent(), time);
  }
  await chase.click();
  await chooseStyle("Altitude");
  await p.getByRole("combobox").fill("QF12");
  await p.getByRole("combobox").press("Enter");
  assert.equal(await p.getByRole("heading").textContent(), "QF12");
  assert.ok(await exit.isVisible());
  await p.getByTitle("Frame route").click();
  await p.waitForFunction(
    () => document.querySelector("#orbit-controls output").value === "0°",
  );
  assert.ok(await chase.isVisible());
  assert.equal(await p.getByTitle("Map style").textContent(), "Altitude");
  await airport(p);
  await region(p);
  // A failed terrain service must not disable the map or aircraft.
  await p.route("https://s3.amazonaws.com/elevation-tiles-prod/**", (route) =>
    route.abort("failed"),
  );
  await p.goto(server.resolvedUrls.local[0]);
  await p.locator("#airport").click();
  await p
    .locator('#detail-map[data-terrain="unavailable"][data-status="ready"]')
    .waitFor();
  await p.locator("canvas[data-local-jets]").waitFor();
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, [], "requests that left the preview server");
  console.log(
    "Fusion, Chase, styles, mobile layout, pinch, picking, selection, playback, live mode, mock-live, mock-live chase, the phone flight panels, the overhead list, the airport board, filters, the day/night shading, emergency squawks and followed aircraft passed",
  );
} finally {
  await browser?.close();
  await server.close();
}
