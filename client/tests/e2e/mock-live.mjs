// Live mode on the in-page mock server (?source=mock-live): the contract
// fixtures replayed with advancing time. Aircraft appear, move, and leave.
// ?mockStep=0 holds the mock's script (which aircraft are present, and the feed
// status) at its first step: positions still advance, but an aircraft leaves
// only when the test moves the script with setMockStep, whatever the runner's speed.
import assert from "node:assert/strict";
import { setMockStep, testPage } from "./harness.mjs";
const text = async (locator) => (await locator.textContent()).trim();

export async function mockLive(browser, url) {
  const { page, blocked } = await testPage(browser, url, {
    reducedMotion: "reduce",
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    // A 2 s mock poll: snapshots change quickly, and the draw delay is 2 + 5 s.
    await page.goto(url + "?source=mock-live&mockPoll=2&mockStep=0");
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
    // F-20: it draws a comet tail behind it from the drawn positions.
    await page.locator("#map[data-comet-tail]").waitFor();
    await page.locator("#chase").click();
    assert.ok(
      await page.getByRole("button", { name: "Exit chase" }).isVisible(),
    );

    // Script step 4 removes this aircraft: the selection and the chase clear
    // without errors.
    assert.equal(await page.locator("h2").textContent(), "RYR12KP");
    await setMockStep(page, 4);
    await page.locator("h2").waitFor({ state: "detached" });
    // The tail goes with it.
    await page.locator("#map:not([data-comet-tail])").waitFor();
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
    // Its route is known, so the selection loads its trace once: the flown
    // (ongoing) leg, the line ahead to MAD, and both airports are drawn.
    await page.locator('#map[data-route-line="flown"]').waitFor();
    assert.equal(
      await page.locator("#map").getAttribute("data-route-airports"),
      "FRA MAD",
    );
    assert.equal(await traceRequests(page), 1);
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
    // No route: no route line, and no trace request.
    await page.locator("#map:not([data-route-line])").waitFor();
    assert.equal(await traceRequests(page), 1);
    // A loaded registration is searchable.
    await page.locator("input[placeholder]").fill("D-AIUA");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("h2").textContent(), "DLH4AB");
    // Selected again within the server's cache time: the trace is reused.
    await page.locator('#map[data-route-line="flown"]').waitFor();
    assert.equal(await traceRequests(page), 1);

    // View flight history: flight mode loads the trace fixture and credits
    // ADSB.lol with its ODbL license next to OpenSky. It shows only the
    // tracked aircraft; the others stay in the data.
    const aircraft = () => page.locator("#map").getAttribute("data-aircraft");
    const all = Number(await aircraft());
    assert.ok(all > 1, `aircraft before tracking: ${all}`);
    await page.getByRole("button", { name: "View flight history" }).click();
    await page.locator("#flight").waitFor();
    await page.locator('#map[data-aircraft="1"]').waitFor();
    assert.equal(await page.locator("#track").count(), 0);
    await page.waitForFunction(
      () =>
        document.querySelector("#trace-state")?.textContent.trim() ===
        "2 legs · 8 positions",
    );
    // The fixture is a fresh answer: no stale warning.
    assert.equal(await page.locator("#trace-stale").count(), 0);
    assert.match(
      await text(page.locator("#trace-credit")),
      /ADSB\.lol \(ODbL\)/,
    );
    assert.match(
      await text(page.locator("#attribution")),
      /OpenSky Network\s*·\s*ADSB\.lol\s*\(ODbL\)/,
    );
    assert.ok(await page.locator("#live").isVisible());
    // The globe draws both legs of the trace. Flight mode reused the
    // selection's trace, and adds only the line ahead and the airports.
    await page.locator('#map[data-trace-legs="2"]').waitFor();
    await page.locator('#map[data-route-line="tracked"]').waitFor();
    assert.equal(await traceRequests(page), 1);
    // The bar scrubs the trace. It starts at the live end, and a dashed join
    // runs from the last trace position to the live aircraft.
    const timeline = page.locator("#timeline");
    await page.locator('#timeline[data-at="live"]').waitFor();
    await page.locator('#map[data-trace-join="1"]').waitFor();
    assert.match(await text(page.locator("#ticks")), /Live$/);
    const liveLat = Number(await timeline.getAttribute("data-lat"));
    // Scrub into the second leg, between its 2nd and 3rd reports
    // (50.028, 8.521 at 14:31 and 48.912, 6.712 at 14:49).
    const slider = page.getByLabel("Flight history time in UTC");
    await slider.fill("1797432000");
    await page.locator('#timeline[data-at="1797432000"]').waitFor();
    assert.equal(await timeline.getAttribute("data-phase"), "leg");
    const lat = Number(await timeline.getAttribute("data-lat"));
    const lon = Number(await timeline.getAttribute("data-lon"));
    assert.ok(lat < 50.028 && lat > 48.912, `lat ${lat}`);
    assert.ok(lon < 8.521 && lon > 6.712, `lon ${lon}`);
    assert.notEqual(lat, liveLat);
    assert.equal(await text(page.locator("#scrub-time")), "14:40:00 UTC");
    assert.match(await text(page.locator("#scrub-readout")), /^FL\d{3} · /);
    assert.ok(await page.locator("#to-live").isVisible());
    assert.equal(await page.locator("#live").count(), 0);
    // Stay in history while zooming from the globe into tilted terrain.
    assert.ok(
      (await text(page.locator("#scrub-readout"))).includes(
        await text(page.locator("#alt")),
      ),
    );
    for (let i = 0; i < 18; i++)
      await page.locator("#tools button").first().click();
    await page.locator('#detail-map[data-terrain="on"]').waitFor();
    await page.locator("#tilt").fill("45");
    await page.locator("canvas[data-local-jets]").waitFor();
    assert.ok(await slider.isVisible());
    // Between the two legs, the aircraft waits at the end of the first leg.
    await slider.fill("1797420000");
    await page.locator('#timeline[data-phase="gap"]').waitFor();
    assert.equal(await timeline.getAttribute("data-lat"), "50.0410");
    assert.equal(await timeline.getAttribute("data-lon"), "8.5873");
    assert.match(await text(page.locator("#scrub-readout")), /^Between/);
    // Go live returns to the live end and the LIVE badge.
    await page.locator("#to-live").click();
    await page.locator('#timeline[data-at="live"]').waitFor();
    assert.equal(await timeline.getAttribute("data-phase"), "live");
    assert.ok(await page.locator("#live").isVisible());
    // Scrubbing keeps the others hidden.
    assert.equal(await aircraft(), "1");
    // Back to live: the panel, the path and the trace credit go, the button returns.
    await page.locator("#back-live").click();
    await page.locator("#flight").waitFor({ state: "detached" });
    // Every aircraft shows again.
    await page.locator(`#map[data-aircraft="${all}"]`).waitFor();
    await page.locator("#map:not([data-trace-legs])").waitFor();
    // The join and the scrub bar go with it.
    await page.locator("#map:not([data-trace-join])").waitFor();
    assert.equal(await page.locator("#timeline").count(), 0);
    assert.doesNotMatch(await text(page.locator("#attribution")), /ADSB/);
    await page.locator("#track").waitFor();
    // Back in live mode, the flown leg returns; closing the card removes it.
    await page.locator('#map[data-route-line="flown"]').waitFor();
    await page.getByTitle("Close details").click();
    await page.locator("#map:not([data-route-line])").waitFor();
    assert.equal(await traceRequests(page), 1);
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
    await page.locator('#map[data-aircraft="1"]').waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#flight").waitFor({ state: "detached" });
    await page.locator(`#map[data-aircraft="${all}"]`).waitFor();
    // Search in flight mode: another aircraft leaves flight mode and is
    // selected live, with every aircraft shown again.
    await page.locator("#track").click();
    await page.locator("#flight").waitFor();
    await page.locator('#map[data-aircraft="1"]').waitFor();
    await page.locator("input[placeholder]").fill("dlh4ab");
    await page.keyboard.press("Enter");
    await page.locator("#flight").waitFor({ state: "detached" });
    assert.equal(await page.locator("h2").textContent(), "DLH4AB");
    await page.locator(`#map[data-aircraft="${all}"]`).waitFor();
    await page.locator("#track").waitFor();
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, [], "requests that left the preview server");
  } finally {
    await page.close();
  }
}

