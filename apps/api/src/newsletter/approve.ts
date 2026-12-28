/**
 * Approving a newsletter: the campaign is created and scheduled in the CRM, the design is frozen as it was just
 * seen, and the social posts of the week follow.
 *
 * One place for the app's Approve button (routes/newsletters.ts) and the sign-off page of the client AI connector
 * (.plans/client-ai-connector.implementation-plan.md, section 6). The body is the route file's former `approveOne`,
 * moved here unchanged. Throws on failure, with a sentence the client can be shown.
 */
import { prisma } from '@omniply/shared'
import { logger } from '../lib/logger'
import { renderAndSave, openChecks, notYetApprovable } from './generate'
import type { NewsletterEmailConfig } from '../lib/ghl/settings'
import { maybeEnqueueNewsletterSocialAutomation } from '../social/automation/enqueue'
import { computeSendAt } from '../handlers/promo-email-generate'
import { createGhlEmailCampaign, scheduleGhlEmailCampaign, deleteGhlEmailCampaign, formatLocalSendAt, type GhlEmailMeta } from '../lib/ghl/client'

/** Create + schedule the CRM campaign for one ready edition. Throws on failure. */
export async function approveNewsletter(
  newsletterId: string,
  userId: string,
  config: NewsletterEmailConfig,
): Promise<{ campaignId: string; scheduledFor: Date }> {
  const nl = await prisma.newsletter.findFirst({
    where: { id: newsletterId, userId },
    include: { topic: { select: { date: true, topic: true } } },
  })
  if (!nl) throw new Error('Newsletter not found')
  // A piece that failed our check stands in the way until the client has regenerated or edited it.
  const open = openChecks(nl)
  if (open.length) throw new Error(notYetApprovable(open))

  // Freeze the CURRENT design at approval (Option B, Veit 2026-09-16):
  // unsent editions always preview fresh, so what was just seen is what sends.
  const html = await renderAndSave(newsletterId)

  const subject = nl.subjectLine || nl.topic.topic
  const meta: GhlEmailMeta = {
    subject,
    fromName: config.fromName ?? config.fromEmail,
    fromEmail: config.fromEmail,
    previewText: nl.previewText ?? '',
  }

  // Reuse a campaign from a prior attempt (idempotent retry).
  let campaignId = nl.ghlCampaignId
  if (!campaignId) {
    const created = await createGhlEmailCampaign({
      apiKey: config.apiKey,
      locationId: config.locationId,
      name: `Newsletter — ${subject}`.slice(0, 120),
      meta,
      bodyHtml: html,
      timeZone: config.timezone,
      userId: config.ghlUserId,
    })
    campaignId = created.campaignId
    await prisma.newsletter.update({ where: { id: newsletterId }, data: { ghlCampaignId: campaignId } })
  }

  // topic.date is a date-only value (UTC midnight) → read its day in UTC so the
  // edition sends on the date the user picked, regardless of their timezone.
  const sendAtUtc = computeSendAt(nl.topic.date, config.sendTime, config.timezone, new Date(), true)
  const sendAtLocal = formatLocalSendAt(sendAtUtc, config.timezone)
  try {
    await scheduleGhlEmailCampaign({
      apiKey: config.apiKey,
      locationId: config.locationId,
      campaignId,
      meta,
      tagIds: config.tagIds,
      timeZone: config.timezone,
      userId: config.ghlUserId,
      sendAt: sendAtLocal,
    })
  } catch (scheduleErr) {
    try {
      await deleteGhlEmailCampaign(config.apiKey, config.locationId, campaignId)
      await prisma.newsletter.update({ where: { id: newsletterId }, data: { ghlCampaignId: null } })
    } catch (rollbackErr) {
      logger.warn({ newsletterId, campaignId, rollbackErr }, '[newsletters] rollback failed')
    }
    throw scheduleErr
  }

  await prisma.newsletter.update({
    where: { id: newsletterId },
    data: { status: 'scheduled', ghlCampaignId: campaignId, scheduledFor: sendAtUtc, approvedAt: new Date() },
  })

  // Fan out the weekly-cadence social posts for this newsletter (best-effort).
  await maybeEnqueueNewsletterSocialAutomation(newsletterId).catch((err: unknown) =>
    logger.warn({ newsletterId, err }, '[newsletters] social automation enqueue failed (non-fatal)'),
  )

  return { campaignId, scheduledFor: sendAtUtc }
}

