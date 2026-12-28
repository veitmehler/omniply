/**
 * Client AI connector: the content tools (.plans/client-ai-connector.implementation-plan.md, sections 4 and 7).
 *
 * What a client's assistant can do with the account's articles and newsletters: read one in full, change a passage,
 * have a newsletter section written again, have a flagged point fixed, put the last change back, and ask for the
 * account holder's sign-off. It cannot approve, publish or send: that happens on our own page (approvals.ts).
 *
 * The rules every tool here keeps:
 *  - Only the content of the caller's own account is ever found.
 *  - Only what is waiting for review can be changed. Anything approved, scheduled, sent or published is read-only.
 *  - Every change keeps what stood there before (content/versions.ts), so it can be put back.
 *  - The tools that make OUR writer work take from the account's daily allowance (allowance.ts).
 *  - An edit is no way around our check: a flagged piece counts as dealt with only when the flagged words are gone.
 *  - Not offered: rewriting a whole article, restarting the pipeline, re-enriching, approving everything at once,
 *    confirming a flagged point as correct, changing the video or a recipe. Those stay deliberate actions in the app.
 *
 * WORDING: every sentence an assistant is given here is a draft for Veit's review. Never names the CRM vendor.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@omniply/shared'
import type { Caller } from './store'
import type { ConnectorTool, ToolResult } from './tools'
import { memberIds } from './members'
import { ALLOWANCE_USED } from './messages'
import { allowanceToday, returnToAllowance, takeFromAllowance } from './allowance'
import { newApproval, approvalLink, APPROVAL_HOURS } from './approvals'
import { logger } from '../lib/logger'
import { saveArticleEdit, withoutToc, type ArticleEditFields } from '../content/article-edit'
import { NEWSLETTER_FIELDS, markUndone, readState, saveVersion, undoableNow, type ContentState } from '../content/versions'
import { sanitizeEditedHtml } from '../newsletter/sanitize'
import { keepQuoted, plainText, stillOpen, type CheckablePiece, type PieceCheck } from '../newsletter/piece-check'
import {
  fixNewsletterSection,
  notFixable,
  notYetApprovable,
  openChecks,
  regenerateNewsletterSection,
  regenerateRefused,
  regenerationsOf,
  renderAndSave,
  withServerCheck,
  type NewsletterSection,
} from '../newsletter/generate'
import { getNewsletterEmailConfig } from '../lib/ghl/settings'

const refuse = (message: string, more: Record<string, unknown> = {}): ToolResult => ({ structured: { error: message, ...more }, isError: true })
const text = (v: unknown): string => (typeof v === 'string' ? v : '')
const NOT_FOUND = 'There is nothing with this id in this account. Use list_content to see the ids.'

// ── States, in the client's words ───────────────────────────────────────────────────────────────────────────────

const ARTICLE_STATES: Record<string, string> = {
  pending: 'being written',
  in_progress: 'being written',
  completed: 'being prepared',
  approved: 'being prepared',
  needs_review: 'held back by a check on our side',
  enriched: 'waiting for your review',
  published: 'published',
  exported: 'published',
  failed: 'not finished',
}
const NEWSLETTER_STATES: Record<string, string> = {
  pending: 'being written',
  researching: 'being written',
  generating: 'being written',
  ready_for_review: 'waiting for your review',
  approved: 'approved',
  scheduled: 'approved and scheduled',
  sent: 'sent',
  failed: 'not finished',
}
export const articleState = (status: string): string => ARTICLE_STATES[status] ?? status.replace(/_/g, ' ')
export const newsletterState = (status: string): string => NEWSLETTER_STATES[status] ?? status.replace(/_/g, ' ')
/** The one state in which the client reviews, and so the only one in which the connector changes anything. */
export const ARTICLE_IN_REVIEW = 'enriched'
export const NEWSLETTER_IN_REVIEW = 'ready_for_review'

// ── Articles ────────────────────────────────────────────────────────────────────────────────────────────────────

async function articleOf(caller: Caller, id: unknown) {
  if (typeof id !== 'string' || !id || id.length > 60) return null
  return prisma.articleJob.findFirst({
    where: { id, userId: { in: await memberIds(caller.accountId) } },
    select: {
      id: true,
      status: true,
      createdAt: true,
      qualityVerdict: true,
      finalQualityVerdict: true,
      topic: { select: { topic: true, publishingDate: true, scheduledDate: true } },
      sitePage: {
        select: { id: true, title: true, bodyHtml: true, seoTitle: true, seoDescription: true, excerpt: true, primaryKeyword: true, readingTime: true, citations: true, auditFindingsJson: true },
      },
    },
  })
}

export interface ArticleSection {
  number: number
  heading: string | null
  html: string
}

