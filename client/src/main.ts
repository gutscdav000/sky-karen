import "@fontsource-variable/manrope";
import "@fontsource/ibm-plex-mono/400.css";
import "./style.css";
import {
  createElement,
  Globe2,
  Orbit,
  Plane,
  Search,
  X,
  Plus,
  Minus,
  LocateFixed,
  Play,
  Pause,
  RotateCcw,
  Mountain,
  ChevronDown,
  ChevronUp,
  Move3d,
  Scan,
  Layers,
  type IconNode,
} from "lucide";
import { styles, type Style } from "./styles.ts";
import * as map from "./map.ts";
import {
  flights,
  city,
  start,
  clock,
  progress,
  altitude,
  type Flight,
} from "./data.ts";
const $ = (s: string) => document.querySelector<HTMLElement>(s)!;
const icon = (i: IconNode) =>
  createElement(i, { width: 18, height: 18, "stroke-width": 1.8 }).outerHTML;
const views = {
  "blue-hour": ["Blue Hour", Globe2],
  altitude: ["Altitude", Mountain],
  orbit: ["Orbit", Orbit],
  chase: ["Chase", Plane],
  fusion: ["Fusion", Layers],
} as const;
type View = keyof typeof views;
let mode: View = "blue-hour";
function usesOrbit(view: View): view is "orbit" | "fusion" {
  return view === "orbit" || view === "fusion";
}
function isSpace(view: View): view is "orbit" | "chase" | "fusion" {
  return usesOrbit(view) || view === "chase";
}
let t = start,
  speed = 1,
  playing = !matchMedia("(prefers-reduced-motion: reduce)").matches;
const compact = matchMedia("(max-width:759px), (max-height:550px)");
let hasSelection = false;
let chosen = flights[0],
  open = true,
  collapsed = compact.matches;
let space: typeof import("./space.ts") | undefined;
$("nav").innerHTML = Object.entries(views)
  .map(([key, [name, glyph]]) => `<a href="#/${key}">${icon(glyph)}${name}</a>`)
  .join("");
$("#tools").innerHTML =
  `<button title="Zoom in">${icon(Plus)}</button><button title="Zoom out">${icon(Minus)}</button><button title="Reset camera">${icon(LocateFixed)}</button>`;
$("#lens").innerHTML = icon(Search);
$("#reset").innerHTML = icon(RotateCcw);
const timeline = $("#timeline input") as HTMLInputElement;
$("#ticks").innerHTML = Array.from(
  { length: 9 },
  (_, i) => `<span>${String(i * 3).padStart(2, "0")}:00</span>`,
).join("");
const search = $("label input") as HTMLInputElement;
function results() {
  const q = search.value.toLowerCase().trim();
  const found = flights.filter((f) =>
    [f.id, f.from, f.to, city(f.from), city(f.to), f.airline].some((s) =>
      s.toLowerCase().includes(q),
    ),
  );
  $("#results").innerHTML =
    found
      .map((f) => `<button><b>${f.id}</b> ${f.from} → ${f.to}</button>`)
      .join("") || "<p>No flights found</p>";
  $("#results")
    .querySelectorAll("button")
    .forEach(
      (b, i) =>
        (b.onclick = () => {
          select(found[i], true);
          search.value = "";
          search.blur();
        }),
    );
}
search.onfocus = search.oninput = results;
search.onkeydown = (e) => {
  if (e.key === "Enter") $("#results button")?.click();
  if (e.key === "Escape") search.blur();
};
function select(f: Flight, focus = false) {
  hasSelection = true;
  chosen = f;
  open = true;
  collapsed = compact.matches;
  card();
  if (usesOrbit(mode)) frameRoute();
  else if (mode === "chase") space?.reset(true, chosen);
  else if (focus) map.focus(f, t);
}
function card() {
  const a = $("article"),
    f = chosen;
  a.hidden = !open;
  a.classList.toggle("collapsed", collapsed);
  a.innerHTML = `<div class="identity"><div class="badge">${icon(Plane)}</div><div><h2>${f.id}</h2><small>${f.airline}</small></div><div class="summary">${f.from} → ${f.to}</div><button title="Toggle details" aria-expanded="${!collapsed}">${icon(collapsed ? ChevronDown : ChevronUp)}</button><button title="Close details">${icon(X)}</button></div>
 <div class="detail"><div class="route"><div><b>${f.from}</b><small>${city(f.from)}</small></div><div class="track"><div>${icon(Plane)}</div></div><div><b>${f.to}</b><small>${city(f.to)}</small></div></div>
 <div class="stats"><div>Altitude<strong id="alt"></strong></div><div>Ground speed<strong>${f.speed} <em>kt</em></strong></div></div>
 <div class="model">${icon(Plane)}${f.model}</div></div>`;
  a.querySelectorAll("button")[0].onclick = () => {
    collapsed = !collapsed;
    card();
  };
  a.querySelectorAll("button")[1].onclick = () => {
    open = false;
    card();
  };
  if (compact.matches && usesOrbit(mode)) space?.layoutCamera();
  update();
}
function update() {
  const p = progress(chosen, t);
  $("#alt").innerHTML =
    altitude(chosen, p).toLocaleString("en-US") + " <em>ft</em>";
  $(".track div").style.width = p * 100 + "%";
  $("time").innerHTML = clock(t) + " <em>UTC</em>";
  timeline.value = String(Math.floor(t));
  timeline.style.setProperty("--p", t / 864 + "%");
}
let style: Style = "blue-hour";
const picker = document.createElement("div");
picker.id = "style-picker";
picker.className = "panel";
picker.innerHTML = `<button id="style-toggle" aria-expanded="false" aria-controls="style-choices" title="Map style">${icon(Layers)}<span></span>${icon(ChevronDown)}</button>
<div id="style-choices" hidden>${Object.entries(styles)
  .map(
    ([value, name]) =>
      `<button data-style="${value}"><span></span>${name}</button>`,
  )
  .join("")}</div>`;
