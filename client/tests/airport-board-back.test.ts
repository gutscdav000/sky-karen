// F-18: browser Back after a board row returns to the board, and only then.
// A row adds exactly one history entry; every other navigation (camera
// moves, selections from the search, the map or the nearby list, opening or
// closing the board) still only replaces the current entry.
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { LinkWriter, readView } from "../src/features/share/link.ts";
import { airportByCode } from "../src/features/flight-search/airports.ts";
import type { BoardBack as BoardBackType } from "../src/features/airport-board/back.ts";
import type { Explorer as ExplorerType } from "../src/state/explorer.svelte.ts";
import type { AirportBoard as AirportBoardType } from "../src/features/airport-board/board.svelte.ts";

let Explorer: typeof ExplorerType;
let AirportBoard: typeof AirportBoardType;
let BoardBack: typeof BoardBackType;
beforeAll(async () => {
  globalThis.matchMedia ??= (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof matchMedia;
  ({ Explorer } = await import("../src/state/explorer.svelte.ts"));
  ({ AirportBoard } =
    await import("../src/features/airport-board/board.svelte.ts"));
  ({ BoardBack } = await import("../src/features/airport-board/back.ts"));
});
afterEach(() => vi.useRealTimers());

const FRA = airportByCode("FRA")!;
const MAD = airportByCode("MAD")!;

/**
 * The session history of one tab: a stack of entries, as in a browser.
 * `back()` past the first entry leaves the app.
 */
class FakeHistory {
  entries: { state: unknown; url: string }[];
  index = 0;
  left = false;
  readonly pushState = vi.fn(
    (state: unknown, _: string, url?: string | URL) => {
      this.entries.splice(this.index + 1);
      this.entries.push({ state: structuredClone(state), url: String(url) });
      this.index++;
    },
  );
  readonly replaceState = vi.fn(
    (state: unknown, _: string, url?: string | URL) => {
      this.entries[this.index] = {
        state: structuredClone(state),
        url: url === undefined ? this.href() : String(url),
      };
    },
  );
  constructor(
    url: string,
    private readonly popstate: (state: unknown) => void,
  ) {
    this.entries = [{ state: null, url }];
  }
  get state() {
    return this.entries[this.index].state;
  }
  get length() {
    return this.entries.length;
  }
  href = () => this.entries[this.index].url;
  hash = () => readView(new URL(this.href()).hash);
  back() {
    if (this.index === 0) {
      this.left = true;
      return;
    }
    this.index--;
    this.popstate(this.state);
  }
  forward() {
    if (this.index === this.entries.length - 1) return;
    this.index++;
    this.popstate(this.state);
  }
}

/** A live app with two aircraft, the link writer and the Back seam, as wired in MapViewport. */
function start() {
  const at = { lat: 50.2, lon: 8.57, altitude: 9000, heading: 180, speed: 300 };
  const flights = ["DLH1", "RYR2"].map((callsign, i) => ({
    icao24: `00000${i}`,
    callsign,
    meta: { from: "EGLL", to: "EDDF" },
    position: () => at,
  }));
  const app = new Explorer({
    label: "test",
    capabilities: { seek: false, speed: false },
    flights: () => flights,
    feed: () => ({ status: "ok", attribution: [] }),
    coverage: () => null,
    subscribe: () => () => {},
  });
  let back: BoardBackType | undefined;
  const history = new FakeHistory("https://example.test/?source=live", (s) =>
    back!.popped(s),
  );
  const link = new LinkWriter(history, history.href, 100);
  back = new BoardBack(history, link, app);
  app.boardBack = back;
  const board = new AirportBoard(app);
  /** The link timer in MapViewport, for `ms`. */
  const wait = (ms: number) => {
    for (let t = 0; t < ms; t += 250) {
      link.update(app.sharedView());
      vi.advanceTimersByTime(250);
    }
  };
  return { app, board, history, link, flights, wait, back: back! };
}

test("board, then a row, then Back: the same board is open again, in the app", () => {
  vi.useFakeTimers();
  const { app, board, history, wait } = start();
  app.openBoard(FRA);
  wait(1000);
  expect(history.hash().board).toBe("FRA");
  board.refresh();
  board.select("000001");
  expect(history.pushState).toHaveBeenCalledTimes(1);
  expect(history.length).toBe(2);
  expect(app.board).toBeUndefined();
  expect(app.selected?.icao24).toBe("000001");
  wait(1000);
  // The new entry follows the view: the aircraft, no board.
  expect(history.hash()).toMatchObject({ sel: "000001" });
  expect(history.hash().board).toBeUndefined();

  history.back();
  expect(history.left).toBe(false);
  expect(app.board?.airport?.code).toBe("FRA");
  wait(1000);
  expect(history.hash().board).toBe("FRA");
  // Following the view replaced the entry: nothing more to go back to.
  expect(history.length).toBe(2);
  expect(history.pushState).toHaveBeenCalledTimes(1);

  // Forward returns to the aircraft.
  history.forward();
  expect(app.board).toBeUndefined();
  expect(app.selected?.icao24).toBe("000001");
});

test("Back goes to the board's own airport, even after a switch", () => {
  vi.useFakeTimers();
  const { app, board, history, wait } = start();
  app.openBoard(FRA);
  wait(1000);
  app.openBoard(MAD); // the picker switches it: no entry
  board.refresh();
  board.select("000000");
  expect(history.pushState).toHaveBeenCalledTimes(1);
  history.back();
  expect(app.board?.airport?.code).toBe("MAD");
});

test("each row click adds one entry, and Back then a row replaces the forward one", () => {
  vi.useFakeTimers();
  const { app, board, history, wait } = start();
  app.openBoard(FRA);
  board.refresh();
  board.select("000000");
  wait(500);
  history.back();
  wait(500);
  board.refresh();
  board.select("000001");
  expect(history.length).toBe(2);
  history.back();
  expect(app.board?.airport?.code).toBe("FRA");
  history.back();
  expect(history.left).toBe(true); // Back from the first board leaves, as before
});

test("camera moves, other selections and opening or closing the board add no entry", () => {
  vi.useFakeTimers();
  const { app, flights, history, link, wait } = start();
  for (let i = 0; i < 20; i++) {
    link.update({
      ...app.sharedView(),
      cam: { lon: i, lat: 0, range: 1, tilt: 0 },
    });
    vi.advanceTimersByTime(300);
  }
  app.select(flights[0]); // from the search or the map
  wait(500);
  app.select(flights[1], true); // from the nearby list
  wait(500);
  app.openBoard(FRA);
  wait(500);
  app.openBoard(MAD);
  wait(500);
  app.closeBoard();
  wait(500);
  expect(history.pushState).not.toHaveBeenCalled();
  expect(history.length).toBe(1);
  expect(history.replaceState).toHaveBeenCalled();
  // Back behaves as before: it leaves the app.
  history.back();
  expect(history.left).toBe(true);
});

test("a row whose aircraft left the feed adds no entry", () => {
  vi.useFakeTimers();
  const { app, board, history } = start();
  app.openBoard(FRA);
  board.select("ffffff");
  expect(history.pushState).not.toHaveBeenCalled();
  expect(app.board?.airport?.code).toBe("FRA");
});

test("a history entry the board did not write changes nothing", () => {
  vi.useFakeTimers();
  const { app, history, back } = start();
  app.openBoard(FRA);
  back.popped(null);
  back.popped({ other: 1 });
  back.popped({ skyKarenBoard: "junk" });
  expect(app.board?.airport?.code).toBe("FRA");
  app.closeBoard();
  back.popped({ skyKarenBoard: { code: "ZZZ9", open: true } });
  expect(app.board).toBeUndefined();
  expect(history.pushState).not.toHaveBeenCalled();
});

test("the entries keep any state that was there before", () => {
  vi.useFakeTimers();
  const { app, board, history } = start();
  history.entries[0].state = { kept: true };
  app.openBoard(FRA);
  board.refresh();
  board.select("000000");
  expect(history.entries[0].state).toMatchObject({ kept: true });
  expect(history.entries[1].state).toMatchObject({ kept: true });
});
