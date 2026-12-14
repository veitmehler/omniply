/**
 * Demo booking cleanup (missed-call sweep Part 4a).
 *
 * The public demo line books REAL GHL appointments on the demo calendar.
 * Nightly, delete the demo account's agent-created calendar events (older
 * than one hour, so a just-made demo booking survives long enough to show)
 * and drop the audit rows. Contacts are deliberately LEFT ALONE: phone-first
 * convergence means a booking contact can be an existing row (even a staff
 * contact), and deleting those would be destructive — demo contacts get
 * cleaned in the periodic manual demo reset instead.
 *
 * Bookings made through the platform connector are swept only once their appointment time has passed
 * (see demoSweepWhere).
 *
 * Scope: ONLY the accounts listed in DEMO_BOOKING_CLEANUP_ACCOUNT_IDS
 * (comma-separated). Unset → the cron is a no-op; real clients' agent
 * bookings are never touched.
 */
import type PgBoss from 'pg-boss'
import { prisma } from '@omniply/shared'
import { getGhlCredentials } from '../lib/ghl/settings'
import { deleteGhlCalendarEvent } from '../lib/ghl/client'
import { getElevenLabsUsage } from '../lib/elevenlabs/convai'
import { clinicElevenLabsKey } from '../lib/voice-agent/provision'
import { sendFailureAlert } from '../lib/alerts'
import { logger } from '../lib/logger'

/**
 * Which demo bookings the nightly sweep takes. A booking made through the platform connector (its source is a
 * platform key's name, such as 'muse') stays until its appointment time has passed: a reviewer or the platform's
 * automated test that booked yesterday must still find the booking when its status is checked today, and the
 * platform keeps testing for as long as the connector is listed, so the bookings must not pile up either
 * (Veit, 2026-12-14). Phone, chat, message and own-link bookings are swept an hour after they were made, as
 * before; so is a booking without a source.
 */
export function demoSweepWhere(accountIds: string[], cutoff: Date, platformKeyNames: string[], now: Date = new Date()) {
  const base = { accountId: { in: accountIds }, createdAt: { lt: cutoff } }
  if (!platformKeyNames.length) return base
  return {
    ...base,
    OR: [{ source: null }, { source: { notIn: platformKeyNames } }, { source: { in: platformKeyNames }, startTime: { lt: now } }],
  }
}

export async function demoBookingCleanupHandler(_jobs: PgBoss.Job<unknown>[]): Promise<void> {
  const accountIds = (process.env.DEMO_BOOKING_CLEANUP_ACCOUNT_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!accountIds.length) return

  // Spend tripwire (sweep Part 4b): the demo number is public and the
  // ElevenLabs minutes run on the demo's own key — alert at 80% of the
  // plan's monthly included usage so a prank wave can't silently drain it.
  for (const accountId of accountIds) {
    try {
      const owner = (await prisma.account.findUnique({ where: { id: accountId }, select: { ownerUserId: true } }))?.ownerUserId
      const key = owner ? await clinicElevenLabsKey(owner) : null
      if (!key) continue
      const usage = await getElevenLabsUsage(key)
      if (usage?.characterLimit && (usage.characterCount ?? 0) / usage.characterLimit >= 0.8) {
        await sendFailureAlert({
          errorType: 'demo-elevenlabs-usage',
          message: `Demo voice line has used ${Math.round(((usage.characterCount ?? 0) / usage.characterLimit) * 100)}% of the ElevenLabs plan's monthly included usage (account ${accountId}). Consider topping up or taking the public number off the X-Ray page until the cycle resets.`,
          context: { accountId },
        })
      }
    } catch (err) {
      logger.warn({ err, accountId }, '[demo-cleanup] EL usage check failed')
    }
  }

  const cutoff = new Date(Date.now() - 60 * 60 * 1000)
  // Every key ever issued, revoked ones too: a booking keeps the name of the key it came through.
  const platformKeyNames = [...new Set((await prisma.agentPlatformKey.findMany({ select: { name: true } })).map((k) => k.name))]
  const rows = await prisma.agentAppointment.findMany({
    where: demoSweepWhere(accountIds, cutoff, platformKeyNames),
    select: { id: true, accountId: true, ghlEventId: true },
    take: 200,
  })
  if (!rows.length) return

  const credsByAccount = new Map<string, Awaited<ReturnType<typeof getGhlCredentials>>>()
  let deleted = 0
  for (const row of rows) {
    if (!credsByAccount.has(row.accountId)) {
      const owner = await prisma.account.findUnique({ where: { id: row.accountId }, select: { ownerUserId: true } })
      credsByAccount.set(row.accountId, owner?.ownerUserId ? await getGhlCredentials(owner.ownerUserId) : null)
    }
    const creds = credsByAccount.get(row.accountId)
    if (!creds) continue
    try {
      await deleteGhlCalendarEvent(creds.apiKey, row.ghlEventId)
    } catch (err) {
      // Already deleted in GHL (404-class) is fine — still drop the row.
      logger.warn({ err, eventId: row.ghlEventId }, '[demo-cleanup] event delete failed — dropping row anyway')
    }
    await prisma.agentAppointment.delete({ where: { id: row.id } }).catch(() => {})
    deleted++
  }
  logger.info({ deleted, accounts: accountIds.length }, '[demo-cleanup] demo bookings cleaned')
}
