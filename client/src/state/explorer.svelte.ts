import { coord, flights, start, advance, type Flight } from "../data.ts";
import type { Style } from "../rendering/themes/styles.ts";
import type { Scene } from "../rendering/scene.ts";
export class Explorer {
  selected = $state.raw<Flight>(flights[0]);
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
  tick(elapsed: number) {
    if (this.playing) this.time = advance(this.time, elapsed, this.speed);
    this.second = Math.floor(this.time);
    return this.time;
  }
  seek(t: number) {
    this.second = this.time = t;
  }
  local = $state(false);
  previewTampa() {
    // The simulated arrival crosses the airport in seconds. Start on both aircraft.
    this.playing = false;
    this.seek(start);
    this.airport("TPA");
  }
  airport(code: string) {
    if (this.chasing) this.chase(false);
    this.collapsed = this.compact;
    if (this.selected.from !== code && this.selected.to !== code) {
      const arrival = flights.find((f) => f.to === code);
      if (arrival) this.select(arrival, true);
    }
    this.scene?.orbit.focus(coord(code));
  }
  select(f?: Flight, keepView = false) {
    this.open = true;
    if (!f) return;
    this.collapsed = this.compact;
    this.selected = f;
    if (this.chasing) this.scene?.orbit.frame(f, false);
    else if (!keepView) this.frameRoute();
  }
  chase(active: boolean) {
    this.chasing = active;
    this.scene?.reset(active, this.selected);
  }
  frameRoute() {
    if (this.chasing) this.chase(false);
    this.scene?.orbit.frame(
      this.selected,
      !matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
  }
}
