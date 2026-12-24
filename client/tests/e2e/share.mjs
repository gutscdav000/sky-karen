import assert from "node:assert/strict";
import { testPage } from "./harness.mjs";

const viewIn = (href) => {
  const q = new URLSearchParams(new URL(href).hash.slice(1));
  return { sel: q.get("sel"), cam: q.get("cam") };
};

// F-19: a copied link opens the same aircraft and camera in a new browser,
// and moving the camera adds no history entries.
export async function share(browser, url) {
  const { page: p } = await testPage(browser, url, { reducedMotion: "reduce" });
  await p.goto(url);
  await p.locator("canvas[data-engine]").waitFor();
  const entries = await p.evaluate(() => history.length);
  await p.locator("input[placeholder]").fill("BA178");
  await p.locator("#results button").first().click();
  for (let i = 0; i < 6; i++) await p.keyboard.press("ArrowLeft");
  await p.keyboard.press("+");
  await p.waitForFunction(() => location.hash.includes("sel="));
  // Let the debounced write settle, then read the link the page shows.
  await p.waitForTimeout(1200);
  const href = p.url();
  const view = viewIn(href);
  assert.ok(view.sel && view.cam, `link has the view: ${href}`);
  assert.equal(await p.evaluate(() => history.length), entries);
  await p.context().close();

  const { page: q } = await testPage(browser, url, {
    reducedMotion: "reduce",
  });
  await q.goto(href);
  await q.locator("canvas[data-engine]").waitFor();
  await q.waitForFunction(
    () => document.querySelector("h2")?.textContent === "BA178",
  );
  await q.waitForTimeout(1200);
  assert.deepEqual(viewIn(q.url()), view, "same aircraft and camera");
  await q.context().close();
}
