// Live mode on the in-page mock server (?source=mock-live): the contract
// fixtures replayed with advancing time. Aircraft appear, move, and leave.
import assert from "node:assert/strict";
const text = async (locator) => (await locator.textContent()).trim();

export async function mockLive(browser, url) {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    // A 2 s mock poll: snapshots change quickly, and the draw delay is 2 + 5 s.
    await page.goto(url + "?source=mock-live&mockPoll=2");
    await page.locator("canvas[data-engine]").waitFor();
    // The badge shows the default delay (30 + 5 s) until the first response
    // sets the poll interval.
    await page.waitForFunction(
      () =>
        document.querySelector("#live")?.textContent.trim() === "LIVE · ~7s",
    );
    assert.equal(
      await page.locator("aside").textContent(),
      "Mock live · fixtures",
    );
    assert.match(
      await page.locator("#attribution").textContent(),
      /OpenSky Network/,
    );
    for (const hidden of ["#timeline", "#speed", "#play", "#airport"])
      assert.equal(await page.locator(hidden).count(), 0, hidden);
    // No aircraft is selected at start: the feed may still be empty.
    assert.equal(await page.locator("h2").count(), 0);
    assert.ok(await page.locator("#chase").isDisabled());

    // The fixture aircraft arrive through the API client and the motion model.
    await page.locator("input[placeholder]").focus();
    const ryanair = page.locator("#results button", { hasText: "RYR12KP" });
    await ryanair.waitFor();
    assert.ok(
      await page.locator("#results button", { hasText: "DLH4AB" }).count(),
    );
    await ryanair.click();
    assert.equal(await page.locator("h2").textContent(), "RYR12KP");
    // The mock knows no details for it: the lookup answers 404.
    await page.waitForFunction(
      () =>
        document.querySelector("#lookup")?.textContent.trim() ===
        "Unknown aircraft",
    );
    assert.equal(await text(page.locator("#src")), "MLAT");
    assert.match(await text(page.locator("#fl")), /^FL\d{3}$/);
    assert.match(await text(page.locator("#vr")), /^\+[\d,]+ ft\/min$/);
    // It climbs at 7.8 m/s: the drawn altitude changes as time passes.
    const alt = await page.locator("#alt").textContent();
    await page.waitForFunction(
      (a) => document.querySelector("#alt")?.textContent !== a,
      alt,
    );
    await page.locator("#chase").click();
    assert.ok(
      await page.getByRole("button", { name: "Exit chase" }).isVisible(),
    );

    // The mock removes this aircraft at its fourth snapshot (8 s): the
    // selection and the chase clear without errors.
    await page.locator("h2").waitFor({ state: "detached", timeout: 20000 });
    assert.equal(
      await page.getByRole("button", { name: "Exit chase" }).count(),
      0,
    );
    assert.ok(await page.locator("#chase").isDisabled());

    // Search by callsign, then Enter, selects an aircraft. Its card shows type
    // and route from /aircraft and credits the details sources.
    await page.keyboard.press("/");
    await page.keyboard.type("dlh4ab");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("h2").textContent(), "DLH4AB");
    await page.locator(".route b", { hasText: "MAD" }).waitFor();
    assert.equal(await text(page.locator(".summary")), "FRA → MAD");
    assert.equal(await text(page.locator("#type")), "Airbus A320-214");
    assert.equal(await text(page.locator("#reg")), "D-AIUA");
    assert.match(await text(page.locator("#sources")), /ADSB\.lol/);
    // The parked aircraft has no callsign, altitude or route.
    await page.locator("input[placeholder]").fill("a1b2c3");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("h2").textContent(), "A1B2C3");
    await page.waitForFunction(
      () =>
        document.querySelector("#lookup")?.textContent.trim() ===
        "Route unknown",
    );
    assert.equal(await text(page.locator("#type")), "—");
    assert.equal(await text(page.locator("#fl")), "—");
    assert.equal(await text(page.locator("#alt")), "Ground");
    // A loaded registration is searchable.
    await page.locator("input[placeholder]").fill("D-AIUA");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("h2").textContent(), "DLH4AB");

    // Track this flight: flight mode loads the trace fixture and credits
    // ADSB.lol with its ODbL license next to OpenSky.
    await page.locator("#track").click();
    await page.locator("#flight").waitFor();
    assert.equal(await page.locator("#track").count(), 0);
    await page.waitForFunction(
      () =>
        document.querySelector("#trace-state")?.textContent.trim() ===
        "2 legs · 8 positions",
    );
    assert.match(
      await text(page.locator("#trace-credit")),
      /ADSB\.lol \(ODbL\)/,
    );
    assert.match(
      await text(page.locator("#attribution")),
      /OpenSky Network\s*·\s*ADSB\.lol\s*\(ODbL\)/,
    );
    assert.ok(await page.locator("#live").isVisible());
    // The globe draws both legs of the trace.
    await page.locator('#map[data-trace-legs="2"]').waitFor();
    // Back to live: the panel, the path and the trace credit go, the button returns.
    await page.locator("#back-live").click();
    await page.locator("#flight").waitFor({ state: "detached" });
    await page.locator("#map:not([data-trace-legs])").waitFor();
    assert.doesNotMatch(await text(page.locator("#attribution")), /ADSB/);
    await page.locator("#track").waitFor();
    // An aircraft without stored positions: "No history".
    await page.locator("input[placeholder]").fill("a1b2c3");
    await page.keyboard.press("Enter");
    await page.locator("#track").click();
    await page.waitForFunction(
      () =>
        document.querySelector("#trace-state")?.textContent.trim() ===
        "No history for this aircraft",
    );
    assert.equal(await page.locator("#map[data-trace-legs]").count(), 0);
    await page.keyboard.press("Escape");
    await page.locator("#flight").waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

// Chase on live data: the HUD reports when the chased aircraft's reports stop,
// and the camera returns to the globe when the aircraft leaves the feed.
export async function mockLiveChase(browser, url) {
  // Full motion: the exit blends the chase camera into the globe view.
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    // No draw delay and 1 s of dead reckoning: aircraft go predicted, then stale.
    await page.goto(url + "?source=mock-live&mockPoll=2&delay=0&drMax=1");
    await page.locator("canvas[data-engine]").waitFor();
    await page.locator("input[placeholder]").focus();
    const ryanair = page.locator("#results button", { hasText: "RYR12KP" });
    await ryanair.click();
    await page.locator("#chase").click();
    const hud = page.locator("#chase-hud");
    await hud.waitFor();
    assert.match(
      await hud.textContent(),
      /Signal lost · holding last position|No new report · estimated position/,
    );
    await page.waitForFunction(
      () => document.querySelector("#chase-hud")?.dataset.phase === "stale",
    );
    // The mock removes the aircraft: chase ends, the HUD goes, the globe returns.
    await page.locator("h2").waitFor({ state: "detached", timeout: 20000 });
    assert.equal(await hud.count(), 0);
    await page.waitForTimeout(1200);
    assert.equal(
      await page.locator("#detail-map").getAttribute("data-mode"),
      "hidden",
    );
    assert.ok(await page.locator("canvas[data-engine]").isVisible());
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
