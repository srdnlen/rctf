<script lang="ts">
  import { useClientConfig } from '$lib/query/config'
  import { formatCountdown, nextReleaseTime } from './calendar-logic'

  const configQuery = useClientConfig()
  const releaseTimes = $derived(
    configQuery.data?.modes.advent.releaseTimes ?? []
  )

  let now = $state(Date.now())
  $effect(() => {
    const interval = setInterval(() => (now = Date.now()), 1000)
    return () => clearInterval(interval)
  })

  const openDoors = $derived(releaseTimes.filter(time => time <= now).length)
  const upcoming = $derived(nextReleaseTime(releaseTimes, now))
</script>

{#if configQuery.data?.modes.advent.enabled && releaseTimes.length > 0}
  <advent-scores-banner>
    {#if openDoors > 0}
      <strong>Door {openDoors} is open</strong>
    {/if}
    {#if upcoming !== null}
      <span>
        Door {openDoors + 1} opens in
        <time>{formatCountdown(upcoming - now)}</time>
      </span>
    {:else}
      <span>All {releaseTimes.length} doors are open</span>
    {/if}
  </advent-scores-banner>
{/if}

<style>
  advent-scores-banner {
    display: flex;
    flex-shrink: 0;
    white-space: nowrap;
    align-items: center;
    justify-content: center;
    gap: 0.25rem 1rem;
    block-size: var(--advent-banner-height);
    padding-inline: 1rem;
    color: var(--advent-ink);
    font-size: 0.875rem;
    background: repeating-linear-gradient(
      135deg,
      var(--advent-paper) 0 0.875rem,
      var(--advent-paper-stripe) 0.875rem 1.75rem
    );
    box-shadow: inset 0 -3px 0 var(--advent-ribbon);
  }

  strong {
    color: var(--advent-ribbon);
    font-weight: 600;

    /* keep the banner on one line: its height is part of the page height calc */
    @media (width < 26rem) {
      display: none;
    }
  }

  time {
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
  }
</style>
