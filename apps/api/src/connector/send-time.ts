/**
 * Client AI connector: when a newsletter goes out, in words (Veit, 2026-12-28: "the client should know when the
 * newsletter is supposed to go out").
 *
 * An issue that is waiting for review has no send time in the database: it is fixed at approval. In the first
 * real test an assistant read that as something missing ("none of the December issues has a send time set"). The
 * planned time is known all the same: the issue's date at the practice's usual send time, in its time zone. That
 * is what approval will use, so that is what the assistant and the client are told, worked out with the same
 * function the approval uses.
 */
import { ghlSettingsForUser } from '@omniply/shared'
import { computeSendAt } from '../handlers/promo-email-generate'

export interface SendSettings {
  sendTime: string
  timezone: string
}

/** A moment in the practice's own time zone, the way the sign-off page says it. */
export const when = (d: Date, timeZone: string): string =>
  new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(d)

/** The practice's usual send time and time zone. Null where the account has no delivery settings to read. */
export async function sendSettingsFor(userId: string): Promise<SendSettings | null> {
  try {
    const row = await ghlSettingsForUser(userId)
    if (!row) return null
    return { sendTime: row.newsletterSendTime ?? '09:00', timezone: row.newsletterTimezone ?? 'America/New_York' }
  } catch {
    return null
  }
}

/** The planned send time of an issue: its date at the usual time. `passed` when that moment lies behind us. */
export function plannedSend(issueDate: Date, settings: SendSettings, now: Date = new Date()): { at: Date; passed: boolean } {
  // Asked as if it were long ago, the approval's own function answers with the planned moment itself.
  const at = computeSendAt(issueDate, settings.sendTime, settings.timezone, new Date(0), true)
  return { at, passed: at.getTime() <= now.getTime() }
}

/** One plain line on when an issue goes out, whatever its state. Pure but for the clock handed in. */
export function sendsLine(nl: { status: string; scheduledFor?: Date | null; sentAt?: Date | null; issueDate: Date }, settings: SendSettings | null, now: Date = new Date()): string {
  const zone = settings?.timezone ?? 'America/New_York'
  if (nl.status === 'sent') return nl.sentAt ? `Sent on ${when(nl.sentAt, zone)}.` : nl.scheduledFor ? `Sent on ${when(nl.scheduledFor, zone)}.` : 'Sent.'
  // An issue that is back in review may still carry the send time of an earlier approval: it is not approved now
  // (seen 2026-12-30: one issue read as waiting for review and as approved at once).
  if (nl.scheduledFor && nl.status !== 'ready_for_review') return `Approved. Scheduled to send on ${when(nl.scheduledFor, zone)}.`
  if (nl.status !== 'ready_for_review') return 'Not known yet: the issue is not ready for review.'
  if (!settings) return 'Not set: newsletter delivery is not set up for this account yet.'
  const planned = plannedSend(nl.issueDate, settings, now)
  return planned.passed
    ? `Its planned send time, ${when(planned.at, zone)}, has passed. If it is approved now, it goes out within minutes.`
    : `Planned for ${when(planned.at, zone)}. The time becomes final when the account holder approves.`
}
