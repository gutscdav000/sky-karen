// F-19: a copied link opens the same aircraft and camera in a new browser,
// and moving the camera does not add history entries.
import assert from "node:assert/strict";
import { testPage } from "./harness.mjs";

const params = (p) => new URL(p.url()).searchParams;
/** The camera of a page's URL, as numbers. */
const cam = (p) => params(p).get("cam")?.split(",").map(Number);

export async function share(browser, url) {
  const { page: p, blocked } = await testPage(browser, url, {
    reducedMotion: "reduce",
  });
  await p.goto(url);
  await p.locator("canvas[data-engine]").waitFor();
  await p.locator("input[placeholder]").fill("BA178");
  await p.locator("#results button").first().click();
  assert.equal(await p.locator("h2").textContent(), "BA178");
  for (let i = 0; i < 6; i++) await p.getByTitle("Zoom in").click();
  await p.keyboard.press("ArrowRight");
  const entries = await p.evaluate(() => history.length);
  // The link follows the view within a second.
  await p.waitForFunction(() => {
    const q = new URLSearchParams(location.search);
    return q.get("sel") && q.get("cam") && q.get("cam") !== "chase";
  });
  await p.waitForTimeout(1500);
  const link = p.url();
  const sel = params(p).get("sel");
  const before = cam(p);
  // Camera moves replace the history entry: back is not flooded.
  for (let i = 0; i < 4; i++) {
    await p.keyboard.press("ArrowLeft");
    await p.waitForTimeout(400);
  }
  assert.equal(await p.evaluate(() => history.length), entries);
  await p.close();
  assert.deepEqual(blocked, []);

  // A new browser context: no storage or history from the first page.
  const { page: q, blocked: blocked2 } = await testPage(browser, url, {
    reducedMotion: "reduce",
  });
  await q.goto(link);
  await q.locator("canvas[data-engine]").waitFor();
  await q.waitForFunction(
    () => document.querySelector("h2")?.textContent === "BA178",
  );
  // Give the restored view time to be written back to the URL.
  await q.waitForTimeout(1500);
  assert.equal(params(q).get("sel"), sel);
  const after = cam(q);
  assert.equal(after.length, 4);
  after.forEach((v, i) =>
    assert.ok(
      Math.abs(v - before[i]) <= Math.max(1e-3, Math.abs(before[i]) * 1e-3),
      `camera ${i}: ${v} != ${before[i]}`,
    ),
  );
  await q.close();
  assert.deepEqual(blocked2, []);
}
