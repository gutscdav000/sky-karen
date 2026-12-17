import {
  start,
  advance,
  flightTrack,
  type Airport,
  type Flight,
  type FlightSource,
} from "../data.ts";
import type { Style } from "../rendering/themes/styles.ts";
import type { Scene } from "../rendering/scene.ts";
export class Explorer {
  readonly source: FlightSource;
  flights = $state.raw<readonly Flight[]>([]);
  selected = $state.raw<Flight>(null!);
  style = $state<Style>("blue-hour");
  playing = $state(!matchMedia("(prefers-reduced-motion: reduce)").matches);
  speed = $state(1);
  second = $state(start);
  private time = start;
  compact = $state(matchMedia("(max-width:759px), (max-height:550px)").matches);
  collapsed = $state(this.compact);
  open = $state(true);
  chasing = $state(false);
  tilt = $state(0);
  scene = $state.raw<Scene>();
  constructor(source: FlightSource) {
    this.source = source;
    this.flights = source.flights();
    this.selected = this.flights[0];
  }
  /** Follow source updates until the returned function is called. */
  connect() {
    return this.source.subscribe(() => {
      this.flights = this.source.flights();
    });
  }
  /** The playback time, in seconds of the source's clock. */
  get now() {
    return this.time;
  }
  tick(elapsed: number) {
    if (this.playing) {
      const speed = this.source.capabilities.speed ? this.speed : 1;
      this.time = advance(this.time, elapsed, speed);
    }
    this.second = Math.floor(this.time);
    return this.time;
  }
  seek(t: number) {
    if (!this.source.capabilities.seek) return;
    this.second = this.time = t;
  }
  local = $state(false);
  previewTampa() {
    // The simulated arrival crosses the airport in seconds. Start on both aircraft.
    this.playing = false;
    this.seek(start);
    const tampa = this.flights
      .flatMap((f) => (f.route ? [f.route.from, f.route.to] : []))
      .find((a) => a.code === "TPA");
    if (tampa) this.airport(tampa);
  }
  airport(port: Airport) {
    if (this.chasing) this.chase(false);
    this.collapsed = this.compact;
    const route = this.selected.route;
    if (route?.from.code !== port.code && route?.to.code !== port.code) {
      const arrival = this.flights.find((f) => f.route?.to.code === port.code);
      if (arrival) this.select(arrival, true);
    }
    this.scene?.orbit.focus(port.point);
  }
  select(f?: Flight, keepView = false) {
    this.open = true;
    if (!f) return;
    this.collapsed = this.compact;
    this.selected = f;
    if (this.chasing) this.scene?.orbit.frame(flightTrack(f, this.time), false);
    else if (!keepView) this.frameRoute();
  }
  chase(active: boolean) {
    this.chasing = active;
    this.scene?.reset(active, this.selected, this.time);
  }
  frameRoute() {
    if (this.chasing) this.chase(false);
    this.scene?.orbit.frame(
      flightTrack(this.selected, this.time),
      !matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
  }
}
