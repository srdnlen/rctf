<script lang="ts">
  import { CompetitionMode, type Challenge } from '@rctf/types'
  import { useQueryClient } from '@tanstack/svelte-query'
  import logoDark from '$lib/assets/advent/logo-dark.svg'
  import logoLight from '$lib/assets/advent/logo-light.svg'
  import { useClientConfig } from '$lib/query/config'
  import { modeKey, queryKeys } from '$lib/query/keys'
  import {
    buildDoors,
    formatCountdown,
    nextReleaseTime,
  } from './calendar-logic'

  interface Props {
    challenges: Challenge[]
    solvedIds: ReadonlySet<string>
    bloodIds: { gold: Set<string>; silver: Set<string>; bronze: Set<string> }
    selectedId: string | null
    onSelect: (challenge: Challenge) => void
    deepLinkTarget: string | null
  }

  let { challenges, solvedIds, bloodIds, selectedId, onSelect }: Props =
    $props()

  const queryClient = useQueryClient()
  const configQuery = useClientConfig()
  const releaseTimes = $derived(
    configQuery.data?.modes.advent.releaseTimes ?? []
  )

  let now = $state(Date.now())
  $effect(() => {
    const interval = setInterval(() => (now = Date.now()), 1000)
    return () => clearInterval(interval)
  })

  // open the next door as soon as its countdown ends, without waiting for the 30s refetch
  const upcoming = $derived(nextReleaseTime(releaseTimes, now))
  $effect(() => {
    if (upcoming === null) return
    const timeout = setTimeout(
      () => {
        queryClient.invalidateQueries({
          queryKey: modeKey(CompetitionMode.ADVENT, queryKeys.challenges),
        })
      },
      Math.max(0, upcoming - Date.now()) + 1000
    )
    return () => clearTimeout(timeout)
  })

  const doors = $derived(buildDoors(challenges, releaseTimes, now))
  const solvedCount = $derived(
    doors.filter(door => door.challenge && solvedIds.has(door.challenge.id))
      .length
  )

  const countdown = (releaseTime: number) => formatCountdown(releaseTime - now)

  const bloodTier = (id: string) =>
    bloodIds.gold.has(id)
      ? 'gold'
      : bloodIds.silver.has(id)
        ? 'silver'
        : bloodIds.bronze.has(id)
          ? 'bronze'
          : undefined
</script>

