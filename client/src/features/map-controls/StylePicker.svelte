<script lang="ts">
  import { Layers, ChevronDown, Moon } from "@lucide/svelte";
  import { styles, type Style } from "../../rendering/themes/styles.ts";
  import type { Explorer } from "../../state/explorer.svelte";
  let { app }: { app: Explorer } = $props();
  let expanded = $state(false);
  let toggle: HTMLButtonElement, picker: HTMLDivElement;
  function escape(e: KeyboardEvent) {
    if (e.key === "Escape" && expanded) {
      e.stopPropagation();
      expanded = false;
      toggle.focus();
    }
  }
</script>

<svelte:window
  onpointerdown={(e) => {
    if (!picker.contains(e.target as Node)) expanded = false;
  }}
/>
<div id="style-picker" class="panel" bind:this={picker}>
  <button
    id="style-toggle"
    title="Map style"
    aria-controls="style-choices"
    aria-expanded={expanded}
    bind:this={toggle}
    onclick={() => (expanded = !expanded)}
    onkeydown={escape}
  >
    <Layers size={18} /><span>{styles[app.style]}</span><ChevronDown
      size={18}
    />
  </button>
  <div id="style-choices" hidden={!expanded}>
    {#each Object.entries(styles) as [value, name]}
      <button
        data-style={value}
        aria-pressed={value === app.style}
        onkeydown={escape}
        onclick={() => {
          app.style = value as Style;
          expanded = false;
          toggle.focus();
        }}
      >
        <span></span>{name}
      </button>
    {/each}
    <button
      id="night-toggle"
      title="Shade the night side of the globe"
      aria-pressed={app.night}
      onkeydown={escape}
      onclick={() => (app.night = !app.night)}
    >
      <Moon size={18} aria-hidden="true" />Day / night
    </button>
  </div>
</div>

<style>
  #style-choices {
    border-top: 1px solid var(--line);
    padding-top: 4px;
    margin-top: 4px;
  }
  #style-choices span {
    border-radius: 50%;
    width: 24px;
    height: 24px;
    background: center/cover url("/night.jpg");
    box-shadow:
      inset -4px -4px 8px #0009,
      0 0 0 1px var(--line);
  }
  #style-choices [data-style="blue-hour"] span {
    background-image:
      linear-gradient(135deg, #339bff9c, #092aa04a), url("/night.jpg");
  }
  #style-choices [data-style="altitude"] span {
    background-color: #50738c;
    background-image: url("/terrain.png");
    background-blend-mode: screen;
  }
  #night-toggle {
    border-top: 1px solid var(--line);
    border-radius: 0;
  }
  #night-toggle :global(svg) {
    width: 24px;
  }
  #style-choices button[aria-pressed="true"] {
    background: #90cfff14;
    color: var(--accent);
  }
  #style-choices button[aria-pressed="true"]:after {
    content: "✓";
    margin-left: auto;
  }
</style>
