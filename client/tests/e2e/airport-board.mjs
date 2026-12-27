// The airport board (F-18) on mock-live, whose fixtures have one aircraft
// inbound to Frankfurt and one on a route from there: opening it from the
// header, picking and switching airports, the wording, and a row selection,
// on desktop and phone screens.
import assert from "node:assert/strict";
import { testPage } from "./harness.mjs";

export async function airportBoard(browser, url) {
  for (const [name, options] of [
    ["desktop", {}],
    ["phone", { viewport: { width: 320, height: 568 } }],
    ["landscape phone", { viewport: { width: 844, height: 390 } }],
  ]) {
    const { page, blocked } = await testPage(browser, url, {
      reducedMotion: "reduce",
      ...(name === "desktop" ? {} : { hasTouch: true, isMobile: true }),
      ...options,
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await page.goto(url + "?source=mock-live&mockPoll=2&mockStep=0");
      await page.locator("#live-loading").waitFor({ state: "detached" });
      const open = page.getByRole("button", { name: /^Airport board/ });
      const board = page.getByRole("dialog", { name: "Airport board" });
      const fits = async (what) =>
        assert.ok(
          await page.evaluate(() =>
            [document.documentElement, document.getElementById("board")].every(
              (el) => !el || el.scrollWidth <= el.clientWidth,
            ),
          ),
          `${name}: ${what} scrolls sideways`,
        );
      const button = await open.boundingBox();
      assert.ok(
        button.x >= 0 && button.x + button.width <= page.viewportSize().width,
        `${name}: the button is on the screen`,
      );
      await open.click();
      await board.waitFor();
      const input = board.getByRole("textbox", { name: "Board airport" });
      // No airport yet: the picker is ready for one.
      assert.ok(await input.evaluate((el) => el === document.activeElement));
      await input.fill("FRA");
      await fits("the picker");
      await board
        .getByRole("button", { name: /FRA Frankfurt Main Airport/ })
        .click();

      const inbound = board.getByRole("region", { name: /^Inbound/ });
      const row = inbound.locator('[data-icao24="4ca1b2"]');
      await row.waitFor();
      const text = await row.innerText();
      for (const part of [
        /RYR12KP/,
        /DUB Dublin/,
        /B738/,
        /est\. \d\d:\d\d UTC/,
      ])
        assert.match(text, part);
      assert.equal(await inbound.locator("li").count(), 1);
      // On a route from here, but at cruise level: not an observed departure.
      const departures = board.getByRole("region", { name: /departures/ });
      assert.equal(await departures.locator("li").count(), 0);
      await board.getByText(/the takeoff was not seen/).waitFor();
      await board.getByText(/not a flight schedule/).waitFor();
      await fits("the board");
      if (process.env.SHOTS)
        await page.screenshot({
          path: `${process.env.SHOTS}/board-${name}.png`,
        });

      // Keys do not reach the globe, and typing Enter picks the first match.
      await input.fill("MAD");
      await input.press("Enter");
      await inbound.locator('[data-icao24="3c6444"]').waitFor();
      assert.equal(await inbound.locator("li").count(), 1);
      await page.waitForFunction(() => location.hash.includes("board=MAD"));

      // Escape closes it and gives the focus back.
      await page.keyboard.press("Escape");
      await board.waitFor({ state: "detached" });
      assert.ok(
        await open.evaluate((el) => el === document.activeElement),
        `${name}: the focus is back on the button`,
      );

      // The link opens the board again; a row selects its aircraft on the map.
      await page.goto("about:blank");
      await page.goto(
        url + "?source=mock-live&mockPoll=2&mockStep=0#board=FRA",
      );
      await row.waitFor();
      await row.click();
      await board.waitFor({ state: "detached" });
      await page.locator("h2", { hasText: "RYR12KP" }).waitFor();
      assert.deepEqual(errors, []);
      assert.deepEqual(blocked, [], "requests that left the preview server");
    } finally {
      await page.close();
    }
  }
}