<advent-calendar-pane>
  <advent-calendar-header>
    <h2>
      <span data-theme-visible="light"
        ><img src={logoLight} alt="Advent of Cyber" /></span
      >
      <span data-theme-visible="dark"
        ><img src={logoDark} alt="Advent of Cyber" /></span
      >
    </h2>
    <advent-progress>
      <span>{solvedCount} of {doors.length} gifts unwrapped</span>
      <progress-ribbon
        style:--progress="{(solvedCount / Math.max(doors.length, 1)) * 100}%"
      ></progress-ribbon>
    </advent-progress>
  </advent-calendar-header>

  <advent-calendar role="list">
    {#each doors as door (door.day)}
      {@const challenge = door.challenge}
      {@const solved = challenge ? solvedIds.has(challenge.id) : false}
      {@const blood = challenge ? bloodTier(challenge.id) : undefined}
      <advent-door
        role="listitem"
        data-state={door.state}
        data-solved={solved ? '' : undefined}
        data-blood={blood}
        data-selected={challenge && challenge.id === selectedId
          ? ''
          : undefined}
      >
        {#if challenge}
          <button
            id="chall-{challenge.id}"
            type="button"
            onclick={() => onSelect(challenge)}
            aria-label="Day {door.day}: {challenge.name}{solved
              ? ', solved'
              : ''}{blood ? `, ${blood} blood` : ''}"
          >
            <advent-door-number>{door.day}</advent-door-number>
            <advent-door-title>{challenge.name}</advent-door-title>
            <advent-door-meta>{challenge.points} pts</advent-door-meta>
          </button>
        {:else}
          <door-closed>
            <advent-door-number>{door.day}</advent-door-number>
            <advent-countdown
              >{door.state === 'locked'
                ? countdown(door.releaseTime)
                : 'Coming soon'}</advent-countdown
            >
          </door-closed>
        {/if}
      </advent-door>
    {/each}
  </advent-calendar>
</advent-calendar-pane>

<style>
  advent-calendar-pane {
    container: advent-pane / inline-size;
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: var(--space-s);
    min-block-size: 0;
    padding: var(--space-s);
    overflow: auto;
  }

  advent-calendar-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-xs);

    h2 img {
      display: block;
      block-size: 2.75rem;
      inline-size: auto;
    }
  }

  advent-progress {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    min-inline-size: 9rem;
    font-size: var(--step--1);
    color: var(--foreground-l3);
    text-align: end;
  }

  /* a gold ribbon that fills as gifts are unwrapped */
  progress-ribbon {
    display: block;
    block-size: 0.375rem;
    border-radius: 999px;
    background:
      linear-gradient(var(--advent-gold), var(--advent-gold)) 0 0 /
        var(--progress) 100% no-repeat,
      color-mix(in oklab, var(--advent-gold) 18%, var(--background-l3));
  }

  /* columns follow the pane, which the splitter can make narrow */
  advent-calendar {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    grid-auto-rows: minmax(6rem, auto);
    gap: var(--space-xs);

    @container advent-pane (width >= 26rem) {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }

    @container advent-pane (width >= 34rem) {
      grid-template-columns: repeat(5, minmax(0, 1fr));
    }
  }

  /* Every door is a wrapped gift: locked ones are tied with a silver ribbon,
     open ones are red with a gold bow, solved ones are unwrapped. */
  advent-door {
    --paper: #1f4d3a;
    --paper-alt: #235740;
    --ribbon: #d7e6ec;
    --ink: #eef5f1;

    position: relative;
    display: flex;
    min-inline-size: 0;
    color: var(--ink);
    border-radius: var(--radius-lg);
    background: repeating-linear-gradient(
      135deg,
      var(--paper) 0 0.6rem,
      var(--paper-alt) 0.6rem 1.2rem
    );
    box-shadow: 0 1px 0 rgb(0 0 0 / 0.25);
    overflow: hidden;

    &[data-state='locked'] {
      background:
        linear-gradient(
          90deg,
          transparent calc(50% - 0.3rem),
          var(--ribbon) 0 calc(50% + 0.3rem),
          transparent 0
        ),
        linear-gradient(
          transparent calc(50% - 0.3rem),
          var(--ribbon) 0 calc(50% + 0.3rem),
          transparent 0
        ),
        repeating-linear-gradient(
          135deg,
          var(--paper) 0 0.6rem,
          var(--paper-alt) 0.6rem 1.2rem
        );
    }

    &[data-state='pending'] {
      background: none;
      color: var(--foreground-l3);
      outline: 2px dashed var(--border);
      outline-offset: -2px;
      box-shadow: none;
    }

    &[data-state='open'] {
      --paper: #a8262f;
      --paper-alt: #b22e37;
      --ribbon: #e3b04b;
      --ink: #fff7f2;

      background:
        linear-gradient(
          225deg,
          transparent 1.6rem,
          var(--ribbon) 1.6rem 2.2rem,
          transparent 2.2rem
        ),
        repeating-linear-gradient(
          135deg,
          var(--paper) 0 0.6rem,
          var(--paper-alt) 0.6rem 1.2rem
        );
      transition: transform 160ms ease;

      &::after {
        content: '';
        position: absolute;
        inset-block-start: 0.15rem;
        inset-inline-end: 0.1rem;
        inline-size: 1.9rem;
        block-size: 1.3rem;
        background: url('../../lib/assets/advent/bow.svg') center / contain
          no-repeat;
        rotate: 45deg;
        pointer-events: none;
      }

      &:hover {
        transform: translateY(-2px) rotate(-0.6deg);
      }
    }

    &[data-solved] {
      --paper: light-dark(#f3f7f4, #dfe9e3);
      --paper-alt: light-dark(#eaf1ec, #d6e2db);
      --ink: #1f4d3a;

      background: repeating-linear-gradient(
        135deg,
        var(--paper) 0 0.6rem,
        var(--paper-alt) 0.6rem 1.2rem
      );

      &::after {
        inset: auto 0.35rem 0.35rem auto;
        inline-size: 1.6rem;
        block-size: 1.6rem;
        background: var(--star, var(--advent-gold));
        mask: url('../../lib/assets/advent/star.svg') center / contain no-repeat;
        rotate: 12deg;
      }
    }

    /* blood solves tint the star; the gold star is the default */
    &[data-blood='silver'] {
      --star: #c3ccd4;
    }

    &[data-blood='bronze'] {
      --star: #c98a5b;
    }

    &[data-blood] {
      box-shadow: 0 0 0 2px var(--star, var(--advent-gold));
    }

    &[data-selected] {
      outline: 3px solid var(--advent-gold);
      outline-offset: 2px;
    }

    @media (prefers-reduced-motion: reduce) {
      transition: none;

      &[data-state='open']:hover {
        transform: none;
      }
    }

    button,
    door-closed {
      position: relative;
      display: flex;
      flex: 1;
      flex-direction: column;
      gap: 0.125rem;
      min-inline-size: 0;
      padding: var(--space-2xs);
      color: inherit;
      text-align: start;
    }

    button {
      cursor: pointer;

      &:focus-visible {
        outline: 3px solid var(--advent-gold);
        outline-offset: -3px;
      }
    }

    door-closed {
      align-items: center;
      justify-content: center;
    }
  }

  advent-door-number {
    font-size: var(--step-2);
    font-weight: 800;
    line-height: 1;
    font-variant-numeric: tabular-nums;
  }

  /* on a locked gift the day sits on the ribbon knot, like a seal */
  door-closed advent-door-number {
    display: grid;
    place-items: center;
    inline-size: 2.4rem;
    block-size: 2.4rem;
    font-size: var(--step-1);
    color: #1f4d3a;
    background: #fbf7ee;
    border: 2px solid var(--ribbon);
    border-radius: 50%;
    box-shadow: 0 2px 4px rgb(0 0 0 / 0.3);
  }

  advent-door[data-state='pending'] advent-door-number {
    color: var(--foreground-l2);
    background: var(--background-l2);
    border-color: var(--border);
    box-shadow: none;
  }

  advent-door-title,
  advent-door-meta {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  advent-door-title {
    margin-block-start: auto;
    padding-inline-end: 0.75rem;
    font-weight: 600;
  }

  advent-door-meta {
    font-size: var(--step--1);
    opacity: 0.8;
  }

  advent-countdown {
    position: absolute;
    inset-inline: 0.25rem;
    inset-block-end: 0.3rem;
    padding: 0.05rem 0.25rem;
    font-family: var(--font-mono);
    font-size: var(--step--2);
    text-align: center;
    white-space: nowrap;
    background: rgb(10 30 22 / 0.55);
    border-radius: var(--radius-sm);
  }

  advent-door[data-state='pending'] advent-countdown {
    background: none;
  }
</style>