/** The article's text cut at its main headings, without the table of contents. Section 1 is what stands before the first heading. Pure. */
export function articleSections(bodyHtml: string): ArticleSection[] {
  const body = withoutToc(bodyHtml)
  const starts: number[] = []
  const re = /<h2\b/gi
  for (let m = re.exec(body); m; m = re.exec(body)) starts.push(m.index)
  const cuts = starts[0] === 0 ? starts : [0, ...starts]
  return cuts
    .map((from, i) => body.slice(from, cuts[i + 1] ?? body.length))
    .filter((html) => html.trim())
    .map((html, i) => ({ number: i + 1, heading: /<h2\b[^>]*>([\s\S]*?)<\/h2>/i.exec(html)?.[1]?.replace(/<[^>]+>/g, '').trim() || null, html: html.trim() }))
}

const words = (html: string): number => html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length
const occurrences = (hay: string, needle: string): number => (needle ? hay.split(needle).length - 1 : 0)

const ARTICLE_TAGS = new Set(['p', 'h2', 'h3', 'h4', 'ul', 'ol', 'li', 'strong', 'em', 'b', 'i', 'u', 'a', 'br', 'blockquote', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'sup', 'sub'])

/**
 * New text for an article, made safe to store. A tag that already stood in the passage being replaced stays as it
 * was (a picture, a heading with its anchor); anything else is reduced to plain text formatting: no scripts, no
 * styles, no attributes but a link's address. Pure.
 */
export function sanitizeArticleFragment(fragment: string, replaced: string): string {
  const out = fragment.replace(/<(script|style|iframe|object|embed|form)\b[\s\S]*?<\/\1>/gi, '').replace(/<!--[\s\S]*?-->/g, '')
  return out.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g, (tag, name: string) => {
    const t = name.toLowerCase()
    if (/^(script|style|iframe|object|embed|form)$/.test(t)) return ''
    if (replaced.includes(tag)) return tag
    if (!ARTICLE_TAGS.has(t)) return ''
    if (tag.startsWith('</')) return `</${t}>`
    if (t === 'a') {
      const href = /href\s*=\s*"(https?:\/\/[^"<>\s]+)"/i.exec(tag)?.[1]
      return href ? `<a href="${href}">` : '<a>'
    }
    return `<${t}>`
  })
}

/** An edit may not shrink the article below this share of its words: that would be a rewrite, which is not offered here. */
const KEEP_SHARE = 0.6

const getArticle: ConnectorTool = {
  name: 'get_article',
  title: 'Read an article',
  description:
    'Returns one article in full: its title, its state, the text as numbered sections of HTML, its sources, and the fields shown in search results. Use the id from list_content. Read an article with this before suggesting or making any change to it.',
  scope: 'content:read',
  kind: 'read',
  inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The article’s id from list_content.' } }, required: ['id'], additionalProperties: false },
  run: async (caller, args) => {
    const job = await articleOf(caller, args.id)
    if (!job) return refuse(NOT_FOUND)
    const page = job.sitePage
    if (!page?.bodyHtml) return { structured: { id: job.id, title: job.topic.topic, state: articleState(job.status), canBeEdited: false, note: 'This article has no text yet.' } }
    const cites = (page.citations as { resource_links?: Array<{ link_title?: string; link_url?: string }> } | null)?.resource_links ?? []
    const verdict = (v: unknown): string | null => (v && typeof v === 'object' && typeof (v as { verdict?: unknown }).verdict === 'string' ? ((v as { verdict: string }).verdict) : null)
    const audit = page.auditFindingsJson as { auditedAt?: string; applied?: unknown[] } | null
    const inReview = job.status === ARTICLE_IN_REVIEW
    const publishOn = job.topic.publishingDate ?? job.topic.scheduledDate
    return {
      structured: {
        id: job.id,
        title: page.seoTitle ?? page.title,
        state: articleState(job.status),
        canBeEdited: inReview,
        ...(inReview ? {} : { whyNot: 'Only an article that is waiting for review can be changed through this connection.' }),
        plannedFor: publishOn ? publishOn.toISOString().slice(0, 10) : null,
        searchDescription: page.seoDescription ?? null,
        excerpt: page.excerpt ?? null,
        mainKeyword: page.primaryKeyword ?? null,
        readingMinutes: page.readingTime ?? null,
        sections: articleSections(page.bodyHtml),
        sources: cites.filter((c) => c.link_url).slice(0, 40).map((c) => ({ title: c.link_title ?? null, url: c.link_url })),
        checks: {
          qualityReview: verdict(job.finalQualityVerdict) ?? verdict(job.qualityVerdict),
          consistencyCheck: audit ? { ranOn: audit.auditedAt?.slice(0, 10) ?? null, correctionsMade: Array.isArray(audit.applied) ? audit.applied.length : 0 } : null,
        },
      },
    }
  },
}

