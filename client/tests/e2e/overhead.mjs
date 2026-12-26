// "What just flew over me?" (F-17) on mock-live, near the fixture aircraft at
// Frankfurt: the control follows the location permission, and the list filters,
// ranks and selects on desktop and phone screens.
import assert from "node:assert/strict";
import { testPage } from "./harness.mjs";

const HERE = { latitude: 50.05, longitude: 8.6, accuracy: 20 };

export async function overhead(browser, url) {
  const origin = new URL(url).origin;
  for (const [name, options] of [
    ["desktop", {}],
    ["phone", { viewport: { width: 320, height: 568 } }],
    ["landscape phone", { viewport: { width: 844, height: 390 } }],
  ]) {
    const phone = name !== "desktop";
    const { page, blocked } = await testPage(browser, url, {
      reducedMotion: "reduce",
      ...(phone ? { hasTouch: true, isMobile: true } : {}),
      ...options,
    });
    const errors = [];
    const requests = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (r) => requests.push(r.url()));
    const context = page.context();
    try {
      await context.grantPermissions(["geolocation"], { origin });
      await context.setGeolocation(HERE);
      await page.goto(url + "?source=mock-live&mockPoll=2&mockStep=0");
      const toggle = page.locator("#overhead-toggle");
      const panel = page.locator("#overhead");
      await toggle.waitFor();
      await page.locator("#live-loading").waitFor({ state: "detached" });
      assert.equal(await panel.count(), 0, "closed at first");
      // Really on top at their centres: neither covers the other.
      const filters = page.locator("#filter-toggle");
      for (const control of [toggle, filters])
        assert.ok(
          await control.evaluate((el) => {
            const b = el.getBoundingClientRect();
            const at = document.elementFromPoint(
              b.x + b.width / 2,
              b.y + b.height / 2,
            );
            return el.contains(at);
          }),
          `${name}: ${await control.getAttribute("id")} can be tapped`,
        );
      const a = await toggle.boundingBox();
      assert.ok(a.height >= 44, `${name}: a full touch target`);
      const bar = await page.locator("#filters .bar").boundingBox();
      assert.ok(
        a.x >= bar.x + bar.width ||
          a.x + a.width <= bar.x ||
          a.y >= bar.y + bar.height ||
          a.y + a.height <= bar.y,
        `${name}: clear of the filter bar`,
      );
      await toggle.click();
      const row = panel.locator('[data-icao24="3c6444"]');
      await row.waitFor();
      const text = await row.innerText();
      for (const part of [/DLH4AB/, /EDDF → LEMD/, /A320/, /ft/, / mi/, /°/])
        assert.match(text, part);
      // The parked aircraft comes last.
      assert.match(
        await panel.locator("li").last().innerText(),
        /A1B2C3[^]*On ground/,
      );
      const box = await panel.boundingBox();
      const size = page.viewportSize();
      assert.ok(
        box.x >= 0 && box.x + box.width <= size.width && box.height >= 120,
        `${name}: the panel fits (${JSON.stringify(box)})`,
      );
      const toolbar = await page.locator("#orbit-controls").boundingBox();
      assert.ok(
        box.y + box.height <= toolbar.y,
        `${name}: clear of the toolbar`,
      );
      if (process.env.SHOTS)
        await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });

      // About 37 miles south: outside 25, inside 50.
      await context.setGeolocation({ ...HERE, latitude: 49.5 });
      await panel.getByText(/^No aircraft in the live data/).waitFor();
      await panel.getByRole("button", { name: "50 miles" }).click();
      await row.waitFor();
      await panel.getByRole("button", { name: "25 miles" }).click();
      await row.waitFor({ state: "detached" });
      await context.setGeolocation(HERE);
      await row.click();
      assert.equal(await page.locator("h2").textContent(), "DLH4AB");
      if (phone) {
        await panel.waitFor({ state: "detached" });
        await toggle.click();
      }
      // The details the selection loaded add the operator.
      await row.getByText(/Airbus A320-214/).waitFor();
      await page.locator("#overhead .head button").press("Escape");
      await panel.waitFor({ state: "detached" });

      // The list covers an open sheet. The layout, and with it the camera and
      // the requested area, stays.
      if (name === "phone") {
        await page.locator("article.collapsed .identity").click();
        const sheet = page.locator("article.panel:not(.collapsed)");
        await sheet.waitFor();
        const layout = () =>
          page.evaluate(() =>
            ["article.panel", "#orbit-controls"].map((s) => {
              const { top, height } = document
                .querySelector(s)
                .getBoundingClientRect();
              return [top, height];
            }),
          );
        const before = await layout();
        await toggle.click();
        await panel.waitFor();
        assert.deepEqual(await layout(), before, "the list moves nothing");
        assert.equal(await sheet.isVisible(), false);
        assert.ok((await panel.boundingBox()).height >= 200, "room for rows");
        await page.locator("#overhead .head button").click();
        await panel.waitFor({ state: "detached" });
        assert.ok(await sheet.isVisible(), "the sheet is back");
        // Opening the sheet closes the list.
        await sheet.locator(".identity").click();
        await page.locator("article.collapsed").waitFor();
        await toggle.click();
        await panel.waitFor();
        await page.locator("article.collapsed .identity").click();
        await panel.waitFor({ state: "detached" });
      }

      // Revoked: the control and the list go.
      await toggle.click();
      await panel.waitFor();
      await context.clearPermissions();
      await context.grantPermissions([], { origin });
      await toggle.waitFor({ state: "detached" });
      assert.equal(await panel.count(), 0);
      // The location went nowhere.
      assert.deepEqual(
        requests.filter((r) => /50\.05|49\.5|latitude/.test(r)),
        [],
      );
      assert.doesNotMatch(
        await page.evaluate(() => location.href + JSON.stringify(localStorage)),
        /50\.05|49\.5/,
      );
      assert.deepEqual(errors, []);
      assert.deepEqual(blocked, [], "requests that left the preview server");
    } finally {
      await page.close();
    }
  }
}
