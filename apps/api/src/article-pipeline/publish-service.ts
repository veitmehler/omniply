/**
 * Publishing an article: enriched → published (irreversible).
 *
 * One place for the app's publish route (POST /api/articles/:jobId/publish) and the sign-off page of the client
 * AI connector (.plans/client-ai-connector.implementation-plan.md, section 6): the same checks and the same
 * follow-up work, whoever presses the button. The body is the route's former body, moved here unchanged.
 *
 * `userId` is the seat who publishes: the article is found inside that seat's account, and that seat's own
 * settings decide the social posts, exactly as when they press Publish in the app.
 */
import { prisma, ghlSettingsForUser } from '@omniply/shared'
import { getBoss, QUEUES } from '../queues/index'
import { enqueueSyndication } from './syndication/enqueue'
import { enqueuePromoEmail } from './promo-email/enqueue'
import { enqueueSocialAutomation } from '../social/automation/enqueue'
import { logger } from '../lib/logger'
import { verticalForUser } from '../lib/prompt-resolver'

export type PublishResult = { ok: true } | { ok: false; status: 400 | 404 | 409; error: string }

export async function publishArticleJob(jobId: string, userId: string): Promise<PublishResult> {
  const job = await prisma.articleJob.findFirst({
    where: { id: jobId, userId: userId },
    include: {
      topic: { select: { publishingDate: true, scheduledDate: true, mode: true } },
      sitePage: { select: { id: true } },
    },
  })
  if (!job) return { ok: false, status: 404, error: 'Article job not found' }

  if (job.status !== 'enriched') {
    return { ok: false, status: 400, error: `Cannot publish a job with status: ${job.status}. Job must be 'enriched' first.` }
  }

  // Block publishing while a teammate still has open edit requests.
  if (job.sitePage?.id) {
    const openEdits = await prisma.articleEditRequest.count({
      where: { sitePageId: job.sitePage.id, status: 'open' },
    })
    if (openEdits > 0) {
      return { ok: false, status: 409, error: `Cannot publish: ${openEdits} edit request(s) are still open. Resolve them first.` }
    }
  }

  await prisma.articleJob.update({
    where: { id: jobId },
    data: { status: 'published' },
  })

  // Fire-and-forget background generation — both are idempotent with dedup keys
  if (job.sitePage?.id) {
    const settings = await prisma.settings.findUnique({ where: { userId: userId } })
    const publishingDate = job.topic.publishingDate ?? job.topic.scheduledDate ?? new Date() ?? new Date()

    enqueueSyndication(jobId, userId).catch((err) =>
      logger.error({ jobId, err }, '[publish] failed to enqueue syndication'),
    )

    // AZAVEA VERTICAL ONLY: always publish internally on approval (the UI's
    // wordpress request is also substituted below; this covers publishes
    // where no WP connection exists). Skipped if an internal attempt is
    // already in flight or done.
    if ((await verticalForUser(userId)) === 'azavea') {
      void (async () => {
        const existing = await prisma.outputAttempt.findFirst({
          where: { jobId, target: 'internal', status: { in: ['pending', 'success'] } },
        })
        if (existing) return
        const attempt = await prisma.outputAttempt.create({
          data: { jobId, userId: userId, target: 'internal', status: 'pending', payloadHash: 'internal-auto' },
        })
        const boss = await getBoss()
        await boss.send(QUEUES.ARTICLE_OUTPUT, { jobId, target: 'internal', attemptId: attempt.id, config: {} })
      })().catch((err) => logger.error({ jobId, err }, '[publish] failed to enqueue internal publish'))
    }

    // Promotional email → GHL Email Campaign, scheduled for the publish day.
    // Gated on the global per-user setting; full config is re-checked in the worker.
    const ghl = await ghlSettingsForUser(userId)
    if (ghl?.promoEmailEnabled && ghl.promoEmailTagId) {
      enqueuePromoEmail({ jobId, userId: userId, publishingDate }).catch((err) =>
        logger.error({ jobId, err }, '[publish] failed to enqueue promo email'),
      )
    }

    // Skip the day's social set (3 feed + 3 stories via the weekly matrix —
    // see social/automation/weekly-matrix.ts) for "Article only" jobs, in
    // addition to the global socialAutomationEnabled setting. Syndication
    // (LinkedIn/Medium article) still runs — that's article distribution.
    // Dashboard→WP hand-off (Veit 2026-09-18): the client dashboard's
    // approve calls only /publish — the WordPress export used to require
    // the workflow page's explicit output call, so clinic articles never
    // reached their site from the dashboard flow. Auto-enqueue with
    // connection defaults (typically 'draft') when a connection exists.
    // Azavea publishes internally above; idempotent on existing attempts.
    if ((await verticalForUser(userId)) !== 'azavea') {
      void (async () => {
        const conn = await prisma.wordPressConnection.findFirst({
          where: { userId: userId },
          select: { id: true },
        })
        if (!conn) return
        const existing = await prisma.outputAttempt.findFirst({
          where: { jobId, target: 'wordpress', status: { in: ['pending', 'success'] } },
        })
        if (existing) return
        const attempt = await prisma.outputAttempt.create({
          data: { jobId, userId: userId, target: 'wordpress', status: 'pending', payloadHash: 'dashboard-auto' },
        })
        const boss = await getBoss()
        // The wordpress target REQUIRES connectionId (no implicit fallback
        // to the user's only connection — learned from a failed attempt on
        // the live E2E). Topic-pinned connection wins, else the user's.
        const topicConn = await prisma.topic
          .findFirst({ where: { articleJobs: { some: { id: jobId } } }, select: { wordPressConnectionId: true } })
          .catch(() => null)
        await boss.send(QUEUES.ARTICLE_OUTPUT, {
          jobId,
          target: 'wordpress',
          attemptId: attempt.id,
          config: { connectionId: topicConn?.wordPressConnectionId ?? conn.id },
        })
        logger.info({ jobId }, '[publish] dashboard auto-enqueued WordPress export (connection defaults)')
      })().catch((err) => logger.error({ jobId, err }, '[publish] WP auto-export enqueue failed'))
    }

    if (settings?.socialAutomationEnabled !== false && job.topic.mode !== 'article_only') {
      enqueueSocialAutomation({
        userId: userId,
        jobId,
        sitePageId: job.sitePage.id,
        publishingDate,
        timeZone: settings?.socialTimezone ?? 'America/New_York',
      }).catch((err) =>
        logger.error({ jobId, err }, '[publish] failed to enqueue social automation'),
      )
    }
  }

  return { ok: true }
}

