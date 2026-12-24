// F-25: the live source polls only while the page is visible.
import type { FlightSource } from "../../domain/source.ts";

/** The part of `document` this needs. */
export type VisibilityTarget = Pick<
  Document,
  "visibilityState" | "addEventListener" | "removeEventListener"
>;

/**
 * Pauses `source` while `doc` is hidden and resumes it when it is visible
 * again (B-4, F-25). Call it before the source's first subscriber, so a page
 * that loads hidden makes no request. Returns a function that stops it.
 */
export function followVisibility(
  doc: VisibilityTarget,
  source: Pick<FlightSource, "pause" | "resume">,
): () => void {
  const change = () => {
    if (doc.visibilityState === "visible") source.resume?.();
    else source.pause?.();
  };
  if (doc.visibilityState !== "visible") source.pause?.();
  doc.addEventListener("visibilitychange", change);
  return () => doc.removeEventListener("visibilitychange", change);
}
