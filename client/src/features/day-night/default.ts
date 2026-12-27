/** What the browser says about the device; Safari has no `deviceMemory`. */
export interface Device {
  hardwareConcurrency?: number;
  /** GiB, rounded by the browser. */
  deviceMemory?: number;
}

/**
 * Whether the day/night shading starts on: not on a low-end device (4 GiB of
 * memory or less, or fewer than 4 cores). `?night=1` and `?night=0` override it.
 */
export function nightDefault(device: Device, search: string): boolean {
  const asked = new URLSearchParams(search).get("night");
  if (asked === "1" || asked === "0") return asked === "1";
  return (
    (device.deviceMemory ?? Infinity) > 4 &&
    (device.hardwareConcurrency ?? Infinity) >= 4
  );
}
