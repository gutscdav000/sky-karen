// Clicks an aircraft on the globe: picking must select its flight.
// Scans the view with synthetic mouse moves until the cursor reports a hit.
import assert from "node:assert/strict";
export async function pick(p) {
  const before = await p.locator("h2").textContent();
  const point = await p.evaluate(() => {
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
        if (map.style.cursor === "pointer") return { x, y };
      }
  });
  assert.ok(point, "no aircraft under the cursor anywhere on the globe");
  await p.mouse.click(point.x, point.y);
  await p.waitForFunction(
    (id) => document.querySelector("h2").textContent !== id,
    before,
  );
}
