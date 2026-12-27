// Live mode, served by the dev-only stub source: no 24 h scrub controls exist.
import assert from "node:assert/strict";
import { testPage } from "./harness.mjs";
export async function live(browser, url) {
  const { page, blocked } = await testPage(browser, url, {
    reducedMotion: "reduce",
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.goto(url + "?source=stub-live");
    await page.locator("canvas[data-engine]").waitFor();
    const badge = page.getByRole("status", { name: /^Live data/ });
    assert.equal((await badge.textContent()).trim(), "LIVE · ~35s");
    assert.match(
      await badge.getAttribute("aria-label"),
      /about 35 seconds behind real time/,
    );
    assert.equal(await page.locator("aside").textContent(), "Dev stub · live");
    for (const hidden of [
      "#timeline",
      "#speed",
      "#reset",
      "#play",
      "#airport",
      'input[type="range"][max="86399"]',
    ])
      assert.equal(await page.locator(hidden).count(), 0, hidden);
    assert.equal(await page.getByTitle("Restart simulation").count(), 0);
    assert.equal(await page.locator("h2").textContent(), "STUB1");
    // The live clock follows the wall clock even with reduced motion.
    const first = await page.locator("time").textContent();
    await page.waitForFunction(
      (t) => document.querySelector("time").textContent !== t,
      first,
    );
    const search = page.getByRole("combobox");
    const picker = page.locator("header #airport-picker");
    assert.equal((await picker.innerText()).trim(), "Airports");
    assert.ok(await picker.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await picker.click();
    assert.equal(await search.getAttribute("aria-label"), "Search airports");
    await search.fill("TPA");
    await page
      .getByRole("option", { name: /TPA Tampa International Airport/ })
      .click();
    await page.locator('#detail-map[data-mode="map"]').waitFor();
    assert.ok(await badge.isVisible());
    assert.equal((await picker.innerText()).trim(), "TPA");
    await search.fill("KJFK");
    await search.press("Enter");
    assert.equal(await search.inputValue(), "");
    assert.equal(new URL(page.url()).searchParams.get("airport"), "JFK");
    await page.reload();
    await page.locator("header #airport-picker").filter({ hasText: "JFK" }).waitFor();
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, [], "requests that left the preview server");
  } finally {
    await page.close();
  }
}
