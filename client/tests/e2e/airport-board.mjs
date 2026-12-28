// The airport board (F-18) on mock-live, whose fixtures have one aircraft
// inbound to Frankfurt and one on a route from there: opening it from the
// header, picking and switching airports, the wording, the folding lists on
// phones and the scrolling lists on desktop, a row selection and browser Back
// to the board, on desktop and phone screens.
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
      const input = board.getByRole("combobox", { name: "Board airport" });
      // No airport yet: the picker is ready for one.
      assert.ok(await input.evaluate((el) => el === document.activeElement));
      await input.fill("FRA");
      await fits("the picker");
      await board
        .getByRole("option", { name: /FRA Frankfurt Main Airport/ })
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
      // Phones fold each list under its own header; desktop has no such control.
      const fold = (region) => region.locator("h2 button");
      if (name === "desktop") {
        assert.equal(await fold(inbound).count(), 0);
        assert.equal(await fold(departures).count(), 0);
      } else {
        assert.equal(await fold(inbound).getAttribute("aria-expanded"), "true");
        assert.equal(
          await fold(departures).getAttribute("aria-expanded"),
          "false",
        );
        await fold(departures).click();
        assert.equal(
          await fold(departures).getAttribute("aria-expanded"),
          "true",
        );
        await departures.getByText(/None seen/).waitFor();
        await fold(inbound).click();
        assert.ok(!(await row.isVisible()), `${name}: the folded list shows`);
        await fold(inbound).click();
        await row.waitFor();
      }
      await board.getByText(/the takeoff was not seen/).waitFor();
      await board.getByText(/not a flight schedule/).waitFor();
      await fits("the board");
      if (process.env.SHOTS)
        await page.screenshot({
          path: `${process.env.SHOTS}/board-${name}.png`,
        });

      // Keys do not reach the globe; Enter picks the first match, or the
      // one the arrow keys chose.
      await input.fill("TPA");
      await input.press("Enter");
      await page.waitForFunction(() => location.hash.includes("board=TPA"));
      await input.fill("TPA");
      await input.press("ArrowDown");
      await input.press("ArrowDown");
      await input.press("Enter");
      await page.waitForFunction(() => location.hash.includes("board=FACO"));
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
      const entries = () => page.evaluate(() => history.length);
      const opened = await entries();
      await row.waitFor();
      if (name === "desktop") await listsScroll(page, board);
      // Opening the board and the link it writes add no history entry.
      assert.equal(await entries(), opened);
      await row.click();
      await board.waitFor({ state: "detached" });
      await page.locator("h2", { hasText: "RYR12KP" }).waitFor();
      // The row added one entry: Back opens the same board, in the app.
      assert.equal(await entries(), opened + 1);
      await page.evaluate(() => history.back());
      await board.waitFor();
      await board.getByRole("heading", { name: /FRA/ }).waitFor();
      await row.waitFor();
      await page.waitForFunction(() => location.hash.includes("board=FRA"));
      assert.equal(await entries(), opened + 1);
      assert.deepEqual(errors, []);
      assert.deepEqual(blocked, [], "requests that left the preview server");
    } finally {
      await page.close();
    }
  }
}

/**
 * Side by side, each list scrolls on its own under its header and the page
 * does not scroll, at 1280x720 and 1280x600. The fixtures have one row, so
 * a tall block stands in for a long list.
 */
async function listsScroll(page, board) {
  const lists = board.locator(".rows");
  await lists.evaluateAll((all) =>
    all.forEach((el) => {
      const tall = document.createElement("div");
      tall.className = "e2e-tall";
      tall.style.height = "3000px";
      el.append(tall);
    }),
  );
  for (const height of [720, 600]) {
    await page.setViewportSize({ width: 1280, height });
    const state = await page.evaluate(() => {
      const dialog = document.getElementById("board");
      return {
        page: dialog.scrollHeight - dialog.clientHeight,
        lists: [...dialog.querySelectorAll(".rows")].map((el) => {
          const box = el.getBoundingClientRect();
          el.scrollTop = 500;
          const head = el.parentElement.querySelector("h2");
          const top = head.getBoundingClientRect().top;
          return {
            scrolls: el.scrollHeight > el.clientHeight && el.scrollTop > 0,
            fits: box.top >= 0 && box.bottom <= innerHeight,
            head: top >= 0 && top < box.top,
          };
        }),
      };
    });
    assert.ok(state.page <= 1, `1280x${height}: the page scrolls`);
    for (const list of state.lists)
      assert.deepEqual(
        list,
        { scrolls: true, fits: true, head: true },
        `1280x${height}: a list`,
      );
  }
  await lists.evaluateAll((all) =>
    all.forEach((el) => {
      el.scrollTop = 0;
      el.querySelector(".e2e-tall")?.remove();
    }),
  );
  await page.setViewportSize({ width: 1280, height: 720 });
}