const editArticle: ConnectorTool = {
  name: 'edit_article',
  title: 'Edit an article',
  description:
    'Changes an article that is waiting for review. To change the text, give "find" (a passage copied exactly from get_article, including its HTML tags, that stands in the article once) and "replace_with" (the new HTML for it). You can also set the title, the search description or the excerpt. It does not publish anything; the previous version is kept and undo_last_edit puts it back. Only make changes the account holder asked for.',
  scope: 'content:write',
  kind: 'change',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The article’s id from list_content.' },
      find: { type: 'string', description: 'The exact passage to replace, as it stands in get_article (with its HTML tags). It must stand in the article exactly once.' },
      replace_with: { type: 'string', description: 'The new HTML for that passage. Simple formatting only: paragraphs, headings, lists, bold, italics, links.' },
      title: { type: 'string', description: 'A new title (10 to 120 characters).' },
      search_description: { type: 'string', description: 'A new description for search results (up to 300 characters).' },
      excerpt: { type: 'string', description: 'A new short excerpt (up to 160 characters).' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const job = await articleOf(caller, args.id)
    if (!job) return refuse(NOT_FOUND)
    const page = job.sitePage
    if (job.status !== ARTICLE_IN_REVIEW || !page?.bodyHtml) {
      return refuse(`This article is ${articleState(job.status)}. Only an article that is waiting for review can be changed through this connection.`)
    }
    const fields: ArticleEditFields = {}
    const changed: string[] = []
    let before = ''
    let after = ''

    const hasFind = typeof args.find === 'string'
    const hasNew = typeof args.replace_with === 'string'
    if (hasFind !== hasNew) return refuse('To change the text, give both "find" and "replace_with".')
    if (hasFind) {
      const find = args.find as string
      const fresh = args.replace_with as string
      if (!find.trim()) return refuse('"find" is empty. Copy the passage to replace from get_article.')
      if (find.length > 12_000 || fresh.length > 24_000) return refuse('This passage is too long for one edit. Change the article in smaller steps.')
      const body = withoutToc(page.bodyHtml)
      const n = occurrences(body, find)
      if (n === 0) return refuse('The passage in "find" does not stand in the article exactly as given. Copy it from get_article, including its HTML tags.')
      if (n > 1) return refuse(`The passage in "find" stands in the article ${n} times. Add a few words before or after it so that it is found exactly once.`)
      const clean = sanitizeArticleFragment(fresh, find)
      const next = body.replace(find, () => clean)
      if (words(next) < words(body) * KEEP_SHARE) return refuse('This would remove more than a third of the article in one step. Rewriting a whole article is not possible through this connection; change it passage by passage.')
      fields.bodyHtml = next
      changed.push('text')
      before = find
      after = clean
    }
    if (typeof args.title === 'string') {
      const t = args.title.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
      if (t.length < 10 || t.length > 120) return refuse('A title needs 10 to 120 characters.')
      fields.seoTitle = t
      changed.push('title')
      if (!hasFind) [before, after] = [page.seoTitle ?? page.title, t]
    }
    if (typeof args.search_description === 'string') {
      const d = args.search_description.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
      if (!d || d.length > 300) return refuse('A search description needs 1 to 300 characters.')
      fields.seoDescription = d
      changed.push('search description')
      if (!before && !after) [before, after] = [page.seoDescription ?? '', d]
    }
    if (typeof args.excerpt === 'string') {
      const e = args.excerpt.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
      if (!e || e.length > 160) return refuse('An excerpt needs 1 to 160 characters.')
      fields.excerpt = e
      changed.push('excerpt')
      if (!before && !after) [before, after] = [page.excerpt ?? '', e]
    }
    if (!changed.length) return refuse('Nothing to change was given. Give "find" and "replace_with", or a title, a search description or an excerpt.')

    const title = fields.seoTitle ?? page.seoTitle ?? page.title
    const summary = `Changed the ${changed.join(', ')} of the article “${title}”`
    await saveArticleEdit(page.id, job.id, fields, { source: 'connector', userId: caller.userId, connectionId: caller.connectionId, summary }, { versionRequired: true })
    return {
      structured: { saved: true, article: title, changed, canBeUndone: true, note: 'Nothing is published. The account holder approves on an Omniply page (request_approval).' },
      note: { summary, targetKind: 'article', targetId: job.id, before, after },
    }
  },
}

// ── Newsletters ─────────────────────────────────────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>

async function newsletterOf(caller: Caller, id: unknown) {
  if (typeof id !== 'string' || !id || id.length > 60) return null
  return prisma.newsletter.findFirst({
    where: { id, userId: { in: await memberIds(caller.accountId) } },
    include: { topic: { select: { date: true, topic: true, secondaryTopic: true } } },
  })
}

export interface NewsletterPart {
  /** The name an assistant uses for it. */
  part: string
  column: (typeof NEWSLETTER_FIELDS)[number]
  /** Where it sits inside the column's JSON; empty for a plain column. */
  path: Array<string | number>
  value: string
  /** HTML is allowed in it (a body), or it is one plain line. */
  html: boolean
}

const ARTICLE_PARTS: Array<[key: string, name: string, html: boolean]> = [
  ['title', 'title', false],
  ['teaser', 'teaser', false],
  ['tldr', 'summary', false],
  ['body', 'body', true],
]

