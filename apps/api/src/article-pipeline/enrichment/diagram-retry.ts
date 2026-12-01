/**
 * Stylize one diagram again (Veit, 2026-12-01).
 *
 * Enrichment stylizes every diagram and checks each stylized image against the labels of the diagram it was
 * drawn from. A version that invents, drops or duplicates a label is thrown away, and after three attempts the
 * plain diagram is kept. That is the right order (a wrong label is worse than a plain picture), but until now
 * the only way to try again was to re-run the whole enrichment, which redraws every diagram: on Dasha's first
 * three production articles a re-run fixed nothing and turned 16 stylized of 17 into 14.
 *
 * This runs the same three attempts with the same label check for ONE diagram of a finished article and
 * touches nothing else. When an attempt passes, the stylized image is stored under a new file name (so no
 * cached copy of an earlier image can be shown in its place) and the article's figure points to it. When
 * none passes, nothing changes.
 */
import sharp from 'sharp'
import { prisma, brandSettingsForUser, uploadBufferWithKey, downloadImageFromUrl } from '@omniply/shared'
import { logger } from '../../lib/logger'
import { runRestyleLadder } from './diagram-ladder'
import { overlayBrandLogo } from './diagram-logo'
import { buildDiagramRestyleConfig, ensureSquare, getCdnUrl } from './index'

export type DiagramRetryResult =
  | { position: number; stylized: true; url: string; changed: boolean }
  | { position: number; stylized: false; reason: string }

/** The `<img>` of one figure, pointed at another file with that file's size. Everything else in the page stays. */
export function swapFigureImage(html: string, fromUrl: string, toUrl: string, width: number | null, height: number | null): { html: string; swapped: number } {
  let swapped = 0
  const esc = fromUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const out = html.replace(new RegExp(`<img\\b[^>]*\\bsrc="${esc}"[^>]*>`, 'g'), (tag) => {
    swapped++
    let t = tag.replace(`src="${fromUrl}"`, `src="${toUrl}"`)
    if (width && height) {
      t = /\bwidth="\d+"/.test(t) ? t.replace(/\bwidth="\d+"/, `width="${width}"`) : t.replace(/\s*\/?>$/, ` width="${width}" />`)
      t = /\bheight="\d+"/.test(t) ? t.replace(/\bheight="\d+"/, `height="${height}"`) : t.replace(/\s*\/?>$/, ` height="${height}" />`)
    }
    return t
  })
  return { html: out, swapped }
}

/** The positions of an article's diagrams that are still the plain version. */
export async function plainDiagramPositions(jobId: string): Promise<number[]> {
  const page = await prisma.sitePage.findUnique({ where: { jobId }, select: { id: true } })
  if (!page) return []
  const rows = await prisma.articleDiagram.findMany({ where: { sitePageId: page.id, stylizedPngS3Key: null }, orderBy: { position: 'asc' }, select: { position: true } })
  return rows.map((r) => r.position)
}

export async function retryDiagramRestyle(jobId: string, position: number): Promise<DiagramRetryResult> {
  const page = await prisma.sitePage.findUnique({ where: { jobId }, select: { id: true, userId: true, bodyHtml: true } })
  if (!page) return { position, stylized: false, reason: 'the article has no page yet' }
  const row = await prisma.articleDiagram.findUnique({ where: { sitePageId_position: { sitePageId: page.id, position } } })
  if (!row) return { position, stylized: false, reason: 'no diagram at this position' }
  if (row.stylizedPngS3Key) return { position, stylized: true, url: getCdnUrl(row.stylizedPngS3Key), changed: false }
  if (!row.pngS3Key || !row.svgS3Key) return { position, stylized: false, reason: 'the plain diagram was never stored' }

  const restyle = await buildDiagramRestyleConfig(jobId, await brandSettingsForUser(page.userId))
  if (!restyle) return { position, stylized: false, reason: 'stylizing is switched off or has no key' }

  // The stored plain image is the exact picture enrichment handed to the stylizer.
  const squarePng = await downloadImageFromUrl(getCdnUrl(row.pngS3Key))
  const winner = await runRestyleLadder({ squarePng, basePrompt: restyle.prompt, mermaidSyntax: row.mermaidSyntax, geminiKey: restyle.geminiKey, userId: page.userId, jobId, position })
  if (!winner) {
    logger.info({ jobId, position }, '[diagram-retry] no stylized version passed the label check; the plain diagram stays')
    return { position, stylized: false, reason: 'no stylized version passed the label check' }
  }

  const { png: branded, variant } = await overlayBrandLogo(await ensureSquare(winner), restyle.logos, restyle.logoVariant)
  const dims = await sharp(branded).metadata()
  const key = `articles/${page.userId}/${jobId}/diagrams/${position}-stylized-r${Date.now().toString(36)}.png`
  await uploadBufferWithKey(key, branded, 'image/png')
  const url = getCdnUrl(key)

  // The page may have been edited since; read it again and change only this figure's image.
  const fresh = await prisma.sitePage.findUnique({ where: { id: page.id }, select: { bodyHtml: true } })
  const { html, swapped } = swapFigureImage(fresh?.bodyHtml ?? '', getCdnUrl(row.svgS3Key), url, dims.width ?? null, dims.height ?? null)
  await prisma.articleDiagram.update({ where: { id: row.id }, data: { stylizedPngS3Key: key, stylizedPngWidth: dims.width ?? null, stylizedPngHeight: dims.height ?? null, pngGeneratedAt: new Date() } })
  if (swapped > 0) await prisma.sitePage.update({ where: { id: page.id }, data: { bodyHtml: html } })
  logger.info({ jobId, position, url, logoVariantUsed: variant, figuresRepointed: swapped }, '[diagram-retry] stylized diagram stored')
  return { position, stylized: true, url, changed: true }
}

/** Every diagram of the article that is still plain, one after another. */
export async function retryPlainDiagrams(jobId: string): Promise<DiagramRetryResult[]> {
  const out: DiagramRetryResult[] = []
  for (const position of await plainDiagramPositions(jobId)) out.push(await retryDiagramRestyle(jobId, position))
  return out
}