document.body.append(picker);
const toggleStyle = $("#style-toggle");
const choices = $("#style-choices");
function expandStyles(expanded: boolean) {
  choices.hidden = !expanded;
  toggleStyle.setAttribute("aria-expanded", String(expanded));
}
function updateStyle() {
  document.body.dataset.style = style;
  $("#style-toggle span").textContent = styles[style];
  choices
    .querySelectorAll("button")
    .forEach((b) =>
      b.setAttribute("aria-pressed", String(style === b.dataset.style)),
    );
}
toggleStyle.onclick = () => expandStyles(Boolean(choices.hidden));
choices.querySelectorAll("button").forEach(
  (b) =>
    (b.onclick = () => {
      style = b.dataset.style as Style;
      updateStyle();
      space?.setStyle(style);
      expandStyles(false);
      toggleStyle.focus();
    }),
);
document.addEventListener("pointerdown", (e) => {
  if (!picker.contains(e.target as Node)) expandStyles(false);
});
picker.onkeydown = (e) => {
  if (e.key === "Escape") {
    expandStyles(false);
    toggleStyle.focus();
  }
};
updateStyle();
function reset() {
  if (isSpace(mode))
    space?.reset(
      mode === "chase",
      chosen,
      mode === "fusion" ? style : undefined,
    );
  else map.resetMap(mode);
}
async function page() {
  expandStyles(false);
  const key = location.hash.slice(2);
  mode = Object.hasOwn(views, key) ? (key as View) : "blue-hour";
  document.body.dataset.page = mode;

  document.title = views[mode][0] + " · SkyKaren";
  document.querySelectorAll("nav a").forEach((a) => {
    if (a.getAttribute("href") === "#/" + mode) {
      a.setAttribute("aria-current", "page");
      a.scrollIntoView({ inline: "center", block: "nearest" });
    } else a.removeAttribute("aria-current");
  });
  if (!hasSelection)
    chosen =
      mode === "altitude" ? flights.find((f) => f.id === "AF22")! : flights[0];
  card();
  if (isSpace(mode) && !space) {
    try {
      space = await import("./space.ts");
      space.resize();
    } catch {
      $("#map").insertAdjacentHTML(
        "beforeend",
        '<p class="warning">3D views require WebGL 2. Choose another map or enable hardware acceleration.</p>',
      );
      return;
    }
  }
  reset();
  if (mode === "altitude") map.focus(chosen, t);
}
function toggle() {
  $("#play").innerHTML = icon(playing ? Pause : Play);
  $("#play").title = playing ? "Pause" : "Play";
}
$("#play").onclick = () => {
  playing = !playing;
  toggle();
};
$("#speed").onclick = () => {
  speed = ({ 1: 10, 10: 60, 60: 600, 600: 1 } as Record<number, number>)[speed];
  $("#speed").textContent = speed + "×";
};
$("#reset").onclick = () => {
  t = start;
  update();
};
timeline.oninput = () => {
  t = Number(timeline.value);
  update();
};
const zoom = (v: number) => (isSpace(mode) ? space?.zoom(v) : map.magnify(v));
const move = (x: number, y: number) =>
  isSpace(mode) ? space?.rotate(x, y) : map.pan(x, y);
$("#tools")
  .querySelectorAll("button")
  .forEach(
    (b, i) =>
      (b.onclick = () => (i === 2 ? reset() : zoom(i === 0 ? 1.25 : 0.8))),
  );
