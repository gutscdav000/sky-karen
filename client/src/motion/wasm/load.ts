// Fetches the kernel that `npm run wasm` built. Only the motion worker
// imports this file, so only `?motion=wasm` downloads the module.
import kernelUrl from "./motion_kernel.wasm?url";
import { instantiateKernel, type MotionKernel } from "./kernel.ts";

export async function loadMotionKernel(): Promise<MotionKernel> {
  const res = await fetch(kernelUrl);
  if (!res.ok) throw new Error(`motion kernel: HTTP ${res.status}`);
  return instantiateKernel(await res.arrayBuffer());
}
