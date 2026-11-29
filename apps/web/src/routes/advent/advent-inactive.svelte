<script lang="ts">
  import Button from '$lib/ui/button.svelte'
  import Card from '$lib/ui/card.svelte'
</script>

<advent-inactive>
  <Card title="Advent of Cyber">
    <p>The Advent of Cyber is not running right now.</p>
    <Button href="/challenges">Go to challenges</Button>
  </Card>
</advent-inactive>

<style>
  advent-inactive {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;

    :global(ui-card) {
      inline-size: 100%;
      max-inline-size: 28rem;
    }
  }
</style>
