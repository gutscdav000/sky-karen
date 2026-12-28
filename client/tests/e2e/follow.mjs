// The follow list (F-21) on ?source=live with scripted answers: follow from the
// card, one notification for a landing, the list, a second visit, an aircraft
// outside the live view and the requests, on desktop and phone screens.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { testPage } from "./harness.mjs";

const FIXTURE = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/v1/live-full.json", import.meta.url),
    "utf8",
  ),
);
const POLL_S = 2;
const DLH = FIXTURE.upd.id[0];
const FRA = { lat: 50.0333, lon: 8.5706 };

/** Answers /api/v1; `landed` and `away` move DLH4AB. */
async function serve(page) {
  const api = { live: 0, followed: [], other: [], landed: false, away: false };
  const body = (keep, epoch) => {
    const now = Date.now() / 1000;
    const all = structuredClone(FIXTURE);
    all.upd.t = all.upd.t.map(() => Math.floor(now - 3));
    Object.assign(all.upd, {
      lat: all.upd.lat.with(0, FRA.lat),
      lon: all.upd.lon.with(0, FRA.lon),
      alt: all.upd.alt.with(0, api.landed ? null : 600),
      gs: all.upd.gs.with(0, api.landed ? 8 : 75),
      gnd: all.upd.gnd.with(0, api.landed ? 1 : 0),
      stale: all.upd.stale.map(() => 0),
    });
    const on = all.upd.id.map(keep);
    for (const name of Object.keys(all.upd))
      all.upd[name] = all.upd[name].filter((_, i) => on[i]);
    return { ...all, meta: {}, epoch, server_time: now };
  };
  await page.route("**/api/v1/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/live")) {
      api.live++;
      return route.fulfill({
        json: {
          ...body((id) => !(api.away && id === DLH), 1000 + api.live),
          next_poll_s: POLL_S,
        },
      });
    }
    if (url.pathname.endsWith("/followed")) {
      const ids = url.searchParams.get("ids");
      api.followed.push(ids);
      if (!ids) return route.fulfill({ status: 204 });
      return route.fulfill({
        json: {
          ...body((id) => ids.split(",").includes(id), 1000 + api.live),
          next_poll_s: 300,
        },
      });
    }
    api.other.push(url.pathname);
    return route.fulfill({
      status: 404,
      json: { error: { code: "not_found", message: "none" } },
    });
  });
  return api;
}

const inside = (box, size) =>
  box.x >= 0 &&
  box.y >= 0 &&
  box.x + box.width <= size.width &&
  box.y + box.height <= size.height;

const overlap = (a, b) =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.y < b.y + b.height &&
  b.y < a.y + a.height;

