import "@fontsource-variable/manrope";
import "@fontsource/ibm-plex-mono/400.css";
import "./styles/tokens.css";
import "./styles/global.css";
import { mount } from "svelte";
import App from "./App.svelte";
import { loadTracing, tracingWanted } from "./telemetry/index.ts";

// With ?trace=1 the SDK loads before the app starts, so the first poll is
// traced too. Without it nothing loads and nothing waits.
const tracing = tracingWanted(location.search)
  ? await loadTracing()
  : undefined;
mount(App, { target: document.body, props: { tracing } });
