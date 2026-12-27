import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  plugins: [svelte()],
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/overhead-usage.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "reactivity",
          include: ["tests/overhead-usage.test.ts"],
          environment: "./tests/client-build.ts",
        },
      },
    ],
  },
  server: {
    // ?source=live talks to /api/v1 on the same origin; in dev, that is the
    // Rust server on its default address.
    proxy: { "/api": "http://127.0.0.1:8080" },
    // ?source=mock-live imports the contract fixtures.
    fs: { allow: [".", "../contracts"] },
  },
});
