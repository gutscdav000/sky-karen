// F-18: the board's airport picker and its two lists. Enter picks the first
// airport unless the arrow keys chose another; on phones each list folds
// away behind its own header button.
import { describe, expect, test, vi } from "vitest";
import { render } from "svelte/server";
import { findAirports } from "../src/features/flight-search/airports.ts";
import { chosen, step } from "../src/features/flight-search/combobox.ts";
import BoardList from "../src/features/airport-board/BoardList.svelte";
import { createRawSnippet } from "svelte";

// Loading the whole icon library takes seconds.
vi.mock("@lucide/svelte", () => ({ ChevronDown: () => {} }));

describe("the airport picker", () => {
  test("TPA finds Tampa first, and Enter picks it", () => {
    const found = findAirports("TPA");
    expect(found.map((a) => a.port.code)).toEqual(["TPA", "FACO"]);
    expect(chosen(found, -1)?.name).toBe("Tampa International Airport");
  });

  test("an option chosen with the arrow keys stays the one Enter picks", () => {
    const found = findAirports("TPA");
    const second = step(step(-1, 1, found.length), 1, found.length);
    expect(chosen(found, second)?.port.code).toBe("FACO");
  });

  test("the arrow keys go round the list, from none to the first or last", () => {
    expect(step(-1, 1, 3)).toBe(0);
    expect(step(-1, -1, 3)).toBe(2);
    expect(step(2, 1, 3)).toBe(0);
    expect(step(0, -1, 3)).toBe(2);
    expect(step(-1, 1, 0)).toBe(-1);
    expect(chosen([], -1)).toBeUndefined();
    // An active option that the list lost: Enter picks the first.
    expect(chosen(["a", "b"], 5)).toBe("a");
  });
});

describe("a board list", () => {
  const rows = createRawSnippet(() => ({
    render: () => "<ol><li>RYR12KP</li></ol>",
  }));
  const html = (collapsible: boolean, open: boolean) =>
    render(BoardList, {
      props: {
        id: "board-inbound",
        title: "Inbound",
        count: 7,
        collapsible,
        open,
        children: rows,
      },
    }).body.replace(/<!--[^]*?-->/g, "");

  test("on a phone, a header button shows the count and controls the list", () => {
    const open = html(true, true);
    const button = open.match(/<button[^>]*>[^]*?<\/button>/)![0];
    expect(button).toMatch(/aria-expanded="true"/);
    expect(button).toMatch(/aria-controls="board-inbound-list"/);
    expect(button.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")).toMatch(
      /Inbound 7/,
    );
    expect(open).toMatch(/<h2[^>]*>\s*<button/);
    expect(open).toMatch(/id="board-inbound-list"(?![^>]*hidden)/);
    expect(open).toContain("RYR12KP");
  });

  test("a folded list keeps its count in view and hides its rows", () => {
    const closed = html(true, false);
    expect(closed).toMatch(/aria-expanded="false"/);
    expect(closed).toMatch(/<[^>]*id="board-inbound-list"[^>]*hidden/);
  });

  test("on a desktop there is no fold control, and the rows always show", () => {
    for (const open of [true, false]) {
      const desk = html(false, open);
      expect(desk).not.toMatch(/<button|aria-expanded|hidden/);
      expect(desk).toMatch(/<h2[^>]*>\s*Inbound/);
      expect(desk).toContain("RYR12KP");
    }
  });

  test("the region is named by its header", () => {
    const desk = html(false, true);
    expect(desk).toMatch(
      /role="region"[^>]*aria-labelledby="board-inbound-title"/,
    );
    expect(desk).toMatch(/<h2[^>]*id="board-inbound-title"/);
  });
});
