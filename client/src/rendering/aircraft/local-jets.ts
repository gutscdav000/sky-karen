import * as T from "three";
import { createFleet } from "./fleet.ts";

/** CSS pixels. Leave room for nearby traffic, then grow toward airport scale. */
export function jetSize(zoom: number) {
  return 30 + 34 * T.MathUtils.smoothstep(zoom, 4, 15);
}

/** MapLibre anchors the jets. An orthographic camera keeps them legible
 * across the screen without applying the map's perspective a second time. */
export function localJets(renderer: T.WebGLRenderer, texture: T.Texture) {
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(0, 1, 1, 0, 0.1, 500);
  camera.position.z = 200;
  const key = new T.DirectionalLight(0xfff6e2, 2.1);
  key.position.set(-3, 4, 5);
  scene.add(key, new T.AmbientLight(0xffffff, 1.55));
  let fleet = createFleet(64, texture, "jets", true);
  scene.add(fleet.mesh);
  const pose = new T.Matrix4();
  const cells = new Set<number>();
  let pitch = 0,
    size = 0;
  return {
    begin(count: number, zoom: number, degrees: number) {
      if (count > fleet.capacity) {
        scene.remove(fleet.mesh);
        fleet.dispose();
        fleet = createFleet(
          Math.max(count, fleet.capacity * 2),
          texture,
          "jets",
          true,
        );
        scene.add(fleet.mesh);
      }
      camera.right = innerWidth;
      camera.top = innerHeight;
      camera.updateProjectionMatrix();
      pitch = T.MathUtils.degToRad(degrees);
      cells.clear();
      fleet.mesh.count = 0;
      size = jetSize(zoom);
      return size;
    },
    add(
      x: number,
      y: number,
      heading: number,
      opacity: number,
      selected: boolean,
    ) {
      const cell = Math.floor(x / size) + 65536 * Math.floor(y / size);
      if (cells.has(cell)) return false;
      cells.add(cell);
      const i = fleet.mesh.count++;
      const scale = selected ? size * 1.25 : size;
      pose
        .makeRotationX(-pitch)
        .multiply(rotation.makeRotationZ(-T.MathUtils.degToRad(heading)));
      pose
        .scale(dimensions.setScalar(scale))
        .setPosition(x, innerHeight - y, selected ? 80 : 0);
      fleet.mesh.setMatrixAt(i, pose);
      fleet.fade(i, opacity);
      return true;
    },
    render() {
      fleet.commit();
      renderer.render(scene, camera);
    },
    dispose() {
      fleet.dispose();
    },
  };
}
const rotation = new T.Matrix4(),
  dimensions = new T.Vector3();
