import { UpdateAdminSettingsRouteV2 } from '@rctf/types'
import { syncAdventReleaseTimes } from '../../../../services/challenges'
import {
  getConfigDefaults,
  resolveSettings,
  updateSettings,
} from '../../../../services/settings'
import {
  forceLeaderboardUpdate,
  requestAllChallengesRecompute,
} from '../../../../workers'
import adminGroup from '../group'

adminGroup.route(UpdateAdminSettingsRouteV2, async ({ res, ctx, body }) => {
  const overrides = await updateSettings(ctx.var.db, body.data, ctx.var.redis)
  const modesChanged = 'modes' in body.data
  if (modesChanged) {
    await syncAdventReleaseTimes(ctx.var.db, resolveSettings(overrides))
  }
  if ('startTime' in body.data || 'endTime' in body.data || modesChanged) {
    requestAllChallengesRecompute(ctx.var.redis, 'algo-change')
    forceLeaderboardUpdate(ctx.var.redis)
  }
  const defaults = getConfigDefaults()
  return res.goodAdminSettingsUpdate({ overrides, defaults })
})
