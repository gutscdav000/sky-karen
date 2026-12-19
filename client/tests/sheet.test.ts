// The compact details card is a bottom sheet: a tap on its peek row toggles
// it, a flick or a long drag goes its way, a short drag snaps back.
import { describe, expect, test } from "vitest";
import {
  FLICK_PX_PER_MS,
  SNAP_PX,
  SheetDrag,
  TAP_SLOP,
  dragOffset,
  settle,
} from "../src/features/flight-details/sheet.svelte.ts";

describe("settle", () => {
  test("a tap toggles between the peek and the full details", () => {
    expect(settle(true, 0, 120)).toBe(false);
    expect(settle(false, TAP_SLOP - 1, 120)).toBe(true);
  });
  test("a long slow drag up opens and a long slow drag down closes", () => {
    expect(settle(true, -SNAP_PX, 2000)).toBe(false);
    expect(settle(false, SNAP_PX, 2000)).toBe(true);
    // Already there: the same direction keeps the state.
    expect(settle(false, -SNAP_PX * 2, 2000)).toBe(false);
    expect(settle(true, SNAP_PX * 2, 2000)).toBe(true);
  });
  test("a short slow drag snaps back", () => {
    expect(settle(true, -(SNAP_PX - 1), 2000)).toBe(true);
    expect(settle(false, SNAP_PX - 1, 2000)).toBe(false);
  });
  test("a flick goes its way even when short", () => {
    const ms = 20;
    const dy = FLICK_PX_PER_MS * ms;
    expect(dy).toBeLessThan(SNAP_PX);
    expect(settle(true, -dy, ms)).toBe(false);
    expect(settle(false, dy, ms)).toBe(true);
  });
  test("a zero duration does not divide by zero", () => {
    expect(settle(true, -20, 0)).toBe(false);
  });
});

describe("dragOffset", () => {
  test("the open sheet follows a drag down, never up", () => {
    expect(dragOffset(false, 120)).toBe(120);
    expect(dragOffset(false, -40)).toBe(0);
  });
  test("the peek stretches a little upward, never down", () => {
    expect(dragOffset(true, -30)).toBe(-10);
    expect(dragOffset(true, -300)).toBe(-24);
    expect(dragOffset(true, 50)).toBe(0);
  });
});

describe("SheetDrag", () => {
  test("follows one pointer from down to up and returns the new state", () => {
    const drag = new SheetDrag();
    expect(drag.active).toBe(false);
    drag.down(1, 500, 0);
    expect(drag.active).toBe(true);
    drag.move(1, 600, false);
    expect(drag.offset).toBe(100);
    // Another finger does not move the sheet or end the drag.
    drag.move(2, 900, false);
    expect(drag.offset).toBe(100);
    expect(drag.up(2, 900, 50, false)).toBeUndefined();
    expect(drag.up(1, 600, 800, false)).toBe(true);
    expect(drag.active).toBe(false);
    expect(drag.offset).toBe(0);
  });
  test("a press that does not move is a tap, left to the click", () => {
    const drag = new SheetDrag();
    drag.down(1, 500, 0);
    drag.move(1, 503, true);
    expect(drag.up(1, 503, 90, true)).toBe("tap");
    expect(drag.active).toBe(false);
  });
  test("an up without a down changes nothing", () => {
    expect(new SheetDrag().up(1, 0, 0, true)).toBeUndefined();
  });
  test("cancel puts the sheet back", () => {
    const drag = new SheetDrag();
    drag.down(1, 500, 0);
    drag.move(1, 560, false);
    drag.cancel();
    expect(drag.offset).toBe(0);
    expect(drag.up(1, 560, 100, false)).toBeUndefined();
  });
});
