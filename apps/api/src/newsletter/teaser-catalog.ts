/**
 * The article catalog of the owner's own sites (Veit, 2026-12-19: "extract from the sites that I suggested ... all
 * the articles that they have published, and then we have an AI analyze which one would be applicable for the
 * angle that we need", and "index all of the articles they have and then have an AI check which of the articles
 * would be the best suitable for the angle that we're looking for").
 *
 * A web search finds what a search engine ranks first, and on a mixed search the owner's sites lose to the big
 * publishers: in the staging proofs they supplied 2 of 22 teasers. The catalog turns it round. Every article
 * address of those sites is read ONCE from the site's own page list (its sitemap) and kept here with the words of
 * its address ("cervical pillows for every patient"); the sites list about 100,000 pages between them. For an
 * angle, the database shortlists the articles whose words match, a small model picks up to three that are really
 * about the angle, and the first one that the page check finds fit is used. The page is still read at that moment:
 * a catalog entry is an address, not a promise that the page is still there.
 *
 * What it costs: no web search at all; one small model call per angle; the page read and its check as before.
 *
 * The catalog is filled by refreshCatalog (weekly, and by hand the first time). On only where the pick's prompt
 * row exists (nl_teaser_catalog_pick) and the catalog holds articles; off with NEWSLETTER_TEASER_CATALOG=off.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@omniply/shared'
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { logger } from '../lib/logger'
import { runNewsletterJsonPrompt } from './llm'
import { ALIGNED_SITES, hostOf, sourceOf } from './teaser-sites'

export const CATALOG_PICK_KEY = 'nl_teaser_catalog_pick'

export const CATALOG_PICK_SYSTEM = 'You choose which article fits an angle of a newsletter. You answer in JSON only.'

export const CATALOG_PICK_PROMPT = `A business in the {{industry}} field needs an article to link to for this angle of its email newsletter:

ANGLE: {{angle}}

Below are articles from sites the business trusts. Each has a number, its site, and the words of its web address, which say what it is about.

Choose up to three articles that are really ABOUT this angle, the best one first. An article that only shares a word with the angle and is about something else does not count (for the angle 'lifting a heavy tree safely', an article on 'tea tree oil' is not a match). Prefer a general article for readers over one about a product, a course or an event. If none is about the angle, choose none: an empty list is a good answer.

ARTICLES
{{articles}}

Output STRICT JSON only (no markdown fences, no commentary), in exactly this shape:
{"picks": [3, 17]}`

/** The sites whose articles are catalogued: the owner's own choices. */
export const CATALOG_SITES = ALIGNED_SITES

/** How many of an issue's teasers may come from the catalog. */
export const CATALOG_TEASERS_PER_ISSUE = 3

const MAX_PER_HOST = 40_000
const MAX_SITEMAPS = 150
const SHORTLIST = 40
const SHORTLIST_PER_SOURCE = 8

// ── From an address to an entry ───────────────────────────────────────────────

const NOT_AN_ARTICLE_RE =
  /\/(?:products?|collections?|shop|store|cart|checkout|account|my-account|login|register|tags?|categor(?:y|ies)|authors?|pages?|search|feed|privacy[^/]*|terms[^/]*|disclaimer|contact[^/]*|about[^/]*|careers|jobs|donate|events?|courses?|programs?|membership|subscribe|affiliate[^/]*|policies|directory|columnists|issues|downloads?|forms|ebook|webinars?|find-a-[^/]*)(?:\/|$)/i
const FILE_RE = /\.(?:jpe?g|png|gif|webp|svg|pdf|xml|md|css|js|mp4|mp3|zip)(?:$|\?)/i
const STOP = new Set(['the', 'and', 'for', 'with', 'your', 'you', 'that', 'this', 'from', 'are', 'how', 'what', 'why', 'when', 'can', 'not', 'our', 'out', 'into', 'about', 'after', 'before', 'more', 'most', 'does', 'have', 'has', 'its', 'their', 'them', 'than', 'then', 'will', 'own', 'new', 'get', 'aspx', 'html', 'htm', 'php'])

