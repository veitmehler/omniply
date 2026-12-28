/**
 * Client AI connector: what the sign-off page shows, and the approval it runs
 * (.plans/client-ai-connector.implementation-plan.md, section 6).
 *
 * The page must say exactly what will happen before the button is pressed, so everything here is read from the
 * same settings the approval itself reads. Pressing the button runs the same approval the app runs:
 * newsletter/approve.ts for a newsletter, article-pipeline/publish-service.ts for an article.
 *
 * WORDING: every sentence here is a draft for Veit's review. Never names the CRM vendor.
 */
import { prisma } from '@omniply/shared'
import type { Approval } from './approvals'
import type { Seat } from './store'
import { memberIds } from './members'
import { CRM_DOWN_NEWSLETTER, crmConnectionIsDown, withoutVendor } from './messages'
import { when } from './send-time'
import { ARTICLE_IN_REVIEW, NEWSLETTER_IN_REVIEW, articleState, newsletterState, openPointsOf, type OpenPoint } from './content-tools'
import { logger } from '../lib/logger'
import { withoutToc } from '../content/article-edit'
import { notYetApprovable, openChecks, renderAndSave } from '../newsletter/generate'
import { approveNewsletter } from '../newsletter/approve'
import { getNewsletterEmailConfig } from '../lib/ghl/settings'
import { computeSendAt } from '../handlers/promo-email-generate'
import { publishArticleJob, publishPlanFor } from '../article-pipeline/publish-service'

export interface ApprovalView {
  kind: 'article' | 'newsletter'
  title: string
  /** What pressing the button sets off, one plain sentence each. */
  willHappen: string[]
  /** Why it cannot be approved now; null where it can. */
  blocked: string | null
  openPoints: OpenPoint[]
  /** What was changed through the assistant, newest first. */
  changes: Array<{ at: Date; summary: string }>
  button: string
}

const day = (d: Date): string => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }).format(d)

async function changesTo(accountId: string, kind: string, id: string): Promise<ApprovalView['changes']> {
  const rows = await prisma.connectorAction.findMany({ where: { accountId, targetKind: kind, targetId: id, kind: 'change', ok: true }, orderBy: { at: 'desc' }, take: 12, select: { at: true, summary: true, tool: true } })
  return rows.filter((r) => r.summary && r.tool !== 'request_approval').map((r) => ({ at: r.at, summary: r.summary as string }))
}

