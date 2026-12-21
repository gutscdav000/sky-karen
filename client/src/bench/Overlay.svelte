<script lang="ts">
  import { tick } from "svelte";
  import type { BenchStatus, PhaseSummary } from "./status.svelte.ts";
  let { status }: { status: BenchStatus } = $props();
  let area = $state<HTMLTextAreaElement>();
  let showText = $state(false);
  let note = $state("");
  const json = $derived(
    status.result ? JSON.stringify(status.result, null, 2) : "",
  );
  const COLUMNS: [string, string][] = [
    ["frames", "frames"],
    ["dropped", "frames.dropped"],
    ["frame p50", "frame.p50_ms"],
    ["frame p95", "frame.p95_ms"],
    ["frame p99", "frame.p99_ms"],
    ["interval p95", "frame.interval.p95_ms"],
    ["model p95", "model.frame.p95_ms"],
    ["convert p95", "convert.p95_ms"],
    ["instances p95", "instances.p95_ms"],
    ["map p95", "map.p95_ms"],
    ["render p95", "render.p95_ms"],
    ["heap MB", "heap.used_mb"],
  ];
  const cell = (p: PhaseSummary, key: string) => p[key] ?? "—";

  /** The clipboard API, else a selected text box (iPhone Safari over http). */
  async function copy() {
    try {
      await navigator.clipboard.writeText(json);
      note = "Copied.";
      return;
    } catch {
      showText = true;
      await tick();
      area?.focus();
      area?.setSelectionRange(0, json.length);
      let copied = false;
      try {
        copied = document.execCommand("copy");
      } catch {
        copied = false;
      }
      note = copied ? "Copied." : "The text is selected: copy it.";
    }
  }
</script>

{#if status.state === "running"}
  <p id="bench-status" role="status">Benchmark · {status.text}</p>
{:else}
  <div id="bench-results" role="dialog" aria-label="Benchmark results">
    {#if status.state === "failed"}
      <p role="alert">Benchmark failed: {status.error}</p>
    {:else if status.result}
      <h2>Benchmark results</h2>
      <p>
        {status.result.build} · {status.result.label || "no label"} · seed {status
          .result.seed} · {status.result.viewport} @{status.result
          .devicePixelRatio}x · times in ms
      </p>
      {#if status.result.hidden}<p role="alert">
          The page was hidden during the run: the numbers are suspect.
        </p>{/if}
      <div class="scroll">
        <table>
          <thead>
            <tr>
              <th>fleet</th>
              <th>phase</th>
              <th>view</th>
              {#each COLUMNS as [name] (name)}<th>{name}</th>{/each}
            </tr>
          </thead>
          <tbody>
            {#each status.result.phases as p (`${p.fleet}-${p.phase}`)}
              <tr>
                <td>{p.fleet}</td>
                <td>{p.phase}</td>
                <td>{cell(p, "view")}</td>
                {#each COLUMNS as [name, key] (name)}<td>
                    {cell(p, key)}
                  </td>{/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <button onclick={copy}>Copy JSON</button>
      <span role="status">{note}</span>
      {#if showText}<textarea bind:this={area} readonly rows="8" value={json}
        ></textarea>{/if}
    {/if}
  </div>
{/if}

<style>
  #bench-status {
    position: fixed;
    z-index: 50;
    left: 50%;
    bottom: 12px;
    transform: translateX(-50%);
    margin: 0;
    padding: 5px 10px;
    border-radius: 6px;
    background: #091426df;
    color: #ffd38a;
    font: 12px var(--mono);
    pointer-events: none;
    white-space: nowrap;
  }
  #bench-results {
    position: fixed;
    z-index: 50;
    inset: 12px;
    overflow: auto;
    padding: 12px;
    border-radius: 8px;
    background: #091426f2;
    font: 12px var(--mono);
  }
  h2 {
    margin: 0 0 6px;
    font-size: 15px;
  }
  .scroll {
    overflow-x: auto;
  }
  table {
    border-collapse: collapse;
  }
  th,
  td {
    padding: 2px 6px;
    text-align: right;
    white-space: nowrap;
    border-bottom: 1px solid #ffffff1f;
  }
  button {
    margin: 10px 8px 0 0;
    padding: 6px 12px;
    border: 1px solid var(--line);
    border-radius: 6px;
    color: var(--accent);
    background: transparent;
    font: inherit;
  }
  textarea {
    display: block;
    width: 100%;
    margin-top: 8px;
    font: 11px var(--mono);
  }
</style>