/** The words of an address's last part: ".../cervical-pillows-for-every-patient.aspx" → "cervical pillows for every patient". Pure. */
export function wordsOf(url: string): string {
  let path = ''
  try {
    path = decodeURIComponent(new URL(url).pathname)
  } catch {
    return ''
  }
  const last = path.split('/').filter(Boolean).pop() ?? ''
  return last
    .replace(/\.(?:aspx?|html?|php)$/i, '')
    .replace(/^\d+[-_]/, '')
    .replace(/[-_+.]+/g, ' ')
    .replace(/[^a-zA-Z0-9' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/** Is this address an article worth cataloguing? Not a shop, tag, account or file address, and its last part says something. Pure. */
export function isArticleAddress(url: string): boolean {
  if (!/^https?:\/\//i.test(url) || FILE_RE.test(url) || NOT_AN_ARTICLE_RE.test(url)) return false
  if (!CATALOG_SITES.includes(hostOf(url))) return false
  const words = wordsOf(url).split(' ').filter((w) => /[a-z]{3,}/.test(w))
  // "about", "blog", "articles" and the like are sections, not articles; a recording named by its date is none either.
  return words.length >= 3 && !/\bmp4\b/.test(wordsOf(url))
}

export interface SitemapEntry {
  url: string
  lastmod: Date | null
}

/** The addresses in one sitemap file, and the further sitemap files it points to. Pure. */
export function readSitemapXml(xml: string): { entries: SitemapEntry[]; more: string[] } {
  const loc = (block: string): string | null => (block.match(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)/i)?.[1] ?? null)?.replace(/&amp;/g, '&') ?? null
  if (/<sitemapindex/i.test(xml)) {
    const more = [...xml.matchAll(/<sitemap>([\s\S]*?)<\/sitemap>/gi)].map((m) => loc(m[1])).filter((u): u is string => !!u)
    return { entries: [], more }
  }
  const entries: SitemapEntry[] = []
  for (const m of xml.matchAll(/<url>([\s\S]*?)<\/url>/gi)) {
    const url = loc(m[1])
    if (!url) continue
    const mod = m[1].match(/<lastmod>\s*([^<\s]+)/i)?.[1]
    const date = mod ? new Date(mod) : null
    entries.push({ url, lastmod: date && !Number.isNaN(date.getTime()) ? date : null })
  }
  return { entries, more: [] }
}

export type FetchText = (url: string) => Promise<string | null>

/** A plain fetch with a time limit; null where the site does not answer with a page. */
export const plainFetch: FetchText = async (url) => {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 25_000)
    const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; sitemap-reader/1.0)', Accept: '*/*' } })
    clearTimeout(timer)
    return res.ok ? await res.text() : null
  } catch {
    return null
  }
}

/** Every article address a site lists in its sitemaps. Never throws. */
export async function siteArticles(host: string, fetchText: FetchText = plainFetch): Promise<SitemapEntry[]> {
  const robots = (await fetchText(`https://${host}/robots.txt`)) ?? ''
  const listed = [...robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1])
  const queue = listed.length ? listed : [`https://${host}/sitemap.xml`, `https://${host}/sitemap_index.xml`, `https://www.${host}/sitemap.xml`]
  const seen = new Set<string>()
  const found = new Map<string, SitemapEntry>()
  while (queue.length && seen.size < MAX_SITEMAPS && found.size < MAX_PER_HOST) {
    const next = queue.shift()!
    if (seen.has(next)) continue
    seen.add(next)
    const xml = await fetchText(next)
    if (!xml || !xml.includes('<')) continue
    const { entries, more } = readSitemapXml(xml)
    queue.push(...more)
    for (const e of entries) if (isArticleAddress(e.url) && !found.has(e.url)) found.set(e.url, e)
  }
  return [...found.values()].slice(0, MAX_PER_HOST)
}

/**
 * Read the sites' page lists and add the articles the catalog does not hold yet. Nothing is ever taken out: a page
 * that has gone is found out when it is read for a teaser. Returns what was found and added, site by site.
 */
export async function refreshCatalog(hosts: string[] = CATALOG_SITES, fetchText: FetchText = plainFetch): Promise<Array<{ host: string; listed: number; added: number }>> {
  const report: Array<{ host: string; listed: number; added: number }> = []
  for (const host of hosts) {
    let listed = 0
    let added = 0
    try {
      const entries = await siteArticles(host, fetchText)
      listed = entries.length
      for (let i = 0; i < entries.length; i += 1000) {
        const res = await prisma.teaserArticle.createMany({
          data: entries.slice(i, i + 1000).map((e) => ({ host, url: e.url, words: wordsOf(e.url), lastmod: e.lastmod })),
          skipDuplicates: true,
        })
        added += res.count
      }
    } catch (err) {
      logger.warn({ host, err }, '[newsletter/teaser-catalog] a site could not be read')
    }
    report.push({ host, listed, added })
  }
  logger.info({ sites: report.length, listed: report.reduce((n, r) => n + r.listed, 0), added: report.reduce((n, r) => n + r.added, 0) }, '[newsletter/teaser-catalog] catalog refreshed')
  return report
}

// ── From an angle to an article ───────────────────────────────────────────────

/** The words of an angle that are worth searching for, as a database search (any of them). Pure. */
export function searchTerms(angle: string): string[] {
  const words = angle.toLowerCase().replace(/[^a-z ]+/g, ' ').split(/\s+/).filter((w) => w.length >= 4 && !STOP.has(w))
  return [...new Set(words)].slice(0, 12)
}

export interface CatalogRow {
  id: string
  host: string
  url: string
  words: string
}

/** The catalog's best matches for an angle by their words: more of the angle's words first, less used first. */
export async function shortlist(angle: string): Promise<CatalogRow[]> {
  const terms = searchTerms(angle)
  if (!terms.length) return []
  const query = terms.join(' | ')
  const rows = await prisma.$queryRaw<CatalogRow[]>(
    Prisma.sql`select a.id, a.host, a.url, a.words
      from teaser_articles a, to_tsquery('english', ${query}) q
      where to_tsvector('english', a.words) @@ q
      order by ts_rank(to_tsvector('english', a.words), q) desc, a.uses asc, a.lastmod desc nulls last
      limit 400`,
  )
  // No source fills the shortlist alone.
  const perSource = new Map<string, number>()
  const out: CatalogRow[] = []
  for (const r of rows) {
    const s = sourceOf(r.url)
    const n = perSource.get(s) ?? 0
    if (n >= SHORTLIST_PER_SOURCE) continue
    perSource.set(s, n + 1)
    out.push(r)
    if (out.length >= SHORTLIST) break
  }
  return out
}

/** What the model answered, as positions in the shortlist. Pure. */
export function readPicks(data: unknown, size: number): number[] {
  const list = (data as { picks?: unknown } | null)?.picks
  if (!Array.isArray(list)) return []
  const out: number[] = []
  for (const x of list) {
    const n = typeof x === 'number' ? x : Number.parseInt(String(x), 10)
    if (Number.isInteger(n) && n >= 1 && n <= size && !out.includes(n)) out.push(n)
  }
  return out.slice(0, 3)
}

/** The catalog is switched on: not turned off by the environment, and its prompt row is there and active. */
export async function catalogSwitchedOn(): Promise<boolean> {
  if (process.env.NEWSLETTER_TEASER_CATALOG === 'off') return false
  const row = await resolvePromptByKey(CATALOG_PICK_KEY, {}).catch(() => null)
  return !!row?.isActive
}

/** The catalog is in use: switched on, and it holds articles. Never throws. */
export async function catalogOn(): Promise<boolean> {
  try {
    if (!(await catalogSwitchedOn())) return false
    return (await prisma.teaserArticle.count({ take: 1 })) > 0
  } catch {
    return false
  }
}

/**
 * Up to three catalog articles for an angle, in the order to read them: those of a source this issue has not used
 * yet first. Empty where the catalog has nothing about the angle. Never throws.
 */
export async function catalogCandidates(angle: string, industry: string, usedSources: Set<string>): Promise<string[]> {
  try {
    const rows = await shortlist(angle)
    if (!rows.length) return []
    const { data } = await runNewsletterJsonPrompt(CATALOG_PICK_KEY, {
      industry: industry || 'health and wellness',
      angle,
      articles: rows.map((r, i) => `${i + 1}. [${r.host}] ${r.words}`).join('\n'),
    })
    const urls = readPicks(data, rows.length).map((n) => rows[n - 1].url)
    return [...urls.filter((u) => !usedSources.has(sourceOf(u))), ...urls.filter((u) => usedSources.has(sourceOf(u)))]
  } catch (err) {
    logger.warn({ angle, err }, '[newsletter/teaser-catalog] the catalog could not be asked')
    return []
  }
}

/** Note that an article was used for a teaser, so that the next angle prefers one that was not. Never throws. */
export async function noteCatalogUse(url: string): Promise<void> {
  await prisma.teaserArticle.updateMany({ where: { url }, data: { uses: { increment: 1 } } }).catch(() => {})
}
