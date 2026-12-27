// The Vitest environment of tests of reactivity: Node, but with the modules
// compiled as for the browser. Svelte's server build, which Vitest uses
// otherwise, computes a $derived again on every read, so a test could not
// tell when it is due.
import type { Environment } from "vitest/runtime";

export default {
  name: "client-build",
  viteEnvironment: "client",
  setup: () => ({ teardown() {} }),
} satisfies Environment;