export interface PublishPlan {
  /** Where the article goes: the practice's own website, our own site (one vertical), or nowhere yet. */
  website: 'wordpress' | 'internal' | 'none'
  /** The practice's website address, where it goes there. */
  siteUrl: string | null
  promoEmail: boolean
  socialPosts: boolean
  publishingDate: Date
}

/**
 * What publishing this article will set off, read from the same settings publishArticleJob reads. For the sign-off
 * page, which must say what will happen before the button is pressed. Null where the article is not found.
 */
export async function publishPlanFor(jobId: string, userId: string): Promise<PublishPlan | null> {
  const job = await prisma.articleJob.findFirst({
    where: { id: jobId, userId },
    include: { topic: { select: { publishingDate: true, scheduledDate: true, mode: true } }, sitePage: { select: { id: true } } },
  })
  if (!job) return null
  const [settings, ghl, vertical, conn] = await Promise.all([
    prisma.settings.findUnique({ where: { userId } }),
    ghlSettingsForUser(userId),
    verticalForUser(userId),
    prisma.wordPressConnection.findFirst({ where: { userId }, select: { id: true, siteUrl: true } }),
  ])
  return {
    website: vertical === 'azavea' ? 'internal' : conn ? 'wordpress' : 'none',
    siteUrl: vertical !== 'azavea' && conn ? conn.siteUrl : null,
    promoEmail: !!(ghl?.promoEmailEnabled && ghl.promoEmailTagId),
    socialPosts: settings?.socialAutomationEnabled !== false && job.topic.mode !== 'article_only',
    publishingDate: job.topic.publishingDate ?? job.topic.scheduledDate ?? new Date(),
  }
}
