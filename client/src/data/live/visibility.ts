// F-25: the live source polls only while the page is visible, and holds one of
// the server's session slots only then.
import type { FlightSource } from "../../domain/source.ts";

/** The part of `document` this needs. */
export type VisibilityTarget = Pick<
  Document,
  "visibilityState" | "addEventListener" | "removeEventListener"
>;

/** The part of `window` this needs. */
export type LifecycleTarget = Pick<
  Window,
  "addEventListener" | "removeEventListener"
>;

/**
 * Pauses `source` while `doc` is hidden and resumes it when it is visible
 * again (B-4, F-25). Call it before the source's first subscriber, so a page
 * that loads hidden makes no request. Returns a function that stops it.
 *
 * `pagehide` on `win` pauses it too: not every browser reports a closed or
 * left page as hidden first. `pageshow` resumes a page that comes back from
 * the back/forward cache.
 */
export function followVisibility(
  doc: VisibilityTarget,
  source: Pick<FlightSource, "pause" | "resume">,
  win?: LifecycleTarget,
): () => void {
  const change = () => {
    if (doc.visibilityState === "visible") source.resume?.();
    else source.pause?.();
  };
  if (doc.visibilityState !== "visible") source.pause?.();
  const leave = () => source.pause?.();
  doc.addEventListener("visibilitychange", change);
  win?.addEventListener("pagehide", leave);
  win?.addEventListener("pageshow", change);
  return () => {
    doc.removeEventListener("visibilitychange", change);
    win?.removeEventListener("pagehide", leave);
    win?.removeEventListener("pageshow", change);
  };
}
