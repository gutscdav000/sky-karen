import * as T from "three";

export function fleetView(path: string) {
  switch (path.replace(/\/$/, "")) {
    case "/fleet/classic":
      return "classic";
    case "/fleet/lights":
      return "lights";
    case "/fleet/flow":
      return "flow";
    default:
      return "jets";
  }
}
export type FleetView = ReturnType<typeof fleetView>;

// A single shared airframe. Local +Y is forward and +Z is dorsal.
export function jetGeometry(detailed = false) {
  type Point = [number, number, number];
  const vertices: number[] = [],
    colors: number[] = [];
  function face(color: number, a: Point, b: Point, c: Point) {
    vertices.push(...a, ...b, ...c);
    const rgb = new T.Color(color).toArray();
    colors.push(...rgb, ...rgb, ...rgb);
  }
  const pearl = 0xf2faff,
    silver = 0x9bbbd5,
    blue = 0x29cfff;
  const nose: Point = [0, 0.52, 0],
    tail: Point = [0, -0.48, 0.02];
  for (const s of [-1, 1]) {
    const front: Point = [s * 0.065, 0.29, 0],
      rear: Point = [s * 0.046, -0.32, 0];
    for (const h of [-1, 1]) {
      const a: Point = [0, 0.29, h * 0.07],
        b: Point = [0, -0.32, h * 0.05];
      const paint = h > 0 ? pearl : silver;
      face(h > 0 ? 0x548cb0 : silver, nose, front, a);
      face(paint, a, front, rear);
      face(paint, rear, b, a);
      face(paint, b, rear, tail);
    }
    if (detailed) {
      // Faceted nacelles under each wing, with dark intake and silver cowling.
      const rim = (angle: number, y: number): Point => [
        s * 0.19 + 0.041 * Math.cos(angle),
        y,
        -0.028 + 0.041 * Math.sin(angle),
      ];
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4,
          b = ((i + 1) * Math.PI) / 4;
        face(0x193047, [s * 0.19, 0.145, -0.028], rim(a, 0.145), rim(b, 0.145));
        face(silver, rim(a, 0.145), rim(b, 0.145), rim(a, -0.012));
        face(silver, rim(b, 0.145), rim(b, -0.012), rim(a, -0.012));
      }
    }
    for (const [y, span, chord] of [
      [0.16, 0.48, 0.21],
      [-0.29, 0.19, 0.1],
    ]) {
      const tip: Point = [s * span, y - span * 0.56, 0.036];
      const edge: Point = [s * span, tip[1] - 0.055, 0.036];
      const root: Point = [0, y, 0];
      face(pearl, root, tip, edge);
      face(silver, root, edge, [0, y - chord, 0]);
      face(blue, tip, edge, [s * span, edge[1], 0.096]);
    }
  }
  face(blue, [0, -0.25, 0.03], tail, [0, -0.46, 0.21]);
  const geometry = new T.BufferGeometry();
  geometry.setAttribute("position", new T.Float32BufferAttribute(vertices, 3));
  geometry.setAttribute("color", new T.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  return geometry;
}

export function lightTexture(flow: boolean) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext("2d")!;
  const y = flow ? 16 : 64;
  if (flow) {
    const trail = ctx.createLinearGradient(0, y, 0, 128);
    trail.addColorStop(0, "#ffffffed");
    trail.addColorStop(0.42, "#ffffff75");
    trail.addColorStop(1, "#ffffff00");
    ctx.fillStyle = trail;
    ctx.beginPath();
    ctx.moveTo(57, y);
    ctx.lineTo(71, y);
    ctx.lineTo(64, 128);
    ctx.fill();
  }
  const glow = ctx.createRadialGradient(64, y, 0, 64, y, flow ? 16 : 64);
  for (const [stop, alpha] of [
    [0, 1],
    [0.18, 1],
    [0.28, 0.62],
    [0.48, 0.18],
    [1, 0],
  ]) {
    glow.addColorStop(stop, `rgba(255,255,255,${alpha})`);
  }
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, 128, 128);
  return new T.CanvasTexture(canvas);
}