/** Every piece of text in an issue that can be changed, under the name an assistant uses for it. Pure. */
export function newsletterParts(nl: { subjectLine?: unknown; previewText?: unknown; featureArticle?: unknown; secondaryArticle?: unknown; teasers?: unknown; quickHits?: unknown; fun?: unknown }): NewsletterPart[] {
  const out: NewsletterPart[] = []
  if (typeof nl.subjectLine === 'string') out.push({ part: 'subject_line', column: 'subjectLine', path: [], value: nl.subjectLine, html: false })
  if (typeof nl.previewText === 'string') out.push({ part: 'preview_text', column: 'previewText', path: [], value: nl.previewText, html: false })
  for (const [column, name] of [['featureArticle', 'letter'], ['secondaryArticle', 'second_article']] as const) {
    const a = nl[column] as Json | null | undefined
    if (!a || typeof a !== 'object') continue
    for (const [key, label, html] of ARTICLE_PARTS) if (typeof a[key] === 'string' && a[key]) out.push({ part: `${name}.${label}`, column, path: [key], value: a[key] as string, html })
  }
  if (Array.isArray(nl.teasers)) {
    nl.teasers.slice(0, 6).forEach((t, i) => {
      if (!t || typeof t !== 'object') return
      for (const [key, html] of [['headline', false], ['title', false], ['body', true], ['cta', true]] as const) {
        const v = (t as Json)[key]
        if (typeof v === 'string' && v) out.push({ part: `teaser_${i + 1}.${key}`, column: 'teasers', path: [i, key], value: v, html })
      }
    })
  }
  const hits = nl.quickHits as { tips?: unknown; facts?: unknown } | null | undefined
  for (const [key, name] of [['tips', 'tip'], ['facts', 'fact']] as const) {
    const list = hits?.[key]
    if (Array.isArray(list)) list.slice(0, 10).forEach((v, i) => typeof v === 'string' && v && out.push({ part: `${name}_${i + 1}`, column: 'quickHits', path: [key, i], value: v, html: false }))
  }
  const fun = nl.fun as Json | null | undefined
  for (const [key, name, html] of [['triviaQuestion', 'trivia.question', false], ['triviaAnswer', 'trivia.answer', false], ['joke', 'joke', true]] as const) {
    if (typeof fun?.[key] === 'string' && fun[key]) out.push({ part: name, column: 'fun', path: [key], value: fun[key] as string, html })
  }
  return out
}

/** A copy of a column's JSON with one text set. Pure. */
function withPart(column: unknown, path: Array<string | number>, value: string): unknown {
  if (!path.length) return value
  const copy = JSON.parse(JSON.stringify(column)) as Json
  let at: Json = copy
  for (const step of path.slice(0, -1)) at = at[step as string] as Json
  at[path[path.length - 1] as string] = value
  return copy
}

/**
 * An edited letter or second article as the connector saves it. The check and the research stay what the server
 * holds (as for an edit in the app). Stricter than the app in one point: a piece our check flagged counts as dealt
 * with only when the flagged words no longer stand in it, so an assistant cannot clear a flag by changing a comma
 * somewhere else. Pure.
 */
export function afterConnectorEdit(stored: unknown, edited: unknown, now = new Date()): unknown {
  const kept = withServerCheck(stored, edited, now) as Json
  const check = (stored as { check?: PieceCheck } | null)?.check
  if (check && stillOpen(check)) {
    const left = keepQuoted(check.errors ?? [], kept as unknown as CheckablePiece)
    const cleared = !check.problem && (check.errors ?? []).length > 0 && left.length === 0
    kept.check = cleared ? { ...check, resolvedBy: 'edit', resolvedAt: now.toISOString() } : check
  }
  return kept
}

const SECTION_NAMES = { featureArticle: 'letter', secondaryArticle: 'second_article' } as const

/** What still stands in the way of approval, in the words an assistant can pass on. Pure. */
export interface OpenPoint {
  section: string
  flaggedWords: string | null
  why: string
}

export function openPointsOf(nl: { featureArticle?: unknown; secondaryArticle?: unknown; sectionsDisabled?: unknown }): OpenPoint[] {
  return openChecks(nl).flatMap((o): OpenPoint[] =>
    o.errors.length
      ? o.errors.map((e) => ({ section: SECTION_NAMES[o.section], flaggedWords: e.quote, why: e.why }))
      : [{ section: SECTION_NAMES[o.section], flaggedWords: null, why: 'Our check could not be completed for this section. Have it written again, or edit it in the app.' }],
  )
}

