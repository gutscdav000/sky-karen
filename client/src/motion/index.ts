// Motion model for live aircraft: pure TypeScript, no three.js and no DOM.
export {
  DEFAULT_MOTION_CONFIG,
  MOTION_CONFIG_KEYS,
  drawDelayS,
  motionConfig,
  type MotionConfig,
} from "./config.ts";
export { ClockOffset } from "./clock.ts";
export {
  MOTION_PHASES,
  MotionFrame,
  MotionModel,
  usableSample,
  type DrawPose,
  type DrawState,
  type MotionPhase,
  type MotionSample,
} from "./model.ts";
export {
  EARTH_RADIUS_M,
  angularDistance,
  fromLatLon,
  toLatLon,
  type Vec3,
} from "./geo.ts";
export { MOTION_ALIASES, motionKey, parseMotionOverrides } from "./params.ts";
export {
  CHASE_MAX_STEP_S,
  ChaseSmoother,
  type ChaseConfig,
  type ChasePose,
  type ChaseTarget,
} from "./chase.ts";