export async function follow(browser, url) {
  for (const [name, options] of [
    ["desktop", {}],
    ["tablet", { viewport: { width: 800, height: 900 } }],
    ["phone", { viewport: { width: 320, height: 568 } }],
    ["landscape phone", { viewport: { width: 844, height: 390 } }],
  ]) {
    const phone = name.endsWith("phone");
    const { page, blocked } = await testPage(browser, url, {
      reducedMotion: "reduce",
      // With a location, the overhead button takes its place too.
      geolocation: { latitude: FRA.lat, longitude: FRA.lon },
      permissions: ["geolocation"],
      ...(phone ? { hasTouch: true, isMobile: true } : {}),
      ...options,
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const shot = (what) =>
      process.env.SHOTS &&
      page.screenshot({
        path: `${process.env.SHOTS}/follow-${name}-${what}.png`,
      });
    try {
      const api = await serve(page);
      await page.goto(`${url}?source=live#sel=${DLH}`);
      const star = page.locator("#follow");
      const alerts = page.locator("#follow-alerts [data-icao24]");
      const toggle = page.locator("#follow-toggle");
      const panel = page.locator("#follows");
      await star.waitFor();
      assert.equal(await page.locator("article h2").textContent(), "DLH4AB");
      await page.locator("#live-loading").waitFor({ state: "detached" });

      // The button is free of its neighbours and nothing covers it.
      await page.locator("#overhead-toggle").waitFor();
      const box = await toggle.boundingBox();
      assert.ok(box.height >= 44 && box.width >= 44, `${name}: touch target`);
      assert.ok(inside(box, page.viewportSize()), `${name}: button on screen`);
      for (const other of [
        "#emergency-toggle",
        "#overhead-toggle",
        "article",
        "header",
      ])
        assert.ok(
          !overlap(box, await page.locator(other).boundingBox()),
          `${name}: ${other} is clear of the follow button`,
        );
      assert.ok(
        await toggle.evaluate((el) => {
          const b = el.getBoundingClientRect();
          return el.contains(
            document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2),
          );
        }),
        `${name}: nothing covers the button`,
      );

      // Follow from the card, and wait for the landing: one notification.
      assert.equal(await star.getAttribute("aria-pressed"), "false");
      await star.click();
      assert.equal(await star.getAttribute("aria-pressed"), "true");
      const polls = async (n) => {
        const at = api.live;
        while (api.live < at + n) await page.waitForTimeout(100);
      };
      await polls(2);
      assert.equal(await alerts.count(), 0);
      api.landed = true;
      await alerts.first().waitFor();
      assert.match(await alerts.first().innerText(), /DLH4AB landed at FRA/);
      assert.ok(
        inside(
          await page.locator("#follow-alerts").boundingBox(),
          page.viewportSize(),
        ),
        `${name}: the notification fits`,
      );
      await polls(2);
      assert.equal(await alerts.count(), 1, `${name}: one per landing`);
      if (await page.locator("article.collapsed").count())
        await page.getByRole("button", { name: "Show details" }).click();
      // Drawn about a poll later than reported.
      await page
        .locator("#alt")
        .getByText(/Taxiing|Ground/)
        .waitFor();
      await shot("landed");
      await alerts
        .first()
        .getByRole("button", { name: /^Dismiss/ })
        .click();
      await alerts.first().waitFor({ state: "detached" });

      // The list; a second visit still has it, and announces nothing.
      const compact = await page.locator("article .grip").isVisible();
      if (compact)
        await page.getByRole("button", { name: "Hide details" }).click();
      await toggle.click();
      await panel.waitFor();
      assert.ok(inside(await panel.boundingBox(), page.viewportSize()), name);
      assert.match(await panel.innerText(), /1 of 5[^]*DLH4AB[^]*Taxiing/);
      await shot("list");
      assert.deepEqual(api.followed, [], "in view: no request of its own");
      const checkRequests = () => {
        assert.ok(api.other.every((p) => /\/aircraft\/[0-9a-f]{6}$/.test(p)));
        assert.deepEqual(errors, []);
        assert.deepEqual(blocked, [], "requests that left the preview server");
      };
      checkRequests();
      // The rest does not depend on the screen size: once is enough, on the
      // screen with the fewest pixels to draw.
      if (name !== "phone") continue;
      await page.reload();
      await star.waitFor();
      assert.equal(await star.getAttribute("aria-pressed"), "true");
      await polls(2);
      assert.equal(await alerts.count(), 0);

      // It leaves the live view: still listed, and asked for once.
      api.away = true;
      await page.goto(`${url}?source=live`);
      await page.reload();
      await toggle.click();
      await panel.getByText("outside this area").waitFor();
      await polls(2);
      assert.deepEqual(
        api.followed.filter(Boolean),
        api.followed.filter((ids) => ids === DLH),
      );
      const asked = api.followed.filter(Boolean).length;
      assert.ok(asked >= 1 && asked <= 2, "once per visit");
      await shot("away");
      // Unfollow: gone, and the server's lease with it.
      await panel.getByRole("button", { name: "Unfollow DLH4AB" }).click();
      await panel.getByText(/press the star/).waitFor();
      while (api.followed.at(-1) !== "") await page.waitForTimeout(50);
      checkRequests();
    } finally {
      await page.close();
    }
  }
}