const jsonOrNull = (v: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull => (v === null || v === undefined ? Prisma.DbNull : (v as Prisma.InputJsonValue))

/** Put a saved state back into a newsletter row. A piece keeps the count of how often it was written again. */
async function restoreNewsletter(id: string, before: ContentState, current: ContentState): Promise<void> {
  const data: Record<string, unknown> = {}
  for (const f of NEWSLETTER_FIELDS) {
    let v = before[f]
    if ((f === 'featureArticle' || f === 'secondaryArticle') && v && typeof v === 'object') {
      const n = Math.max(regenerationsOf(v), regenerationsOf(current[f]))
      v = n > 0 ? { ...(v as Json), regenerations: n } : v
    }
    data[f] = f === 'subjectLine' || f === 'previewText' ? (v ?? null) : jsonOrNull(v)
  }
  await prisma.newsletter.update({ where: { id }, data })
}

/**
 * Run a change to a newsletter and keep what stood there before. `mustBeUndoable`: an edit that cannot be put back
 * is not made; paid work (a rewrite, a fix) is kept even where the version could not be saved, and says so.
 */
async function changingNewsletter<T>(id: string, caller: Caller, summary: string, mustBeUndoable: boolean, change: () => Promise<T>): Promise<{ out: T; canBeUndone: boolean }> {
  const before = await readState('newsletter', id)
  const out = await change()
  try {
    const after = await readState('newsletter', id)
    if (before && after) await saveVersion('newsletter', id, before, after, { source: 'connector', userId: caller.userId, connectionId: caller.connectionId, summary })
    return { out, canBeUndone: !!(before && after) }
  } catch (err) {
    logger.error({ err, newsletterId: id }, '[connector] the version before a newsletter change could not be saved')
    if (!mustBeUndoable || !before) return { out, canBeUndone: false }
    await restoreNewsletter(id, before, before)
    await renderAndSave(id).catch(() => {})
    throw err
  }
}

const getNewsletter: ConnectorTool = {
  name: 'get_newsletter',
  title: 'Read a newsletter',
  description:
    'Returns one newsletter issue in full: its state, send time, and every piece of text under the name edit_newsletter uses for it (for example "subject_line", "letter.body", "teaser_1.body", "tip_2"). It also lists any points our check flagged that still stand in the way of approval. Use the id from list_content.',
  scope: 'content:read',
  kind: 'read',
  inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The newsletter’s id from list_content.' } }, required: ['id'], additionalProperties: false },
  run: async (caller, args) => {
    const nl = await newsletterOf(caller, args.id)
    if (!nl) return refuse(NOT_FOUND)
    const inReview = nl.status === NEWSLETTER_IN_REVIEW
    const parts = newsletterParts(nl)
    const teasers = Array.isArray(nl.teasers) ? (nl.teasers as Json[]) : []
    const modules = (nl.modules ?? {}) as { recipe?: { title?: string; name?: string }; recipe2?: { title?: string; name?: string } }
    const recipes = [modules.recipe, modules.recipe2].map((r) => r?.title ?? r?.name).filter((t): t is string => typeof t === 'string')
    const open = openPointsOf(nl)
    return {
      structured: {
        id: nl.id,
        topic: nl.topic.topic,
        issueDate: nl.topic.date.toISOString().slice(0, 10),
        state: newsletterState(nl.status),
        canBeEdited: inReview,
        ...(inReview ? {} : { whyNot: 'Only a newsletter that is waiting for review can be changed through this connection.' }),
        sendsAt: nl.scheduledFor ? nl.scheduledFor.toISOString() : null,
        text: Object.fromEntries(parts.map((p) => [p.part, p.value])),
        cannotBeChangedHere: {
          teaserLinks: teasers.map((t) => text(t.link)).filter(Boolean),
          ...(recipes.length ? { recipes } : {}),
          sectionsSwitchedOff: Array.isArray(nl.sectionsDisabled) ? nl.sectionsDisabled : [],
        },
        pointsStillOpen: open,
        readyForApproval: inReview && open.length === 0,
      },
    }
  },
}

const editNewsletter: ConnectorTool = {
  name: 'edit_newsletter',
  title: 'Edit a newsletter',
  description:
    'Changes one piece of text in a newsletter that is waiting for review. "part" is a name from get_newsletter (for example "subject_line", "letter.body", "teaser_2.cta", "fact_3"). Give "replace_with" alone to replace the whole part, or add "find" (a passage copied exactly from that part, standing in it once) to replace only that passage. It does not send anything; the previous version is kept and undo_last_edit puts it back. Only make changes the account holder asked for.',
  scope: 'content:write',
  kind: 'change',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The newsletter’s id from list_content.' },
      part: { type: 'string', description: 'Which piece of text, by its name in get_newsletter.' },
      find: { type: 'string', description: 'Optional. The exact passage inside that part to replace. It must stand there exactly once.' },
      replace_with: { type: 'string', description: 'The new text. Simple HTML formatting is kept in the longer parts; the short ones are plain text.' },
    },
    required: ['id', 'part', 'replace_with'],
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const nl = await newsletterOf(caller, args.id)
    if (!nl) return refuse(NOT_FOUND)
    if (nl.status !== NEWSLETTER_IN_REVIEW) return refuse(`This newsletter is ${newsletterState(nl.status)}. Only a newsletter that is waiting for review can be changed through this connection.`)
    const parts = newsletterParts(nl)
    const part = parts.find((p) => p.part === args.part)
    if (!part) return refuse('There is no such part in this newsletter.', { parts: parts.map((p) => p.part) })
    if (typeof args.replace_with !== 'string') return refuse('"replace_with" is missing.')
    if (args.replace_with.length > 24_000) return refuse('This text is too long for one edit.')

    let next = args.replace_with
    let before = part.value
    if (typeof args.find === 'string') {
      const find = args.find
      if (!find.trim()) return refuse('"find" is empty. Leave it out to replace the whole part.')
      const n = occurrences(part.value, find)
      if (n === 0) return refuse('The passage in "find" does not stand in this part exactly as given. Copy it from get_newsletter.')
      if (n > 1) return refuse(`The passage in "find" stands in this part ${n} times. Add a few words before or after it so that it is found exactly once.`)
      next = part.value.replace(find, () => args.replace_with as string)
      before = find
    }
    next = part.html ? sanitizeEditedHtml(next) : next.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ')
    next = next.trim()
    if (!plainText(next)) return refuse('A part cannot be left empty here. A whole section is switched off in the review screen of the app.')
    if (!part.html && next.length > 400) return refuse('This part is one short line; the new text is too long for it.')
    if (next === part.value) return refuse('The new text is the same as the old one. Nothing was changed.')

    const column = part.column
    let value: unknown = withPart(nl[column], part.path, next)
    if (column === 'featureArticle' || column === 'secondaryArticle') value = afterConnectorEdit(nl[column], value)
    const summary = `Changed “${part.part}” in the newsletter “${nl.subjectLine || nl.topic.topic}”`
    await changingNewsletter(nl.id, caller, summary, true, async () => {
      await prisma.newsletter.update({ where: { id: nl.id }, data: { [column]: value as Prisma.InputJsonValue } })
      await renderAndSave(nl.id)
    })
    const now = await prisma.newsletter.findUnique({ where: { id: nl.id }, select: { featureArticle: true, secondaryArticle: true, sectionsDisabled: true } })
    return {
      structured: { saved: true, part: part.part, canBeUndone: true, pointsStillOpen: now ? openPointsOf(now) : [], note: 'Nothing is sent. The account holder approves on an Omniply page (request_approval).' },
      note: { summary, targetKind: 'newsletter', targetId: nl.id, before, after: typeof args.find === 'string' ? (part.html ? sanitizeEditedHtml(args.replace_with) : args.replace_with) : next },
    }
  },
}

