<script lang="ts">
  import '../../styles/advent.css'
  import { CompetitionMode } from '@rctf/types'
  import adventFavicon from '$lib/assets/advent/favicon.svg'
  import { setCompetitionMode } from '$lib/utils/competition-mode'
  import type { Snippet } from 'svelte'

  let { children }: { children: Snippet } = $props()

  setCompetitionMode(CompetitionMode.ADVENT)
</script>

<svelte:head>
  <link rel="icon" href={adventFavicon} />
</svelte:head>

<advent-skin data-skin="advent">
  <advent-snow aria-hidden="true"></advent-snow>
  <advent-sky aria-hidden="true">
    <advent-sleigh></advent-sleigh>
  </advent-sky>
  {@render children()}
</advent-skin>

<style>
  advent-skin {
    position: relative;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-block-size: 0;
  }
</style>
