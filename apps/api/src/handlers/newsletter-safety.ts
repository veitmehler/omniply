import { prisma } from '@omniply/shared'
import { logger } from '../lib/logger'
import { getBoss, QUEUES } from '../queues/index'

// A row mid-generation longer than this is presumed orphaned (a worker restart
// killed it); a pending row this old was never picked up. Both get re-enqueued.
const PROCESSING_STUCK_MS = 30 * 60 * 1000 // 30 min (generation is LLM-heavy)
const PENDING_STUCK_MS = 10 * 60 * 1000 // 10 min

/**
 * An issue whose send time has passed reads "sent" (Veit, 2026-12-27). Until now nothing ever took the label
 * "scheduled" off, so every issue that went out months ago still said it was waiting to go.
 *
 * The email itself is sent by the CRM campaign the issue was handed to when it was approved; this server gets no
 * receipt. So "sent" here means: the time the campaign was scheduled for has passed, and sentAt is that time.
 * Returns how many issues were relabeled.
 */
export async function markSentNewsletters(now: Date = new Date()): Promise<number> {
  const due = await prisma.newsletter.findMany({
    where: { status: 'scheduled', scheduledFor: { not: null, lte: now } },
    select: { id: true, scheduledFor: true },
    take: 200,
  })
  let marked = 0
  for (const nl of due) {
    // Only if it still says "scheduled": an issue somebody changed in the meantime is left as it is.
    const r = await prisma.newsletter.updateMany({ where: { id: nl.id, status: 'scheduled' }, data: { status: 'sent', sentAt: nl.scheduledFor } })
    marked += r.count
  }
  if (marked) logger.info({ marked }, '[newsletter-safety] issues past their send time now read "sent"')
  return marked
}

export async function newsletterSafetyHandler(): Promise<void> {
  // Its own step, and never in the way of the re-enqueueing below.
  await markSentNewsletters().catch((err) => logger.warn({ err }, '[newsletter-safety] could not relabel sent issues'))
  const now = Date.now()
  const processingCutoff = new Date(now - PROCESSING_STUCK_MS)
  const pendingCutoff = new Date(now - PENDING_STUCK_MS)

  const stuckProcessing = await prisma.newsletter.findMany({
    where: { status: { in: ['researching', 'generating'] }, updatedAt: { lt: processingCutoff } },
    select: { id: true, userId: true, topicId: true },
    take: 20,
  })

  const stuckPending = await prisma.newsletter.findMany({
    where: { status: 'pending', createdAt: { lt: pendingCutoff } },
    select: { id: true, userId: true, topicId: true },
    take: 20,
  })

  const boss = await getBoss()

  for (const row of stuckProcessing) {
    logger.warn({ id: row.id }, '[newsletter-safety] re-enqueueing stuck row')
    await prisma.newsletter.update({ where: { id: row.id }, data: { status: 'pending' } })
    await boss.send(
      QUEUES.NEWSLETTER_GENERATE,
      { userId: row.userId, topicId: row.topicId },
      { singletonKey: `nl-${row.userId}-${row.topicId}`, retryLimit: 2, retryDelay: 60 },
    )
  }

  for (const row of stuckPending) {
    logger.warn({ id: row.id }, '[newsletter-safety] re-enqueueing stuck pending row')
    await boss.send(
      QUEUES.NEWSLETTER_GENERATE,
      { userId: row.userId, topicId: row.topicId },
      { singletonKey: `nl-${row.userId}-${row.topicId}`, retryLimit: 2, retryDelay: 60 },
    )
  }
}
