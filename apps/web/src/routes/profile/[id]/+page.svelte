<script lang="ts">
  import { page } from '$app/state'
  import { IconQuestion } from '$lib/icons'
  import { useClientConfig } from '$lib/query/config'
  import { PUBLIC_GRAPH_CACHING } from '$lib/query/leaderboard'
  import { useUserById } from '$lib/query/user'
  import Button from '$lib/ui/button.svelte'
  import StatusCard from '$lib/ui/status-card.svelte'
  import ProfileAnalytics from '../analytics/analytics.svelte'
  import ProfileHeader from '../profile-header.svelte'
  import { createProfileMode } from '../profile-mode.svelte'
  import ProfileShell from '../shell.svelte'
  import ProfileSolves from '../solves/solves.svelte'

  const userId = $derived(page.params.id ?? '')
  const userQuery = useUserById(() => userId)
  const configQuery = useClientConfig()

  const user = $derived(userQuery.data)
  const clientConfig = $derived(configQuery.data)
  const ctfName = $derived(clientConfig?.ctfName)

  const profileMode = createProfileMode(
    () => user,
    () => clientConfig,
    () => userId,
    PUBLIC_GRAPH_CACHING
  )

  const tabs = [
    { value: 'challenges', label: 'Challenges' },
    { value: 'analytics', label: 'Analytics' },
  ]

  const status = $derived(
    userQuery.isPending
      ? 'loading'
      : !user || !clientConfig
        ? 'unavailable'
        : 'ready'
  )
</script>

<svelte:head>
  {#if user && ctfName}
    <title>{user.name} | {ctfName}</title>
  {:else if ctfName}
    <title>Profile not found | {ctfName}</title>
  {/if}
</svelte:head>

<ProfileShell {tabs} desktopColumn="analytics" hideTablistOnDesktop {status}>
  {#snippet unavailable()}
    <StatusCard
      icon={IconQuestion}
      title="Profile not found"
      subtitle={userQuery.error?.message ??
        'The requested profile could not be found.'}
    >
      <Button href="/scores">View leaderboard</Button>
    </StatusCard>
  {/snippet}

  {#snippet header()}
    {#if user && clientConfig}
      <ProfileHeader
        {user}
        divisions={clientConfig.divisions}
        mode={profileMode.mode}
        onModeChange={mode => (profileMode.mode = mode)}
      />
    {/if}
  {/snippet}

  {#snippet panel(tab: string)}
    {#if user && clientConfig && profileMode.clientConfig}
      {@const modeConfig = profileMode.clientConfig}
      {#if tab === 'challenges'}
        <ProfileSolves
          challenges={profileMode.challenges}
          solves={profileMode.solves}
          dynamicScores={profileMode.dynamicScores}
          showUnsolved={profileMode.challenges.length > 0}
          ctfStartTime={modeConfig.startTime}
        />
      {:else if tab === 'analytics'}
        <ProfileAnalytics
          solves={profileMode.solves}
          dynamicScores={profileMode.dynamicScores}
          graphData={profileMode.graphData}
          clientConfig={modeConfig}
          challenges={profileMode.challenges}
          splitDynamicScore={profileMode.dynamicScores.length > 0}
        />
      {/if}
    {/if}
  {/snippet}
</ProfileShell>