const surface = $("#map");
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
      surface.style.cursor = (isSpace(mode) ? space : map)?.hit(
        e.clientX,
        e.clientY,
      )
        ? "pointer"
        : "grab";
    return;
  }
  const next = { x: e.clientX, y: e.clientY };
  if (contacts.size === 2) {
    const before = pair();
    contacts.set(e.pointerId, next);
    const after = pair();
    if (usesOrbit(mode))
      space?.zoom(after.span / before.span, after.x, after.y);
    else zoom(after.span / before.span);
    return;
  }
  const dx = next.x - previous.x,
    dy = next.y - previous.y;
  if (!gesturing && Math.hypot(dx, dy) < (e.pointerType === "touch" ? 7 : 4))
    return;
  gesturing = true;
  if (!isSpace(mode)) map.drag(true);
  if (usesOrbit(mode))
    space?.orbit.drag(dx, dy, previous.x, previous.y, mode === "fusion");
  else move(dx, dy);
  contacts.set(e.pointerId, next);
};
function release(e: PointerEvent) {
  if (!contacts.delete(e.pointerId)) return;
  if (!gesturing && e.type === "pointerup") {
    const f = (isSpace(mode) ? space : map)?.hit(e.clientX, e.clientY);
    if (f) select(f);
    else if (isSpace(mode) && !open) {
      open = true;
      card();
    }
  }
  if (!contacts.size) {
    gesturing = false;
    if (!isSpace(mode)) map.drag(false);
  }
}
surface.onpointerup =
  surface.onpointercancel =
  surface.onlostpointercapture =
    release;
surface.onwheel = (e) => {
  e.preventDefault();
  if (usesOrbit(mode)) {
    const pixels =
      e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerHeight : 1);
    space?.zoom(
      Math.exp(-Math.max(-0.28, Math.min(0.28, pixels * 0.0016))),
      e.clientX,
      e.clientY,
    );
    return;
  }
  zoom(Math.exp(-Math.sign(e.deltaY) * 0.11));
};
window.onkeydown = (e) => {
  if (e.target === search) return;
  if (e.key === "/") {
    e.preventDefault();
    search.focus();
    return;
  }
  if (e.target === timeline || e.target === tilt) return;
  const arrows: Record<string, [number, number]> = {
    ArrowRight: [-24, 0],
    ArrowLeft: [24, 0],
    ArrowUp: [0, 24],
    ArrowDown: [0, -24],
  };
  if (arrows[e.key]) {
    e.preventDefault();
    move(...arrows[e.key]);
  }
  if (e.key === "+" || e.key === "=") zoom(1.2);
  if (e.key === "-") zoom(1 / 1.2);
  if (e.key === " " && e.target === document.body) {
    e.preventDefault();
    $("#play").click();
  }
};
const hint = document.createElement("div");
hint.id = "hint";
document.body.append(hint);
hint.innerHTML =
  icon(Move3d) +
  (navigator.maxTouchPoints
    ? "Drag to rotate · Pinch to zoom"
    : "Drag or use arrow keys · Scroll to zoom") +
  " <span></span>";
const controls = document.createElement("div");
controls.id = "orbit-controls";
controls.className = "panel";
controls.innerHTML = `<button id="north" title="Return to overhead view" aria-label="North up. Return to overhead view"><svg viewBox="0 0 32 32" width="34" height="34" aria-hidden="true"><circle cx="16" cy="16" r="15" stroke="var(--line)" fill="none"/><text x="16" y="10" font-size="8" text-anchor="middle" fill="currentColor">N</text><path d="M16 12 22 25 16 22 10 25Z" fill="currentColor"/></svg></button>
 <span>Tilt</span><input id="tilt" aria-label="Camera tilt" type="range" min="0" max="70" value="0"><output for="tilt">0°</output>
 <button id="frame-route" title="Frame route">${icon(Scan)}Frame route</button><small>Height ×60</small>`;
document.body.append(controls);
const tilt = $("#tilt") as HTMLInputElement;
const readout = controls.querySelector("output")!;
function showTilt(deg: number) {
  const value = String(Math.round(deg));
  if (readout.value === value + "°") return;
  tilt.value = value;
  readout.value = value + "°";
  tilt.style.setProperty("--p", Number(value) / 0.7 + "%");
}
function frameRoute() {
  space?.orbit.frame(
    chosen,
    !matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
}
tilt.oninput = () => {
  space?.orbit.tilt(tilt.valueAsNumber);
  showTilt(tilt.valueAsNumber);
};
$("#north").onclick = () => space?.orbit.tilt(0);
$("#frame-route").onclick = frameRoute;
function resize() {
  search.placeholder = compact.matches
    ? "Search"
    : "Search flights or airports";
  map.resize();
  space?.resize();
}
compact.onchange = () => {
  collapsed = compact.matches;
  card();
  resize();
};
window.onresize = resize;
window.onhashchange = page;
resize();
toggle();
void page();
let last = performance.now(),
  lastUI = -1;
function frame(now: number) {
  requestAnimationFrame(frame);
  if (now - last < (isSpace(mode) ? 30 : 55)) return;
  if (playing) t = (t + Math.min(1, (now - last) / 1000) * speed) % 86400;
  last = now;
  if (Math.floor(t) !== lastUI) {
    lastUI = Math.floor(t);
    update();
  }
  if (isSpace(mode)) {
    const angle = space?.render(t, chosen);
    if (usesOrbit(mode) && angle !== undefined) showTilt(angle);
  } else map.draw(t, open ? chosen : undefined);
}
requestAnimationFrame(frame);
