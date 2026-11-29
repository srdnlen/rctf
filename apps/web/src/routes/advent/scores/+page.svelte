<script lang="ts">
  import ScoresPage from '../../scores/scores-page.svelte'
  import AdventScoresBanner from '../advent-scores-banner.svelte'
</script>

<advent-scores>
  <AdventScoresBanner />
  <ScoresPage />
</advent-scores>

<style>
  advent-scores {
    /* the banner shares the viewport with the full-height scoreboard */
    --advent-banner-height: 2.5rem;
    --header-height: calc(
      var(--advent-nav-height) + var(--advent-sky-height) +
        var(--advent-banner-height)
    );
    display: flex;
    flex: 1;
    flex-direction: column;
    min-block-size: 0;
  }
</style>
