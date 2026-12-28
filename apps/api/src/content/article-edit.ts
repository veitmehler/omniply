/**
 * Saving an edit of an article's text or its search fields. One place for the app's review screen
 * (PATCH /api/articles/:jobId/content) and the client AI connector's edit tool, so both keep the table of contents
 * and the reading time in step and both leave a saved version behind (content/versions.ts).
 */
import type { Prisma } from '@prisma/client'
import { prisma } from '@omniply/shared'
import { injectHeadingIds, extractHeadingsForToc, buildTocHtml, findFirstH2Index } from '../article-pipeline/enrichment/html-parser'
import { logger } from '../lib/logger'
import { ARTICLE_FIELDS, saveVersion, stateOf, type VersionBy } from './versions'

export function calculateReadingTimeFromHtml(html: string): number {
  const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  const words = text.split(' ').filter(Boolean).length
  return Math.max(1, Math.ceil(words / 200))
}

/** The article's text without its table of contents (which is built from the headings, never written by hand). Pure. */
export function withoutToc(html: string): string {
  return html.replace(/<nav[^>]*\barticle-toc\b[^>]*>[\s\S]*?<\/nav>\n?/gi, '')
}

/**
 * Strips the existing static TOC (if any), rebuilds it from the current
 * headings, and re-injects it at the same position (before the first <h2>).
 * This keeps the export-ready bodyHtml in sync after preview edits.
 */
export function regenerateToc(html: string): string {
  // 1. Remove existing TOC block.
  const stripped = html.replace(/<nav[^>]*\barticle-toc\b[^>]*>[\s\S]*?<\/nav>/gi, '')

  // 2. Inject/refresh heading IDs.
  const withIds = injectHeadingIds(stripped)

  // 3. Build new TOC from updated headings.
  const entries = extractHeadingsForToc(withIds)
  const tocHtml = buildTocHtml(entries)
  if (!tocHtml) return withIds

  // 4. Insert before the first <h2> (preserving position relative to key takeaways).
  const firstH2 = findFirstH2Index(withIds)
  if (firstH2 <= 0) return tocHtml + '\n' + withIds
  return withIds.slice(0, firstH2) + tocHtml + '\n' + withIds.slice(firstH2)
}

export interface ArticleEditFields {
  bodyHtml?: string
  seoTitle?: string
  seoDescription?: string
  excerpt?: string
}

/** What the fields become in the row. False where nothing valid was sent. Pure. */
export function articleUpdateFor(fields: ArticleEditFields): Prisma.SitePageUpdateInput | false {
  const update: Prisma.SitePageUpdateInput = {}
  let hasField = false
  if (typeof fields.bodyHtml === 'string') {
    const bodyWithToc = regenerateToc(fields.bodyHtml)
    update.bodyHtml = bodyWithToc
    update.readingTime = calculateReadingTimeFromHtml(bodyWithToc)
    hasField = true
  }
  if (typeof fields.seoTitle === 'string') {
    const t = fields.seoTitle.trim()
    update.seoTitle = t
    update.title = t
    hasField = true
  }
  if (typeof fields.seoDescription === 'string') {
    update.seoDescription = fields.seoDescription.trim() || null
    hasField = true
  }
  if (typeof fields.excerpt === 'string') {
    update.excerpt = fields.excerpt.trim() || null
    hasField = true
  }
  return hasField ? update : false
}

/**
 * Write an edit and keep what stood there before. Returns false where no valid field was sent.
 *
 * `versionRequired`: through the connector an edit that cannot be undone is not made, so a failure to save the
 * version undoes the write. From the app the edit stands either way (the editor worked without versions before),
 * and it is written with the same single update as before.
 */
export async function saveArticleEdit(sitePageId: string, jobId: string, fields: ArticleEditFields, by: VersionBy, opts: { versionRequired?: boolean } = {}): Promise<boolean> {
  const update = articleUpdateFor(fields)
  if (!update) return false
  const select = Object.fromEntries(ARTICLE_FIELDS.map((f) => [f, true]))
  if (!opts.versionRequired) {
    // From the app: the save is what matters. Keeping the version is tried around it and never stands in its way.
    let before: Record<string, unknown> | null = null
    try {
      before = (await prisma.sitePage.findUnique({ where: { id: sitePageId }, select })) as Record<string, unknown> | null
    } catch (err) {
      logger.error({ err, sitePageId }, '[content] the text before an article edit could not be read')
    }
    await prisma.sitePage.update({ where: { id: sitePageId }, data: update })
    if (before) {
      try {
        const after = (await prisma.sitePage.findUnique({ where: { id: sitePageId }, select })) as Record<string, unknown> | null
        if (after) await saveVersion('article', jobId, stateOf('article', before), stateOf('article', after), by)
      } catch (err) {
        logger.error({ err, sitePageId }, '[content] the version before an article edit could not be saved')
      }
    }
    return true
  }
  // Through the connector: an edit that cannot be undone is not made.
  const beforeRow = await prisma.sitePage.findUnique({ where: { id: sitePageId }, select })
  if (!beforeRow) return false
  const before = stateOf('article', beforeRow as Record<string, unknown>)
  const afterRow = await prisma.sitePage.update({ where: { id: sitePageId }, data: update, select })
  try {
    await saveVersion('article', jobId, before, stateOf('article', afterRow as Record<string, unknown>), by)
  } catch (err) {
    logger.error({ err, sitePageId, source: by.source }, '[content] the version before an article edit could not be saved')
    await prisma.sitePage.update({ where: { id: sitePageId }, data: before as Prisma.SitePageUpdateInput })
    throw err
  }
  return true
}
