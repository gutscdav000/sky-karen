import type { Scene } from "./scene.ts";
import type { Flight } from "../domain/flight.ts";
export function gestures(
  surface: HTMLElement,
  scene: Scene,
  select: (f?: Flight) => void,
) {
  type Contact = { x: number; y: number };
  const contacts = new Map<number, Contact>();
  let gesturing = false;
  function pair() {
    const [a, b] = contacts.values();
    return {
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
      span: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
    };
  }
  surface.onpointerdown = (e) => {
    if (contacts.size >= 2) return;
    surface.setPointerCapture(e.pointerId);
    contacts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (contacts.size === 2) gesturing = true;
  };
  surface.onpointermove = (e) => {
    const previous = contacts.get(e.pointerId);
    if (!previous) {
      if (e.pointerType === "mouse")
        surface.style.cursor = scene.hit(e.clientX, e.clientY)
          ? "pointer"
          : "grab";
      return;
    }
    const next = { x: e.clientX, y: e.clientY };
    if (contacts.size === 2) {
      const before = pair();
      contacts.set(e.pointerId, next);
      const after = pair();
      scene.zoom(after.span / before.span, after.x, after.y);
      return;
    }
    const dx = next.x - previous.x,
      dy = next.y - previous.y;
    if (!gesturing && Math.hypot(dx, dy) < (e.pointerType === "touch" ? 7 : 4))
      return;
    gesturing = true;
    scene.rotate(dx, dy);
    contacts.set(e.pointerId, next);
  };
  function release(e: PointerEvent) {
    if (!contacts.delete(e.pointerId)) return;
    if (!gesturing && e.type === "pointerup") {
      const f = scene.hit(e.clientX, e.clientY);
      select(f);
    }
    if (!contacts.size) {
      gesturing = false;
    }
  }
  surface.onpointerup =
    surface.onpointercancel =
    surface.onlostpointercapture =
      release;
  surface.onwheel = (e) => {
    e.preventDefault();
    const pixels =
      e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerHeight : 1);
    scene.zoom(
      Math.exp(-Math.max(-0.28, Math.min(0.28, pixels * 0.0016))),
      e.clientX,
      e.clientY,
    );
  };

  return () => {
    surface.onpointerdown =
      surface.onpointermove =
      surface.onpointerup =
      surface.onpointercancel =
      surface.onlostpointercapture =
      surface.onwheel =
        null;
  };
}
