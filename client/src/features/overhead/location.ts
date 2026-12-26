// The browser's location, as a gate for "What just flew over me?" (F-17). It
// asks for permission once, never repeatedly, and keeps the location in
// memory only: nothing here stores it or sends it anywhere.
import { MAX_ACCURACY_M, type Fix } from "./nearby.ts";

/** The browser parts it needs; any of them can be missing. */
export interface LocationPorts {
  geolocation?: Pick<Geolocation, "watchPosition" | "clearWatch">;
  permissions?: Pick<Permissions, "query">;
  storage?: Pick<Storage, "getItem" | "setItem">;
}

/**
 * Remembers across visits whether the permission was asked for: `asked`
 * (refused, dismissed or never answered) or `granted`. Never the location.
 */
const MEMORY_KEY = "skykaren.location-permission";

export function browserLocation(): LocationPorts {
  let storage: Storage | undefined;
  try {
    storage = localStorage;
  } catch {
    // Storage is blocked.
  }
  return {
    geolocation: navigator.geolocation,
    permissions: navigator.permissions,
    storage,
  };
}

function toFix({ coords }: GeolocationPosition): Fix | undefined {
  const { latitude: lat, longitude: lon, accuracy: accuracyM } = coords;
  return Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180 &&
    accuracyM <= MAX_ACCURACY_M
    ? { lat, lon, accuracyM }
    : undefined;
}

/**
 * Calls `onFix` with each valid location, and with undefined when there is
 * none any more: refused, revoked or unavailable. Returns a stop function.
 *
 * With the permission granted it watches at once. While the browser would
 * prompt, it asks only if it never asked before, or if the user allowed it
 * and the browser has forgotten that since (for example "Allow this time").
 * Permission given later in the browser's settings takes effect at once.
 */
export function watchLocation(
  { geolocation, permissions, storage }: LocationPorts,
  onFix: (fix: Fix | undefined) => void,
): () => void {
  if (!geolocation) return () => {};
  const geo = geolocation;
  let stopped = false;
  /** The watch under way. Callbacks of an earlier one are ignored. */
  let watch: { id?: number } | undefined;

  /** False if it cannot be remembered: then a reload would ask again. */
  function remember(answer: "asked" | "granted"): boolean {
    try {
      storage?.setItem(MEMORY_KEY, answer);
      return !!storage;
    } catch {
      return false;
    }
  }
  function mayPrompt(): boolean {
    try {
      return storage?.getItem(MEMORY_KEY) !== "asked" && remember("asked");
    } catch {
      return false;
    }
  }
  function end() {
    const ended = watch;
    watch = undefined;
    if (ended?.id !== undefined) geo.clearWatch(ended.id);
    if (ended) onFix(undefined);
  }
  function start() {
    if (watch) return;
    const mine: { id?: number } = (watch = {});
    let remembered = false;
    mine.id = geo.watchPosition(
      (position) => {
        if (watch !== mine) return;
        if (!remembered) remembered = remember("granted");
        onFix(toFix(position));
      },
      (error) => {
        if (watch !== mine) return;
        if (error.code === 1 /* PERMISSION_DENIED */) {
          remember("asked");
          end();
        } else onFix(undefined); // The watch goes on: it can come back.
      },
      { enableHighAccuracy: false, maximumAge: 60_000 },
    );
  }

  let status: PermissionStatus | undefined;
  const changed = () => (status?.state === "granted" ? start() : end());
  void (async () => {
    try {
      status = await permissions?.query({ name: "geolocation" });
    } catch {
      // The browser cannot tell: treat it as not decided.
    }
    if (stopped) return;
    status?.addEventListener("change", changed);
    const state = status?.state ?? "prompt";
    if (state === "granted" || (state === "prompt" && mayPrompt())) start();
  })();
  return () => {
    stopped = true;
    status?.removeEventListener("change", changed);
    end();
  };
}
