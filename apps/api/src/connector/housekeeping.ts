/**
 * Client AI connector: nightly housekeeping (.plans/client-ai-connector.implementation-plan.md, section 13).
 *
 *  - Sign-in leftovers whose time has passed are cleared.
 *  - A connection nobody has used for 60 days is removed: a chat tool a client connected and forgot should not
 *    keep a way into the account.
 *  - Records of actions older than 180 days are cleared.
 *  - Sign-off requests older than 30 days and saved versions older than 90 days are cleared.
 */
import { prisma } from '@omniply/shared'
import { logger } from '../lib/logger'
import { clearExpired, removeConnection } from './store'
import { KEEP_ACTIONS_DAYS } from './actions'
import { clearOldApprovals } from './approvals'
import { clearOldVersions } from '../content/versions'

export const UNUSED_CONNECTION_DAYS = 60
const DAY = 24 * 60 * 60 * 1000

export async function connectorHousekeeping(now: Date = new Date()): Promise<{ removed: number; actionsCleared: number }> {
  await clearExpired(now)
  const cutoff = new Date(now.getTime() - UNUSED_CONNECTION_DAYS * DAY)
  // Unused = last used before the cut-off, or never used and made before it.
  const stale = await prisma.connectorConnection.findMany({
    where: { revokedAt: null, OR: [{ lastUsedAt: { lt: cutoff } }, { lastUsedAt: null, createdAt: { lt: cutoff } }] },
    select: { id: true },
    take: 500,
  })
  for (const c of stale) await removeConnection(c.id, now)
  const cleared = await prisma.connectorAction.deleteMany({ where: { at: { lt: new Date(now.getTime() - KEEP_ACTIONS_DAYS * DAY) } } })
  await prisma.connectorAllowance.deleteMany({ where: { day: { lt: new Date(now.getTime() - 7 * DAY).toISOString().slice(0, 10) } } })
  // Each in its own right: one that fails does not stop the rest of the housekeeping.
  await clearOldApprovals(now).catch((err: unknown) => logger.error({ err }, '[connector] old sign-off requests could not be cleared'))
  await clearOldVersions(now).catch((err: unknown) => logger.error({ err }, '[connector] old versions could not be cleared'))
  if (stale.length || cleared.count) logger.info({ removed: stale.length, actionsCleared: cleared.count }, '[connector] housekeeping')
  return { removed: stale.length, actionsCleared: cleared.count }
}