/** Trace requests the in-page mock has answered. */
const traceRequests = (page) =>
  page.evaluate(() => window.skyKarenMock.traceRequests);

// Without history (the mock answers every trace with 503), the selected
// flight still gets a route line: an estimate from the origin, the line
// ahead and both airports, and no error beyond the card's own details.
export async function mockLiveRouteFallback(browser, url) {
  const { page, blocked } = await testPage(browser, url, {
    reducedMotion: "reduce",
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.goto(
      url + "?source=mock-live&mockPoll=2&mockStep=0&mockTrace=down",
    );
    await page.locator("canvas[data-engine]").waitFor();
    await page.locator("input[placeholder]").focus();
    const lufthansa = page.locator("#results button", { hasText: "DLH4AB" });
    await lufthansa.click();
    await page.locator('#map[data-route-line="estimate"]').waitFor();
    assert.equal(
      await page.locator("#map").getAttribute("data-route-airports"),
      "FRA MAD",
    );
    assert.equal(await traceRequests(page), 1);
    assert.equal(await page.locator("[role=alert]").count(), 0);
    assert.equal(await text(page.locator("#reg")), "D-AIUA");
    await page.getByTitle("Close details").click();
    await page.locator("#map:not([data-route-line])").waitFor();
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, [], "requests that left the preview server");
  } finally {
    await page.close();
  }
}

// Chase on live data: the HUD reports when the chased aircraft's reports stop,
// and the camera returns to the globe when the aircraft leaves the feed.
export async function mockLiveChase(browser, url) {
  // Full motion: the exit blends the chase camera into the globe view.
  const { page, blocked } = await testPage(browser, url);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    // No draw delay and 1 s of dead reckoning: aircraft go predicted, then stale.
    await page.goto(
      url + "?source=mock-live&mockPoll=2&mockStep=0&delay=0&drMax=1",
    );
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
    // Script step 4 removes the aircraft: chase ends, the HUD goes, the globe
    // returns once the exit blend ends.
    await setMockStep(page, 4);
    await page.locator("h2").waitFor({ state: "detached" });
    assert.equal(await hud.count(), 0);
    // The blend takes 900 ms of page time (EXIT_MS in src/rendering/scene.ts).
    // Wait for 1.2 s of it to pass, then for two more drawn frames.
    const gone = await page.evaluate(() => performance.now());
    await page.waitForFunction((t) => performance.now() > t + 1200, gone);
    await page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done)),
        ),
    );
    assert.equal(
      await page.locator("#detail-map").getAttribute("data-mode"),
      "hidden",
    );
    assert.ok(await page.locator("canvas[data-engine]").isVisible());
    assert.deepEqual(errors, []);
    assert.deepEqual(blocked, [], "requests that left the preview server");
  } finally {
    await page.close();
  }
}
