/**
 * Saved versions of an article or a newsletter (.plans/client-ai-connector.implementation-plan.md, section 7:
 * "An article edit overwrites the text; no history").
 *
 * Before a change is written, the editable fields are kept as they were. A change made through the client's AI
 * connector can then be put back ("undo"), and a change made in the app leaves a trace of what stood there before.
 *
 * Two rules keep undo honest:
 *  - A version remembers a fingerprint of the content AFTER its change. Undo only works while the content still
 *    has that fingerprint, so undoing never throws away something that was changed later by someone else.
 *  - Only the fields a person can edit are kept and put back. State, dates and delivery are never touched.
 */
import { createHash } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { prisma } from '@omniply/shared'

export type TargetKind = 'article' | 'newsletter'
export type VersionSource = 'app' | 'connector'

/** What a person can edit of an article (a row of site_pages). */
export const ARTICLE_FIELDS = ['bodyHtml', 'title', 'seoTitle', 'seoDescription', 'excerpt', 'readingTime'] as const
/** What a person can edit of a newsletter. */
export const NEWSLETTER_FIELDS = ['subjectLine', 'previewText', 'featureArticle', 'secondaryArticle', 'teasers', 'quickHits', 'fun', 'modules', 'sectionsDisabled'] as const

export type ContentState = Record<string, unknown>

/** How many versions are kept per article or newsletter. Older ones are cleared when a new one is saved. */
export const KEEP_VERSIONS = 30
/** Saves from the app's editor that follow each other within this time count as one editing session. */
export const APP_SESSION_MS = 10 * 60_000

const stable = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(stable)
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v as Record<string, unknown>).sort()) out[k] = stable((v as Record<string, unknown>)[k])
    return out
  }
  return v ?? null
}

/** A fingerprint of a state that does not depend on the order of its keys. Pure. */
export function fingerprint(state: ContentState): string {
  return createHash('sha256').update(JSON.stringify(stable(state))).digest('hex')
}

/** The editable fields out of a row. Pure. */
export function stateOf(kind: TargetKind, row: Record<string, unknown>): ContentState {
  const out: ContentState = {}
  for (const k of kind === 'article' ? ARTICLE_FIELDS : NEWSLETTER_FIELDS) out[k] = row[k] ?? null
  return out
}

const pick = (fields: readonly string[]) => Object.fromEntries(fields.map((f) => [f, true]))

/** The editable fields as they stand now. `id` is the article job's id or the newsletter's id. Null where there is no such content. */
export async function readState(kind: TargetKind, id: string): Promise<ContentState | null> {
  const row =
    kind === 'article'
      ? await prisma.sitePage.findUnique({ where: { jobId: id }, select: pick(ARTICLE_FIELDS) })
      : await prisma.newsletter.findUnique({ where: { id }, select: pick(NEWSLETTER_FIELDS) })
  return row ? stateOf(kind, row as Record<string, unknown>) : null
}

export interface VersionBy {
  source: VersionSource
  userId: string
  connectionId?: string | null
  summary?: string | null
}

/**
 * Keep what stood there before a change. Call it AFTER the change is written, with the state from before and the
 * state from after. A change that changed nothing is not kept.
 *
 * Saves from the app's editor arrive one after another while a person types; those of one sitting are kept as one
 * version (the state before the sitting began).
 */
export async function saveVersion(kind: TargetKind, id: string, before: ContentState, after: ContentState, by: VersionBy, now: Date = new Date()): Promise<void> {
  const afterHash = fingerprint(after)
  if (fingerprint(before) === afterHash) return
  if (by.source === 'app') {
    const last = await prisma.contentVersion.findFirst({ where: { targetKind: kind, targetId: id }, orderBy: { createdAt: 'desc' } })
    if (last && last.source === 'app' && last.userId === by.userId && !last.undoneAt && now.getTime() - last.createdAt.getTime() < APP_SESSION_MS) {
      await prisma.contentVersion.update({ where: { id: last.id }, data: { afterHash } })
      return
    }
  }
  await prisma.contentVersion.create({
    data: {
      targetKind: kind,
      targetId: id,
      source: by.source,
      userId: by.userId,
      connectionId: by.connectionId ?? null,
      summary: by.summary?.slice(0, 300) ?? null,
      before: before as Prisma.InputJsonValue,
      afterHash,
      createdAt: now,
    },
  })
  const old = await prisma.contentVersion.findMany({ where: { targetKind: kind, targetId: id }, orderBy: { createdAt: 'desc' }, skip: KEEP_VERSIONS, select: { id: true } })
  if (old.length) await prisma.contentVersion.deleteMany({ where: { id: { in: old.map((o) => o.id) } } })
}

export interface UndoableVersion {
  id: string
  source: VersionSource
  summary: string | null
  createdAt: Date
  before: ContentState
}

export type UndoLook = { version: UndoableVersion } | { none: 'nothing' | 'changed_since' | 'made_in_app' }

/**
 * The change that can be put back now through the connector: the newest one, made through the connector, and
 * only while the content still stands as that change left it.
 */
export async function undoableNow(kind: TargetKind, id: string): Promise<UndoLook> {
  const last = await prisma.contentVersion.findFirst({ where: { targetKind: kind, targetId: id, undoneAt: null }, orderBy: { createdAt: 'desc' } })
  if (!last) return { none: 'nothing' }
  const current = await readState(kind, id)
  if (!current || fingerprint(current) !== last.afterHash) return { none: 'changed_since' }
  if (last.source !== 'connector') return { none: 'made_in_app' }
  return { version: { id: last.id, source: 'connector', summary: last.summary, createdAt: last.createdAt, before: last.before as ContentState } }
}

/** Mark a version as put back. */
export async function markUndone(versionId: string, now: Date = new Date()): Promise<void> {
  await prisma.contentVersion.update({ where: { id: versionId }, data: { undoneAt: now } })
}

/** Versions older than this many days are cleared by the daily housekeeping: undo is for the review, not an archive. */
export const KEEP_VERSION_DAYS = 90

export async function clearOldVersions(now: Date = new Date()): Promise<number> {
  const out = await prisma.contentVersion.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - KEEP_VERSION_DAYS * 86_400_000) } } })
  return out.count
}
