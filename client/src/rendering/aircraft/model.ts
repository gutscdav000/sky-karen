import * as T from "three";
export function aircraft(trim: T.MeshStandardMaterial) {
  const plane = new T.Group();
  const paint = new T.MeshStandardMaterial({ color: 0xf5fbff });
  function pod(
    x: number,
    y: number,
    z: number,
    a: number,
    b: number,
    c: number,
    mat = paint,
  ) {
    const body = new T.Mesh(new T.SphereGeometry(1, 24, 16), mat);
    body.position.set(x, y, z);
    body.scale.set(a, b, c);
    plane.add(body);
  }
  pod(0, 0, 0, 0.103, 0.11, 1);
  pod(0, 0.041, 0.838, 0.067, 0.038, 0.078, trim);
  for (const side of [-1, 1]) {
    for (const [span, z, width] of [
      [0.91, 0.22, 0.32],
      [0.36, -0.63, 0.17],
    ]) {
      const shape = new T.Shape();
      shape.moveTo(0, z);
      shape.lineTo(side * span, z - span * 0.56);
      shape.lineTo(side * span, z - span * 0.56 - width * 0.26);
      shape.lineTo(0, z - width);
      const wing = new T.Mesh(
        new T.ExtrudeGeometry(shape, { depth: 0.018, bevelEnabled: false }),
        paint,
      );
      wing.rotation.x = Math.PI / 2;
      plane.add(wing);
    }
    pod(side * 0.34, -0.071, 0.035, 0.062, 0.063, 0.16, trim);
    pod(
      side * 0.34,
      -0.071,
      0.16,
      0.05,
      0.05,
      0.023,
      new T.MeshStandardMaterial({ color: 0x18283a }),
    );
  }
  const fin = new T.Shape();
  fin.moveTo(-0.55, 0);
  fin.lineTo(-0.87, 0.34);
  fin.lineTo(-0.98, 0.34);
  fin.lineTo(-0.89, 0);
  const tail = new T.Mesh(
    new T.ExtrudeGeometry(fin, { depth: 0.02, bevelEnabled: false }),
    trim,
  );
  tail.rotation.y = -Math.PI / 2;
  tail.position.x = 0.01;
  plane.add(tail);
  return plane;
}