/** The sections an assistant can have written again, and the generator each one maps to. */
const REWRITABLE: Record<string, { section: NewsletterSection; label: string }> = {
  letter: { section: 'feature', label: 'the letter' },
  second_article: { section: 'secondary', label: 'the second article' },
  teasers: { section: 'teasers', label: 'the teasers' },
  tips_and_facts: { section: 'quickHits', label: 'the tips and facts' },
  trivia_and_joke: { section: 'fun', label: 'the trivia and the joke' },
  subject_line: { section: 'subject', label: 'the subject line and preview text' },
}

async function allowanceLine(accountId: string): Promise<string> {
  const { used, limit } = await allowanceToday(accountId)
  return `${Math.max(0, limit - used)} of ${limit} rewrites and fixes left for today`
}

const regenerateSection: ConnectorTool = {
  name: 'regenerate_newsletter_section',
  title: 'Have a newsletter section written again',
  description:
    'Has Omniply’s own writer write one section of a newsletter again, from the same research. Sections: letter, second_article, teasers, tips_and_facts, trivia_and_joke, subject_line. It replaces the section’s current text (undo_last_edit puts the old one back), can take a minute or two, and counts against the account’s daily allowance. Use it only when the account holder asks for a new version; for a small change use edit_newsletter instead.',
  scope: 'content:write',
  kind: 'change',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The newsletter’s id from list_content.' },
      section: { type: 'string', enum: Object.keys(REWRITABLE), description: 'Which section to write again.' },
    },
    required: ['id', 'section'],
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const nl = await newsletterOf(caller, args.id)
    if (!nl) return refuse(NOT_FOUND)
    if (nl.status !== NEWSLETTER_IN_REVIEW) return refuse(`This newsletter is ${newsletterState(nl.status)}. Only a newsletter that is waiting for review can be changed through this connection.`)
    const target = REWRITABLE[text(args.section)]
    if (!target) return refuse('There is no such section.', { sections: Object.keys(REWRITABLE) })
    if (target.section === 'secondary' && !nl.secondaryArticle) return refuse('This newsletter has no second article.')
    const stuck = regenerateRefused(nl, target.section)
    if (stuck) return refuse(`${target.label[0].toUpperCase()}${target.label.slice(1)} has been written again as often as is possible while our check still finds a point in it. Use fix_flagged_point, or change the flagged words with edit_newsletter.`)
    if (!(await takeFromAllowance(caller.accountId))) return refuse(ALLOWANCE_USED)

    const summary = `Had ${target.label} of the newsletter “${nl.subjectLine || nl.topic.topic}” written again`
    let done: { canBeUndone: boolean }
    try {
      done = await changingNewsletter(nl.id, caller, summary, false, () => regenerateNewsletterSection(nl.id, target.section))
    } catch (err) {
      // The writer did not deliver: the allowance is given back.
      await returnToAllowance(caller.accountId)
      throw err
    }
    const now = await prisma.newsletter.findUnique({ where: { id: nl.id }, select: { featureArticle: true, secondaryArticle: true, sectionsDisabled: true } })
    return {
      structured: {
        done: true,
        section: text(args.section),
        canBeUndone: done.canBeUndone,
        pointsStillOpen: now ? openPointsOf(now) : [],
        allowance: await allowanceLine(caller.accountId),
        note: 'Read the new version with get_newsletter before describing it.',
      },
      note: { summary, targetKind: 'newsletter', targetId: nl.id },
    }
  },
}