/** Everything the sign-off page shows for one request. Null where the piece is no longer there. */
export async function approvalView(approval: Approval, seat: Seat, now: Date = new Date()): Promise<ApprovalView | null> {
  const members = await memberIds(approval.accountId)
  const changes = await changesTo(approval.accountId, approval.kind, approval.targetId)

  if (approval.kind === 'newsletter') {
    const nl = await prisma.newsletter.findFirst({ where: { id: approval.targetId, userId: { in: members } }, include: { topic: { select: { date: true, topic: true } } } })
    if (!nl) return null
    const title = nl.subjectLine || nl.topic.topic
    const base = { kind: 'newsletter' as const, title, changes, button: 'Approve and schedule this newsletter' }
    if (nl.status !== NEWSLETTER_IN_REVIEW) return { ...base, willHappen: [], openPoints: [], blocked: `This newsletter is ${newsletterState(nl.status)}. There is nothing left to approve.` }
    const open = openChecks(nl)
    if (open.length) return { ...base, willHappen: [], openPoints: openPointsOf(nl), blocked: notYetApprovable(open) }
    const config = await getNewsletterEmailConfig(nl.userId)
    if (!config) return { ...base, willHappen: [], openPoints: [], blocked: 'Newsletter delivery is not set up yet: set the audience and the sender address in your newsletter settings, then ask your assistant for a new link.' }
    const sendAt = computeSendAt(nl.topic.date, config.sendTime, config.timezone, now, true)
    const audience = config.tagIds.length > 1 ? `one of your ${config.tagIds.length} newsletter tags` : config.tagName ? `the tag “${config.tagName}”` : 'your newsletter tag'
    return {
      ...base,
      openPoints: [],
      blocked: null,
      willHappen: [
        `The newsletter is scheduled to send on ${when(sendAt, config.timezone)}.`,
        `It goes to every contact in your Omniply CRM who has ${audience}.`,
        `It is sent from ${config.fromName ? `${config.fromName} (${config.fromEmail})` : config.fromEmail}, with the subject line “${title}”.`,
        'It is sent exactly as shown below. After approval it can no longer be changed here.',
        'Your social posts for this issue are prepared afterwards, where you have them switched on.',
      ],
    }
  }

  const job = await prisma.articleJob.findFirst({ where: { id: approval.targetId, userId: { in: members } }, select: { id: true, status: true, topic: { select: { topic: true } }, sitePage: { select: { id: true, title: true, seoTitle: true } } } })
  if (!job) return null
  const title = job.sitePage?.seoTitle ?? job.sitePage?.title ?? job.topic.topic
  const base = { kind: 'article' as const, title, changes, button: 'Approve and publish this article', openPoints: [] }
  if (job.status !== ARTICLE_IN_REVIEW || !job.sitePage) return { ...base, willHappen: [], blocked: `This article is ${articleState(job.status)}. There is nothing left to approve.` }
  const openEdits = await prisma.articleEditRequest.count({ where: { sitePageId: job.sitePage.id, status: 'open' } })
  if (openEdits > 0) return { ...base, willHappen: [], blocked: `This article cannot be approved yet: ${openEdits} edit request${openEdits === 1 ? '' : 's'} from a teammate ${openEdits === 1 ? 'is' : 'are'} still open. Resolve ${openEdits === 1 ? 'it' : 'them'} in the app first.` }
  const plan = await publishPlanFor(job.id, seat.userId)
  if (!plan) return null
  const today = now.toISOString().slice(0, 10)
  const planned = plan.publishingDate.toISOString().slice(0, 10)
  const site = plan.siteUrl ? plan.siteUrl.replace(/^https?:\/\//, '').replace(/\/$/, '') : 'your website'
  const willHappen: string[] = []
  if (plan.website === 'wordpress') willHappen.push(planned > today ? `The article is scheduled on ${site} and goes live there on ${day(plan.publishingDate)}.` : `The article goes live on ${site} right away.`)
  else if (plan.website === 'internal') willHappen.push('The article goes live on the Omniply website.')
  else willHappen.push('The article is marked as published. No website is connected, so it does not go live anywhere by itself.')
  if (plan.promoEmail) willHappen.push('An email announcing the article is prepared and scheduled for your contacts in your Omniply CRM.')
  if (plan.socialPosts) willHappen.push('The social posts for this article are then written.')
  willHappen.push('This cannot be taken back from here. After approval the article can no longer be changed through your assistant.')
  return { ...base, willHappen, blocked: null }
}

/** The piece itself, as a page of its own for the frame on the sign-off page. Null where it is no longer there. */
export async function approvalPreview(approval: Approval): Promise<string | null> {
  const members = await memberIds(approval.accountId)
  if (approval.kind === 'newsletter') {
    const nl = await prisma.newsletter.findFirst({ where: { id: approval.targetId, userId: { in: members } }, select: { id: true, status: true, renderedHtml: true } })
    if (!nl) return null
    // As in the app: an issue that is not sent yet is shown as it would go out now.
    if (nl.status === NEWSLETTER_IN_REVIEW) {
      try {
        return await renderAndSave(nl.id)
      } catch (err) {
        logger.warn({ err, newsletterId: nl.id }, '[connector] the newsletter could not be rendered for the sign-off page')
      }
    }
    return nl.renderedHtml
  }
  const page = await prisma.sitePage.findFirst({ where: { jobId: approval.targetId, userId: { in: members } }, select: { title: true, seoTitle: true, bodyHtml: true } })
  if (!page?.bodyHtml) return null
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(page.seoTitle ?? page.title)}</title><style>body{font:17px/1.6 Georgia,serif;color:#1c1b19;max-width:720px;margin:0 auto;padding:24px}h1,h2,h3{font-family:system-ui,sans-serif;line-height:1.25}img{max-width:100%;height:auto}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:6px 8px}a{color:#0b6b4f}</style></head><body><h1>${esc(page.seoTitle ?? page.title)}</h1>${withoutToc(page.bodyHtml)}</body></html>`
}

export type SignOffResult = { ok: true; done: string } | { ok: false; why: string }

/**
 * The sign-off itself: the same approval the app runs, as the seat who pressed the button. Every refusal comes
 * back as a sentence the client can be shown, without the CRM vendor's name.
 */
export async function runSignOff(approval: Approval, seat: Seat): Promise<SignOffResult> {
  const members = await memberIds(approval.accountId)
  if (approval.kind === 'newsletter') {
    const nl = await prisma.newsletter.findFirst({ where: { id: approval.targetId, userId: { in: members } }, select: { id: true, userId: true, status: true } })
    if (!nl) return { ok: false, why: 'This newsletter no longer exists.' }
    if (nl.status !== NEWSLETTER_IN_REVIEW) return { ok: false, why: `This newsletter is ${newsletterState(nl.status)}. There is nothing left to approve.` }
    const config = await getNewsletterEmailConfig(nl.userId)
    if (!config) return { ok: false, why: 'Newsletter delivery is not set up yet: set the audience and the sender address in your newsletter settings.' }
    try {
      const out = await approveNewsletter(nl.id, nl.userId, config)
      return { ok: true, done: `Your newsletter is approved and scheduled to send on ${when(out.scheduledFor, config.timezone)}.` }
    } catch (err) {
      logger.error({ err, newsletterId: nl.id }, '[connector] a newsletter sign-off did not go through')
      const message = err instanceof Error ? err.message : ''
      // Our own sentences (a point still open) are passed on; anything else stays in the log.
      if (/^This newsletter cannot be approved yet/.test(message)) return { ok: false, why: withoutVendor(message) }
      // A connection the CRM refuses will not work on a second try either: the client is told to contact us.
      if (crmConnectionIsDown(message)) return { ok: false, why: CRM_DOWN_NEWSLETTER }
      return { ok: false, why: 'The newsletter could not be scheduled just now. Nothing was sent. Please try again in a moment.' }
    }
  }
  const result = await publishArticleJob(approval.targetId, seat.userId)
  if (result.ok) return { ok: true, done: 'Your article is approved. It is now on its way to being published.' }
  logger.warn({ jobId: approval.targetId, status: result.status, error: result.error }, '[connector] an article sign-off was refused')
  return { ok: false, why: result.status === 409 ? 'This article cannot be approved yet: an edit request from a teammate is still open. Resolve it in the app first.' : 'This article can no longer be approved here. Open it in the app to see where it stands.' }
}
