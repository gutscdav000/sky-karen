import {mobile} from "./mobile.mjs";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { preview } from "vite";
const server = await preview({ preview: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  browser = await chromium.launch({
    channel: "chrome",
    args: ["--enable-unsafe-swiftshader"],
  });
  await mobile(browser,server.resolvedUrls.local[0]);
  const p = await browser.newPage({ reducedMotion: "reduce" });
  p.setDefaultTimeout(6000);
  const errors = [];
  p.on("pageerror", (error) => errors.push(error.message));
  await p.goto(server.resolvedUrls.local[0]);
  await p.locator("nav a").first().waitFor();
  assert.deepEqual(await p.locator("nav a").allTextContents(), [
    "Blue Hour",
    "Altitude",
    "Orbit",
    "Chase",
    "Fusion",
  ]);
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
  for (const width of [1440, 390]) {
    await p.setViewportSize({ width, height: 840 });
    for (const i of [0, 1, 2, 3, 4, 2, 0]) {
      const link = p.locator("nav a").nth(i);
      await link.click();
      await p.waitForFunction(
        (i) =>
          document.querySelectorAll("nav a")[i].hasAttribute("aria-current"),
        i,
      );
      const canvas = p.locator(i >= 2 ? "canvas[data-engine]" : "#traffic");
      await canvas.waitFor({ state: "visible" });
      assert.equal(
        await p.locator("canvas:visible").count(),
        i === 2 || i === 3 ? 1 : 2,
      );
      assert.equal(await p.locator("h2").textContent(), "BA178");
      assert.equal(await p.locator("#style-toggle").isVisible(), i === 4);
      if (i === 4) {
        const tilt = p.getByRole("slider", { name: "Camera tilt" });
        await tilt.press("End");
        await p.waitForFunction(
          () => document.querySelector("output").value === "70°",
        );
        const time = await p.locator("time").textContent();
        for (const style of ["Altitude", "Orbit", "Blue Hour"]) {
          await p.getByTitle("Map style").click();
          await p
            .locator("#style-choices")
            .getByText(style, { exact: true })
            .click();
          assert.equal(await p.locator("#style-toggle").textContent(), style);
          assert.equal(await tilt.inputValue(), "70");
          assert.equal(await p.locator("h2").textContent(), "BA178");
          assert.equal(await p.locator("time").textContent(), time);
        }
      }
      if (i === 2 || i === 4) {
        const tilt = p.getByRole("slider", { name: "Camera tilt" });
        await tilt.press("End");
        await p.waitForFunction(
          () => document.querySelector("output").value === "70°",
        );
        await p.locator("#north").click();
        await p.waitForFunction(
          () => document.querySelector("output").value === "0°",
        );
        await tilt.press("End");
        await p.getByTitle("Frame route").click();
        await p.waitForFunction(
          () => document.querySelector("output").value === "0°",
        );
        await p.mouse.move(width * 0.55, 350);
        await p.mouse.wheel(0, -90);
        await p.locator("input[placeholder]").fill("QF12");
        await p.locator("#results button").first().click();
        assert.equal(await p.locator("h2").textContent(), "QF12");
        await p.locator("input[placeholder]").fill("BA178");
        await p.locator("#results button").first().click();
      }
      await p.keyboard.press("ArrowRight");
      await p.mouse.move(width * 0.6, 350);
      await p.mouse.down();
      await p.mouse.move(width * 0.65, 384);
      await p.mouse.up();
      await p.locator('[title="Zoom in"]').click();
      await p.locator('[title="Reset camera"]').click();
    }
  }
  assert.deepEqual(errors, []);
  console.log(
    "5 views passed desktop and mobile navigation, camera and playback checks",
  );
} finally {
  await browser?.close();
  await server.close();
}
