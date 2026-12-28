// Browser Back from an aircraft to the airport board it was picked on (F-18).
// The one history entry the app ever adds: a board row pushes it, so Back
// opens that board again instead of leaving the app. Every other change only
// replaces the current entry (see LinkWriter).

import type { Explorer } from "../../state/explorer.svelte.ts";
import { airportByCode } from "../flight-search/airports.ts";
import type { LinkWriter } from "../share/link.ts";

/** The key of the board's mark in `history.state`. */
const KEY = "skyKarenBoard";

/** On the entry under a row's aircraft: `open`. On the row's own entry: not. */
interface Mark {
  code: string;
  open: boolean;
}

function readMark(state: unknown): Mark | undefined {
  const mark = (state as Record<string, unknown> | null)?.[KEY];
  if (typeof mark !== "object" || mark === null) return undefined;
  const { code, open } = mark as Partial<Mark>;
  return typeof code === "string" && typeof open === "boolean"
    ? { code, open }
    : undefined;
}

const marked = (state: unknown, mark: Mark) => ({
  ...(typeof state === "object" && state !== null ? state : {}),
  [KEY]: mark,
});

export class BoardBack {
  constructor(
    private readonly history: Pick<History, "pushState" | "replaceState"> & {
      readonly state?: unknown;
    },
    private readonly link: Pick<
      LinkWriter,
      "update" | "flush" | "link" | "resync"
    >,
    private readonly app: Pick<
      Explorer,
      "openBoard" | "closeBoard" | "sharedView"
    >,
  ) {}

  /**
   * A board row is about to select its aircraft: the current entry becomes
   * the board's (with its link written now), and a new one follows for the
   * aircraft. Call it while the board is still open.
   */
  leave(code: string) {
    this.link.update(this.app.sharedView());
    this.link.flush();
    const url = this.link.link();
    this.history.replaceState(
      marked(this.history.state, { code, open: true }),
      "",
      url,
    );
    this.history.pushState(
      marked(this.history.state, { code, open: false }),
      "",
      url,
    );
  }

  /** A `popstate`: Back to a board entry opens it, Forward closes it again. Others change nothing. */
  popped(state: unknown) {
    const mark = readMark(state);
    if (!mark) return;
    if (mark.open) {
      const port = airportByCode(mark.code);
      if (!port) return;
      this.app.openBoard(port);
    } else this.app.closeBoard();
    this.link.resync();
  }
}
