/**
 * On compact screens the flight details card is a bottom sheet: a peek row
 * (callsign, route, altitude and speed) above the playback bar that expands
 * to the full details. Tap the peek row or drag it to switch; a short drag
 * snaps back. `collapsed` (the peek state) lives on the Explorer, which
 * resets it on every new selection.
 */

/** Movement in px below which a press on the handle counts as a tap. */
export const TAP_SLOP = 8;
/** Drag distance in px that switches the sheet to the other state. */
export const SNAP_PX = 48;
/** Flick speed in px/ms that switches the sheet in the flick's direction. */
export const FLICK_PX_PER_MS = 0.5;
/** How far up a peeking sheet follows the finger before it lets go. */
const PEEK_STRETCH_PX = 24;

/**
 * The sheet state after a press on its handle that moved `dy` px (positive
 * is down) in `ms`: true is the peek, false the full details. A tap toggles;
 * a flick or a long enough drag goes its way; anything else stays.
 */
export function settle(collapsed: boolean, dy: number, ms: number): boolean {
  if (Math.abs(dy) < TAP_SLOP) return !collapsed;
  const speed = dy / Math.max(ms, 1);
  if (Math.abs(speed) >= FLICK_PX_PER_MS) return speed > 0;
  if (dy <= -SNAP_PX) return false;
  if (dy >= SNAP_PX) return true;
  return collapsed;
}

/**
 * How far the sheet moves with the finger while dragging: the open sheet
 * follows a drag down in full, and the peek stretches a little upward. It
 * never moves the other way.
 */
export function dragOffset(collapsed: boolean, dy: number): number {
  if (collapsed) return Math.max(-PEEK_STRETCH_PX, Math.min(0, dy / 3));
  return Math.max(0, dy);
}

/** One press on the sheet's handle, from pointer down to pointer up. */
export class SheetDrag {
  /** The sheet's current offset from its resting place, px (down is positive). */
  offset = $state(0);
  private start = $state.raw<{ y: number; t: number; id: number }>();
  get active() {
    return this.start !== undefined;
  }
  down(pointer: number, y: number, t: number) {
    this.start = { y, t, id: pointer };
    this.offset = 0;
  }
  move(pointer: number, y: number, collapsed: boolean) {
    if (this.start?.id !== pointer) return;
    this.offset = dragOffset(collapsed, y - this.start.y);
  }
  /**
   * The new peek state after a drag; "tap" if the press did not move, to be
   * toggled on the click that follows (toggling earlier moves the sheet
   * under the finger before the browser places that click); undefined if
   * this press did not start on the handle.
   */
  up(
    pointer: number,
    y: number,
    t: number,
    collapsed: boolean,
  ): boolean | "tap" | undefined {
    const start = this.start;
    if (start?.id !== pointer) return undefined;
    this.cancel();
    const dy = y - start.y;
    if (Math.abs(dy) < TAP_SLOP) return "tap";
    return settle(collapsed, dy, t - start.t);
  }
  cancel() {
    this.start = undefined;
    this.offset = 0;
  }
}