const fixFlaggedPoint: ConnectorTool = {
  name: 'fix_flagged_point',
  title: 'Fix a flagged point in a newsletter',
  description:
    'Has Omniply fix the points its own check flagged in the letter or the second article of a newsletter: only the flagged sentence is replaced or cut, everything else stays word for word, and the piece is checked again. Use it when get_newsletter lists pointsStillOpen for that section. Counts against the account’s daily allowance. Where the fix does not hold, nothing is changed.',
  scope: 'content:write',
  kind: 'change',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The newsletter’s id from list_content.' },
      section: { type: 'string', enum: ['letter', 'second_article'], description: 'The section with the flagged point.' },
    },
    required: ['id', 'section'],
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const nl = await newsletterOf(caller, args.id)
    if (!nl) return refuse(NOT_FOUND)
    if (nl.status !== NEWSLETTER_IN_REVIEW) return refuse(`This newsletter is ${newsletterState(nl.status)}. Only a newsletter that is waiting for review can be changed through this connection.`)
    const section = args.section === 'letter' ? 'feature' : args.section === 'second_article' ? 'secondary' : null
    if (!section) return refuse('The section must be "letter" or "second_article".')
    const stored = section === 'feature' ? nl.featureArticle : nl.secondaryArticle
    if (!stillOpen((stored as { check?: PieceCheck } | null)?.check)) return refuse('There is no flagged point in this section.')
    if (notFixable(stored)) return refuse('These points cannot be fixed one by one. Have the section written again, or change the flagged words with edit_newsletter.')
    if (!(await takeFromAllowance(caller.accountId))) return refuse(ALLOWANCE_USED)

    const label = section === 'feature' ? 'the letter' : 'the second article'
    const summary = `Had the flagged points in ${label} of the newsletter “${nl.subjectLine || nl.topic.topic}” fixed`
    let done: { out: { fixed: boolean; reason?: string }; canBeUndone: boolean }
    try {
      done = await changingNewsletter(nl.id, caller, summary, false, () => fixNewsletterSection(nl.id, section))
    } catch (err) {
      await returnToAllowance(caller.accountId)
      throw err
    }
    const now = await prisma.newsletter.findUnique({ where: { id: nl.id }, select: { featureArticle: true, secondaryArticle: true, sectionsDisabled: true } })
    if (!done.out.fixed) {
      return {
        structured: { fixed: false, error: 'The point could not be fixed on its own, so nothing was changed. Have the section written again, or change the flagged words with edit_newsletter.', pointsStillOpen: now ? openPointsOf(now) : [], allowance: await allowanceLine(caller.accountId) },
        isError: true,
        note: { summary: `Tried to fix the flagged points in ${label}; nothing was changed`, targetKind: 'newsletter', targetId: nl.id },
      }
    }
    return {
      structured: { fixed: true, section: text(args.section), canBeUndone: done.canBeUndone, pointsStillOpen: now ? openPointsOf(now) : [], allowance: await allowanceLine(caller.accountId), note: 'Read the section again with get_newsletter before describing it.' },
      note: { summary, targetKind: 'newsletter', targetId: nl.id },
    }
  },
}

// ── Undo and sign-off ───────────────────────────────────────────────────────────────────────────────────────────

const KIND = { type: 'string', enum: ['article', 'newsletter'], description: 'Whether the id is an article’s or a newsletter’s.' }

const UNDO_REFUSED = {
  nothing: 'There is no change to put back.',
  changed_since: 'The text has been changed again since the last change through this connection, so it cannot be put back automatically.',
  made_in_app: 'The last change was made in the Omniply app, not through this connection, so it is not put back from here.',
} as const

