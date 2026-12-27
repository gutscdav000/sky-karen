// Clicks an aircraft on the globe: picking must select its flight. A click
// on empty map must not open a closed details card.
// Scans the view with synthetic mouse moves until the cursor reports a hit.
import assert from "node:assert/strict";
/** The first scanned point where the cursor is `cursor`: "pointer" on an aircraft, "grab" off one. */
export function scan(p, cursor) {
  return p.evaluate((cursor) => {
    const map = document.querySelector("#map");
    for (let y = 120; y < innerHeight - 120; y += 6)
      for (let x = 360; x < innerWidth - 100; x += 6) {
        map.dispatchEvent(
          new PointerEvent("pointermove", {
            clientX: x,
            clientY: y,
            pointerType: "mouse",
          }),
        );
        if (map.style.cursor === cursor) return { x, y };
      }
  }, cursor);
}
const cardHidden = (p) =>
  p.evaluate(() => document.querySelector("h2").closest("article").hidden);
const frames = (p) =>
  p.evaluate(
    () =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
export async function pick(p) {
  const before = await p.locator("h2").textContent();
  const point = await scan(p, "pointer");
  assert.ok(point, "no aircraft under the cursor anywhere on the globe");
  await p.mouse.click(point.x, point.y);
  await p.waitForFunction(
    (id) => document.querySelector("h2").textContent !== id,
    before,
  );
}
// Empty map: the selection and a closed card stay as they are.
export async function pickNothing(p) {
  const before = await p.locator("h2").textContent();
  await p.getByTitle("Close details").click();
  assert.equal(await cardHidden(p), true);
  const empty = await scan(p, "grab");
  assert.ok(empty, "an aircraft under the cursor everywhere on the globe");
  await p.mouse.click(empty.x, empty.y);
  await frames(p);
  assert.equal(
    await cardHidden(p),
    true,
    "a click on empty map opened the closed details card",
  );
  assert.equal(await p.locator("h2").textContent(), before);
}
