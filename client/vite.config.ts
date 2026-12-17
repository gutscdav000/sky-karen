import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  plugins: [svelte()],
  server: {
    // ?source=live talks to /api/v1 on the same origin; in dev, that is the
    // Rust server on its default address.
    proxy: { "/api": "http://127.0.0.1:8080" },
    // ?source=mock-live imports the contract fixtures.
    fs: { allow: [".", "../contracts"] },
  },
});
