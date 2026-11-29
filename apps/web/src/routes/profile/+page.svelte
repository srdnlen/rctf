<script lang="ts">
  import { useClientConfig } from '$lib/query/config'
  import { useCurrentUser } from '$lib/query/user'
  import Button from '$lib/ui/button.svelte'
  import Card from '$lib/ui/card.svelte'
  import ProfileAnalytics from './analytics/analytics.svelte'
  import ProfileHeader from './profile-header.svelte'
  import { createProfileMode } from './profile-mode.svelte'
  import ProfileSettingsAccount from './settings/account.svelte'
  import ProfileSettingsAvatar from './settings/avatar.svelte'
  import ProfileSettingsCtftime from './settings/ctftime.svelte'
  import ProfileSettingsMembers from './settings/members.svelte'
  import ProfileShell from './shell.svelte'
  import ProfileSolves from './solves/solves.svelte'

  const userQuery = useCurrentUser()
  const configQuery = useClientConfig()

  const user = $derived(userQuery.data)
  const clientConfig = $derived(configQuery.data)
  const ctfName = $derived(clientConfig?.ctfName)
  const isLoading = $derived(userQuery.isLoading || configQuery.isLoading)

  const profileMode = createProfileMode(
    () => user,
    () => clientConfig,
    () => user?.id ?? null
  )

  const tabs = [
    { value: 'challenges', label: 'Challenges' },
    { value: 'analytics', label: 'Analytics' },
    { value: 'settings', label: 'Settings' },
  ]

  const status = $derived(
    isLoading ? 'loading' : !user || !clientConfig ? 'unavailable' : 'ready'
  )
</script>

<svelte:head>
  {#if ctfName}
    <title>Profile | {ctfName}</title>
  {/if}
</svelte:head>

<ProfileShell {tabs} desktopColumn="settings" {status}>
  {#snippet unavailable()}
    <Card title="Profile">
      <p>You need to be logged in to view your profile.</p>
      <Button href="/login">Login</Button>
    </Card>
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
      {:else if tab === 'settings'}
        <ProfileSettingsAvatar {user} {clientConfig} />
        <ProfileSettingsAccount {user} {clientConfig} />
        <ProfileSettingsCtftime {user} {clientConfig} />
        <ProfileSettingsMembers {clientConfig} />
      {/if}
    {/if}
  {/snippet}
</ProfileShell>
