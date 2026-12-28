// Emergency squawks (F-22) on ?source=live, with the server's answers replaced
// by the contract fixture with all three codes: the alerts, the list, the
// highlight at every zoom, the card, dismissal, the sound and the requests, on
// desktop and phone screens.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { testPage } from "./harness.mjs";

const FIXTURE = JSON.parse(
  readFileSync(
    new URL(
      "../../../contracts/fixtures/v1/live-emergency.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const POLL_S = 2;

/** Answers /api/v1 from the fixture; `codes` replaces squawks by address. */
async function serve(page) {
  const api = { codes: {}, live: 0, other: [] };
  await page.route("**/api/v1/**", (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.endsWith("/live")) {
      api.other.push(url.pathname);
      return route.fulfill({
        status: 404,
        json: { error: { code: "not_found", message: "none" } },
      });
    }
    api.live++;
    const body = structuredClone(FIXTURE);
    const now = Date.now() / 1000;
    body.epoch += api.live;
    body.server_time = now;
    body.next_poll_s = POLL_S;
    body.upd.t = body.upd.t.map((_, i) =>
      Math.floor(now - (body.upd.stale[i] ? 100 : 8)),
    );
    body.upd.sq = body.upd.sq.map((sq, i) =>
      body.upd.id[i] in api.codes ? api.codes[body.upd.id[i]] : sq,
    );
    return route.fulfill({ json: body });
  });
  return api;
}

/** Waits until the overlay shows (or does not show) the highlight colour. */
const marked = (page, wanted = true) =>
  page.waitForFunction(
    (wanted) => {
      const c = document.querySelector("#traffic");
      const { data } = c.getContext("2d").getImageData(0, 0, c.width, c.height);
      let n = 0;
      for (let i = 0; i < data.length; i += 4)
        if (data[i] > 240 && data[i + 1] < 110 && data[i + 2] < 110) n++;
      return n > 20 === wanted;
    },
    wanted,
    { polling: 250 },
  );

const inside = (box, size) =>
  box.x >= 0 &&
  box.y >= 0 &&
  box.x + box.width <= size.width &&
  box.y + box.height <= size.height;

export async function emergency(browser, url) {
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
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(() => {
      window.tones = 0;
      const start = OscillatorNode.prototype.start;
      OscillatorNode.prototype.start = function (...args) {
        window.tones++;
        return start.apply(this, args);
      };
    });
    const shot = (what) =>
      process.env.SHOTS &&
      page.screenshot({
        path: `${process.env.SHOTS}/emergency-${name}-${what}.png`,
      });
    try {
      const api = await serve(page);
      await page.goto(url + "?source=live");
      const alerts = page.locator("#emergency-alerts [data-icao24]");
      const more = page.locator("#emergency-alerts .more");
      const toggle = page.locator("#emergency-toggle");
      const panel = page.locator("#emergencies");
      await alerts.first().waitFor();
      assert.equal(await alerts.count(), phone ? 1 : 3, name);
      assert.equal(await more.count(), phone ? 1 : 0, name);
      assert.ok(
        inside(
          await page.locator("#emergency-alerts").boundingBox(),
          page.viewportSize(),
        ),
        `${name}: the alerts fit`,
      );
      await shot("alerts");

      // The alerts of the first load hide on their own after 4 s, like a
      // dismissal: the mark and the list stay. The 4 s start when the data
      // comes, and a slow runner can paint the alerts late, so the exact time
      // is checked in tests/emergency.test.ts.
      await alerts.first().waitFor({ state: "detached", timeout: 10_000 });
      await page.locator("#live-loading").waitFor({ state: "detached" });
      await marked(page);

      // The list still has all three; a row selects its aircraft.
      await toggle.waitFor();
      const box = await toggle.boundingBox();
      assert.ok(box.height >= 44 && box.width >= 44, `${name}: touch target`);
      assert.ok(
        await toggle.evaluate((el) => {
          const b = el.getBoundingClientRect();
          return el.contains(
            document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2),
          );
        }),
        `${name}: nothing covers the button`,
      );
      await toggle.click();
      await panel.waitFor();
      assert.ok(inside(await panel.boundingBox(), page.viewportSize()), name);
      const rows = panel.locator("[data-icao24]");
      assert.deepEqual(
        (
          await rows.evaluateAll((els) => els.map((el) => el.dataset.icao24))
        ).sort(),
        ["3c6444", "400f01", "4ca1b2"],
      );
      await shot("list");
      await panel.locator('[data-icao24="400f01"]').click();
      assert.equal(await page.locator("article h2").textContent(), "BAW27X");
      if (await page.locator("article.collapsed").count())
        await page.getByRole("button", { name: "Show details" }).click();
      const notice = page.locator("#squawk-notice");
      assert.match(await notice.innerText(), /7500[^]*Unlawful interference/);
      assert.match(await notice.innerText(), /not a confirmed/i);
      await shot("card");

      // Only the live feed, and the details of selected aircraft.
      const checkRequests = () => {
        assert.ok(api.other.every((p) => /\/aircraft\/[0-9a-f]{6}$/.test(p)));
        assert.deepEqual(errors, []);
        assert.deepEqual(blocked, [], "requests that left the preview server");
      };
      checkRequests();
      // The rest does not depend on the screen size: once is enough, on the
      // screen with the fewest pixels to draw.
      if (name !== "phone") continue;
      await page.getByRole("button", { name: "Hide details" }).click();
      if (await panel.count()) await toggle.click();

      // Marked at every zoom, from the globe to the local map.
      const zoomIn = page.getByTitle("Zoom in");
      for (let i = 0; i < 40; i++) {
        await marked(page);
        if (await page.locator('#detail-map[data-mode="map"]').count()) break;
        await zoomIn.click();
      }
      await page.locator('#detail-map[data-mode="map"]').waitFor();
      for (let i = 0; i < 4; i++) {
        await zoomIn.click();
        await marked(page);
      }
      await shot("map");

      // The page has had clicks, so a new event sounds once.
      const before = await page.evaluate(() => window.tones);
      api.codes = { "3c66b1": "7700" };
      await page.locator('#emergency-alerts [data-icao24="3c66b1"]').waitFor();
      await page.waitForFunction((n) => window.tones > n, before);
      const sounded = await page.evaluate(() => window.tones);
      const at = api.live;
      while (api.live < at + 2) await page.waitForTimeout(100);
      assert.equal(await page.evaluate(() => window.tones), sounded);
      // Muted, the next one only shows. The choice outlives a reload.
      await page
        .locator("#emergency-alerts")
        .getByRole("button", { name: "Mute" })
        .click();
      api.codes = { "3c66b1": "7600" };
      await page
        .locator("#emergency-alerts")
        .getByText("Radio communication failure")
        .waitFor();
      assert.equal(await page.evaluate(() => window.tones), sounded);

      // A later event stays until dismissed, also across repeat polls.
      await page
        .locator('#emergency-alerts [data-icao24="3c66b1"]')
        .getByRole("button", { name: /^Dismiss/ })
        .click();
      await alerts.first().waitFor({ state: "detached" });
      const polls = api.live;
      while (api.live < polls + 2) await page.waitForTimeout(100);
      assert.equal(await alerts.count(), 0);
      await marked(page);

      // Every code cleared: no alert, no list entry and no mark.
      api.codes = Object.fromEntries(FIXTURE.upd.id.map((id) => [id, "1000"]));
      await alerts.first().waitFor({ state: "detached" });
      await marked(page, false);
      await toggle.click();
      await panel.getByText(/No loaded aircraft reports/).waitFor();
      assert.equal(await rows.count(), 0);
      await page.reload();
      await toggle.click();
      await panel.getByRole("button", { name: "Unmute" }).waitFor();
      checkRequests();
    } finally {
      await page.close();
    }
  }
}