const undoLastEdit: ConnectorTool = {
  name: 'undo_last_edit',
  title: 'Put the last change back',
  description:
    'Puts an article or a newsletter back to how it stood before the last change made through this connection (an edit, a rewrite or a fix). Works only while it is still waiting for review and nothing has changed since. Call it again to go back one more step.',
  scope: 'content:write',
  kind: 'change',
  inputSchema: { type: 'object', properties: { kind: KIND, id: { type: 'string', description: 'The id from list_content.' } }, required: ['kind', 'id'], additionalProperties: false },
  run: async (caller, args) => {
    if (args.kind === 'article') {
      const job = await articleOf(caller, args.id)
      if (!job) return refuse(NOT_FOUND)
      if (job.status !== ARTICLE_IN_REVIEW || !job.sitePage) return refuse(`This article is ${articleState(job.status)}. A change can only be put back while it is waiting for review.`)
      const look = await undoableNow('article', job.id)
      if ('none' in look) return refuse(UNDO_REFUSED[look.none])
      const b = look.version.before
      await prisma.sitePage.update({
        where: { id: job.sitePage.id },
        data: { bodyHtml: b.bodyHtml as string | null, title: text(b.title) || job.sitePage.title, seoTitle: b.seoTitle as string | null, seoDescription: b.seoDescription as string | null, excerpt: b.excerpt as string | null, readingTime: b.readingTime as number | null },
      })
      await markUndone(look.version.id)
      const summary = `Put back: ${look.version.summary ?? 'the last change to the article'}`
      return { structured: { putBack: true, whatWasUndone: look.version.summary }, note: { summary, targetKind: 'article', targetId: job.id } }
    }
    if (args.kind === 'newsletter') {
      const nl = await newsletterOf(caller, args.id)
      if (!nl) return refuse(NOT_FOUND)
      if (nl.status !== NEWSLETTER_IN_REVIEW) return refuse(`This newsletter is ${newsletterState(nl.status)}. A change can only be put back while it is waiting for review.`)
      const look = await undoableNow('newsletter', nl.id)
      if ('none' in look) return refuse(UNDO_REFUSED[look.none])
      const current = (await readState('newsletter', nl.id)) ?? {}
      await restoreNewsletter(nl.id, look.version.before, current)
      await renderAndSave(nl.id)
      await markUndone(look.version.id)
      const summary = `Put back: ${look.version.summary ?? 'the last change to the newsletter'}`
      return { structured: { putBack: true, whatWasUndone: look.version.summary }, note: { summary, targetKind: 'newsletter', targetId: nl.id } }
    }
    return refuse('"kind" must be "article" or "newsletter".')
  },
}

const requestApproval: ConnectorTool = {
  name: 'request_approval',
  title: 'Ask for the account holder’s sign-off',
  description:
    'Does NOT approve, publish or send anything. It creates a sign-off page for one article or newsletter that is waiting for review and returns its link. Give the link to the account holder: the page shows what will happen (for a newsletter, when it is sent and to whom; for an article, that it goes live), and only they can approve there, after signing in. Use it when the account holder says the piece is ready. The link works once and for 24 hours.',
  scope: 'content:write',
  kind: 'change',
  inputSchema: { type: 'object', properties: { kind: KIND, id: { type: 'string', description: 'The id from list_content.' } }, required: ['kind', 'id'], additionalProperties: false },
  run: async (caller, args) => {
    let title: string
    let id: string
    if (args.kind === 'article') {
      const job = await articleOf(caller, args.id)
      if (!job) return refuse(NOT_FOUND)
      if (job.status !== ARTICLE_IN_REVIEW || !job.sitePage) return refuse(`This article is ${articleState(job.status)}. Only an article that is waiting for review can be signed off.`)
      const openEdits = await prisma.articleEditRequest.count({ where: { sitePageId: job.sitePage.id, status: 'open' } })
      if (openEdits > 0) return refuse(`This article cannot be signed off yet: ${openEdits} edit request${openEdits === 1 ? '' : 's'} from a teammate ${openEdits === 1 ? 'is' : 'are'} still open in the app.`)
      title = job.sitePage.seoTitle ?? job.sitePage.title
      id = job.id
    } else if (args.kind === 'newsletter') {
      const nl = await newsletterOf(caller, args.id)
      if (!nl) return refuse(NOT_FOUND)
      if (nl.status !== NEWSLETTER_IN_REVIEW) return refuse(`This newsletter is ${newsletterState(nl.status)}. Only a newsletter that is waiting for review can be signed off.`)
      const open = openChecks(nl)
      if (open.length) return refuse(notYetApprovable(open).replace(/ or confirm that it is correct as written, then approve\.$/, ', then ask again. (Confirming a flagged point as correct is done in the app.)'), { pointsStillOpen: openPointsOf(nl) })
      if (!(await getNewsletterEmailConfig(nl.userId))) return refuse('Newsletter delivery is not set up for this account yet: the audience and the sender address are set in the newsletter settings of the app.')
      title = nl.subjectLine || nl.topic.topic
      id = nl.id
    } else {
      return refuse('"kind" must be "article" or "newsletter".')
    }
    const token = await newApproval(caller, args.kind, id)
    const summary = `Asked for sign-off on the ${args.kind} “${title}”`
    return {
      structured: {
        signOffLink: approvalLink(token),
        validFor: `${APPROVAL_HOURS} hours, one use`,
        whatToTellTheAccountHolder: 'Open this link to review and approve. The page shows what will happen before you confirm. Nothing has been approved yet.',
      },
      note: { summary, targetKind: args.kind, targetId: id },
    }
  },
}

export const CONTENT_TOOLS: ConnectorTool[] = [getArticle, getNewsletter, editArticle, editNewsletter, regenerateSection, fixFlaggedPoint, undoLastEdit, requestApproval]
