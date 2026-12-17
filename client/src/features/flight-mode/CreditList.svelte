<script lang="ts">
  import type { Credit } from "./view.ts";
  let { list }: { list: readonly Credit[] } = $props();
</script>

<!-- Svelte trims template whitespace next to blocks, so every space here is
  an explicit string: `OpenSky Network · ADSB.lol (ODbL)`. -->
{#each list as c, i}{#if i > 0}{" · "}{/if}{#if c.href}<a
      href={c.href}
      target="_blank"
      rel="noreferrer">{c.name}</a
    >{:else}{c.name}{/if}{#if c.license}{" ("}<a
      href={c.license.href}
      target="_blank"
      rel="noreferrer">{c.license.name}</a
    >{")"}{/if}{/each}
