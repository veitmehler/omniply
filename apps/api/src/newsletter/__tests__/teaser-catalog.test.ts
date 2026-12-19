import { beforeEach, describe, expect, it, vi } from 'vitest'

// Veit, 2026-12-19: "extract from the sites that I suggested ... all the articles that they have published, and
// then we have an AI analyze which one would be applicable for the angle that we need." The catalog holds every
// article address of his own sites; for an angle the database shortlists by words, a small model picks, and the
// page is still read and checked before it is used.
const jsonPrompt = vi.fn()
const resolve = vi.fn()
const search = vi.fn()
const status = vi.fn()
const scrape = vi.fn()
const count = vi.fn()
const createMany = vi.fn()
const updateMany = vi.fn()
const queryRaw = vi.fn()
vi.mock('@omniply/shared', () => ({
  prisma: {
    teaserArticle: { count: (...a: unknown[]) => count(...a), createMany: (...a: unknown[]) => createMany(...a), updateMany: (...a: unknown[]) => updateMany(...a) },
    $queryRaw: (...a: unknown[]) => queryRaw(...a),
  },
}))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../lib/prompt-resolver', () => ({ resolvePromptByKey: (...a: unknown[]) => resolve(...a) }))
vi.mock('../../lib/system-keys', () => ({ getSystemApiKey: vi.fn() }))
vi.mock('../llm', () => ({ runNewsletterJsonPrompt: (...a: unknown[]) => jsonPrompt(...a), runNewsletterPrompt: vi.fn(), runNewsletterWriterJson: vi.fn() }))
vi.mock('../oxylabs', () => ({ isOxylabsConfigured: vi.fn(async () => true), googleSearch: (...a: unknown[]) => search(...a), urlStatus: (...a: unknown[]) => status(...a), scrapeUrl: (...a: unknown[]) => scrape(...a), youtubeSearch: vi.fn() }))
vi.mock('../image-overlay', () => ({ overlayPlayButton: vi.fn(), overlayTitleBanner: vi.fn(), vtoken: vi.fn() }))
vi.mock('../calendar-routing', () => ({ specializationLabel: vi.fn(async () => 'Family Care') }))

import {
  CATALOG_PICK_KEY,
  CATALOG_WORDS_KEY,
  CATALOG_WORDS_PROMPT,
  angleWords,
  readWords,
  CATALOG_PICK_PROMPT,
  CATALOG_SITES,
  CATALOG_TEASERS_PER_ISSUE,
  catalogCandidates,
  catalogOn,
  catalogSwitchedOn,
  isArticleAddress,
  readPicks,
  readSitemapXml,
  refreshCatalog,
  searchTerms,
  shortlist,
  siteArticles,
  termQuery,
  termWeight,
  wordsOf,
} from '../teaser-catalog'
import { ALIGNED_SITES } from '../teaser-sites'
import { TEASER_SOURCE_CHECK_KEY, APPROVED_SITE_NOTE } from '../teaser-source'
import { researchTeaserSources } from '../research'
import { teaserCatalogRefreshHandler } from '../../handlers/teaser-catalog-refresh'

const page = (title: string) => ({ html: `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>A long enough paragraph about sleeping well on a good pillow for the reader.</p></body></html>` })
const row = (n: number, host: string, words: string) => ({ id: `id${n}`, host, url: `https://${host}/articles/${words.replace(/ /g, '-')}`, words })
const voice = { industry: 'Chiropractic', specializationKey: null }
const topic = (b: string[]) => ({ id: 't1', bullet1: b[0] ?? '', bullet2: b[1] ?? '', bullet3: b[2] ?? '' }) as never

/** The catalog holds these rows; every word of an angle is in ten of its thousand articles unless `inArticles` says otherwise. */
function catalogHas(rows: unknown[], inArticles: Record<string, number> = {}) {
  count.mockResolvedValue(1000)
  queryRaw.mockImplementation(async (sql: { strings: string[]; values: unknown[] }) =>
    sql.strings.join('').includes('unnest') ? (sql.values[0] as string[]).map((q) => ({ q, n: inArticles[q] ?? 10 })) : rows,
  )
}

/** The pick model answers with `picks`; the page check with `verdict`. */
function answers(picks: number[] | ((angle: string) => number[]), verdict: string | ((url: string) => string) = 'ok', words: string[] = []) {
  jsonPrompt.mockImplementation(async (key: string, vars: { angle?: string; url?: string }) => {
    if (key === CATALOG_WORDS_KEY) return { data: { words }, response: { cost: 0.0002 } }
    if (key === CATALOG_PICK_KEY) return { data: { picks: typeof picks === 'function' ? picks(String(vars.angle)) : picks }, response: { cost: 0.0005 } }
    if (key === TEASER_SOURCE_CHECK_KEY) return { data: { verdict: typeof verdict === 'function' ? verdict(String(vars.url)) : verdict, why: 'because' }, response: { cost: 0.001 } }
    return { data: {}, response: { cost: 0 } }
  })
}

beforeEach(() => {
  for (const f of [jsonPrompt, resolve, search, status, scrape, count, createMany, updateMany, queryRaw]) f.mockReset()
  resolve.mockResolvedValue({ isActive: true })
  status.mockResolvedValue(200)
  scrape.mockImplementation(async (u: string) => page(`Article at ${u}`))
  count.mockResolvedValue(5)
  createMany.mockImplementation(async ({ data }: { data: unknown[] }) => ({ count: data.length }))
  updateMany.mockResolvedValue({ count: 1 })
  catalogHas([])
  search.mockResolvedValue([])
  answers([])
  delete process.env.NEWSLETTER_TEASER_CATALOG
  delete process.env.NEWSLETTER_TEASER_SITES
})

describe('from an address to a catalog entry', () => {
  it('reads what an article is about from the last part of its address', () => {
    expect(wordsOf('https://www.dynamicchiropractic.com/article/58211-cervical-pillows-for-every-patient')).toBe('cervical pillows for every patient')
    expect(wordsOf('https://articles.mercola.com/sites/articles/archive/2026/03/14/magnesium-and-sleep.aspx')).toBe('magnesium and sleep')
    expect(wordsOf('https://drhyman.com/blogs/content/How_To_Calm%20Inflammation/')).toBe('how to calm inflammation')
    expect(wordsOf('not an address')).toBe('')
  })
  it("keeps articles of the owner's sites and leaves out shops, sections, files and other sites", () => {
    expect(isArticleAddress('https://drhyman.com/blogs/content/how-to-calm-inflammation')).toBe(true)
    expect(isArticleAddress('https://articles.mercola.com/sites/articles/archive/2026/03/14/magnesium-and-sleep.aspx')).toBe(true)
    expect(isArticleAddress('https://drhyman.com/products/gut-food-powder')).toBe(false)
    expect(isArticleAddress('https://draxe.com/category/nutrition/')).toBe(false)
    expect(isArticleAddress('https://draxe.com/about-dr-josh-axe/')).toBe(false)
    expect(isArticleAddress('https://draxe.com/nutrition/')).toBe(false)
    expect(isArticleAddress('https://drhyman.com/cdn/how-to-calm-inflammation.pdf')).toBe(false)
    expect(isArticleAddress('https://www.icpa4kids.com/events/a-weekend-seminar-in-denver')).toBe(false)
    expect(isArticleAddress('https://drjockers.com/episode-532-5-dangerous-foods-that-drive-inflammation/')).toBe(false)
    expect(isArticleAddress('https://chriskresser.com/a-podcast-on-sleep-and-recovery/')).toBe(false)
    // A site that is not one of his own is not catalogued, whatever the page.
    expect(isArticleAddress('https://www.healthline.com/health/how-to-calm-inflammation')).toBe(false)
    expect(CATALOG_SITES).toEqual(ALIGNED_SITES)
  })
  it('reads a page list, and a list of page lists', () => {
    const index = readSitemapXml('<sitemapindex><sitemap><loc>https://draxe.com/post-sitemap1.xml</loc></sitemap><sitemap><loc><![CDATA[https://draxe.com/post-sitemap2.xml?a=1&amp;b=2]]></loc></sitemap></sitemapindex>')
    expect(index.entries).toEqual([])
    expect(index.more).toEqual(['https://draxe.com/post-sitemap1.xml', 'https://draxe.com/post-sitemap2.xml?a=1&b=2'])
    const list = readSitemapXml('<urlset><url><loc> https://draxe.com/health/benefits-of-walking-daily/ </loc><lastmod>2026-11-02T10:00:00+00:00</lastmod></url><url><loc>https://draxe.com/health/sleep-and-back-pain/</loc><lastmod>never</lastmod></url></urlset>')
    expect(list.more).toEqual([])
    expect(list.entries.map((e) => e.url)).toEqual(['https://draxe.com/health/benefits-of-walking-daily/', 'https://draxe.com/health/sleep-and-back-pain/'])
    expect(list.entries[0].lastmod?.toISOString()).toBe('2026-11-02T10:00:00.000Z')
    expect(list.entries[1].lastmod).toBeNull()
  })
})

describe("reading a site's articles", () => {
  const files: Record<string, string> = {
    'https://draxe.com/robots.txt': 'User-agent: *\nSitemap: https://draxe.com/sitemap_index.xml\n',
    'https://draxe.com/sitemap_index.xml': '<sitemapindex><sitemap><loc>https://draxe.com/post-sitemap1.xml</loc></sitemap><sitemap><loc>https://draxe.com/gone.xml</loc></sitemap></sitemapindex>',
    'https://draxe.com/post-sitemap1.xml':
      '<urlset><url><loc>https://draxe.com/health/benefits-of-walking-daily/</loc></url><url><loc>https://draxe.com/health/benefits-of-walking-daily/</loc></url><url><loc>https://draxe.com/category/nutrition/</loc></url><url><loc>https://draxe.com/health/sleep-and-back-pain/</loc></url></urlset>',
  }
  const fetchText = vi.fn(async (u: string) => files[u] ?? null)

  it('follows the page lists the site names itself, takes each article once and survives a list that is gone', async () => {
    const found = await siteArticles('draxe.com', fetchText)
    expect(found.map((e) => e.url)).toEqual(['https://draxe.com/health/benefits-of-walking-daily/', 'https://draxe.com/health/sleep-and-back-pain/'])
  })
  it('tries the usual addresses where the site names no page list, and gives nothing for a site that does not answer', async () => {
    const asked: string[] = []
    expect(await siteArticles('drweil.com', async (u) => (asked.push(u), null))).toEqual([])
    expect(asked).toEqual(['https://drweil.com/robots.txt', 'https://drweil.com/sitemap.xml', 'https://drweil.com/sitemap_index.xml', 'https://www.drweil.com/sitemap.xml'])
  })
  it('adds what the catalog does not hold yet and never takes anything out', async () => {
    createMany.mockResolvedValueOnce({ count: 1 })
    const report = await refreshCatalog(['draxe.com', 'drweil.com'], fetchText, null)
    expect(report).toEqual([
      { host: 'draxe.com', listed: 2, added: 1 },
      { host: 'drweil.com', listed: 0, added: 0 },
    ])
    expect(createMany).toHaveBeenCalledTimes(1)
    const sent = createMany.mock.calls[0][0] as { data: Array<{ host: string; url: string; words: string }>; skipDuplicates: boolean }
    expect(sent.skipDuplicates).toBe(true)
    expect(sent.data[0]).toMatchObject({ host: 'draxe.com', url: 'https://draxe.com/health/benefits-of-walking-daily/', words: 'benefits of walking daily' })
  })
  it("reads a site through the fetching service where it refuses the server's own request (Mercola)", async () => {
    scrape.mockImplementation(async (u: string) => (files[u.replace('articles.mercola.com', 'draxe.com')] ? { statusCode: 200, html: files[u.replace('articles.mercola.com', 'draxe.com')].replace(/draxe\.com/g, 'articles.mercola.com') } : { statusCode: 403, html: '<html>Just a moment...</html>' }))
    const report = await refreshCatalog(['articles.mercola.com', 'drruscio.com'], async () => null)
    expect(report).toEqual([
      { host: 'articles.mercola.com', listed: 2, added: 2, via: 'service' },
      { host: 'drruscio.com', listed: 0, added: 0 },
    ])
    // The service is not asked for a site that answers the plain request.
    scrape.mockClear()
    await refreshCatalog(['draxe.com'], fetchText)
    expect(scrape).not.toHaveBeenCalled()
  })
  it('goes on with the next site when one fails', async () => {
    createMany.mockRejectedValueOnce(new Error('database away'))
    const report = await refreshCatalog(['draxe.com', 'draxe.com'], fetchText)
    expect(report.map((r) => r.added)).toEqual([0, 2])
  })
})

describe('the weekly refresh', () => {
  it('reads nothing while the catalog is off', async () => {
    resolve.mockResolvedValue(null)
    await teaserCatalogRefreshHandler()
    expect(createMany).not.toHaveBeenCalled()
    resolve.mockResolvedValue({ isActive: true })
    process.env.NEWSLETTER_TEASER_CATALOG = 'off'
    expect(await catalogSwitchedOn()).toBe(false)
    await teaserCatalogRefreshHandler()
    expect(createMany).not.toHaveBeenCalled()
  })
})

describe('from an angle to an article', () => {
  it('searches the catalog for the words of the angle that say something', () => {
    expect(searchTerms('Bringing your own ergonomic pillow when you travel')).toEqual(['bringing', 'ergonomic', 'pillow', 'travel'])
    expect(searchTerms('How to sit?')).toEqual([])
  })
  it("has a small model name the words of the angle's main subject, and searches the catalog with them", async () => {
    expect(CATALOG_WORDS_PROMPT).toContain('{{angle}}')
    expect(CATALOG_WORDS_PROMPT).toContain('the main subject of the angle and its closest synonyms, not the details around it')
    expect(readWords({ words: ['Pillow', 'pillows', 'neck pain', 'the', 'pillow', 'sleep', 'travel', 'cervical', 'rest'] })).toEqual(['pillow', 'pillows', 'neck', 'pain', 'sleep', 'travel'])
    expect(readWords({ words: 'pillow' })).toEqual([])
    answers([], 'ok', ['inflammation', 'foods', 'diet'])
    expect(await angleWords('Foods that calm inflammation after a long drive', 'Chiropractic')).toEqual(['inflammation', 'foods', 'diet'])
    catalogHas([row(1, 'draxe.com', 'anti inflammatory foods list')])
    await catalogCandidates('Foods that calm inflammation after a long drive', 'Chiropractic', new Set())
    expect((queryRaw.mock.calls[0][0] as { values: unknown[] }).values).toEqual([['inflammation:*', 'foods', 'diet']])
  })
  it("falls back to the angle's own words where the model names none, fails, or its prompt row is missing", async () => {
    answers([], 'ok', [])
    expect(await angleWords('Bringing your own ergonomic pillow', 'Chiropractic')).toEqual(['bringing', 'ergonomic', 'pillow'])
    jsonPrompt.mockRejectedValue(new Error('model away'))
    expect(await angleWords('Bringing your own ergonomic pillow', 'Chiropractic')).toEqual(['bringing', 'ergonomic', 'pillow'])
    jsonPrompt.mockClear()
    resolve.mockImplementation(async (key: string) => (key === CATALOG_WORDS_KEY ? null : { isActive: true }))
    expect(await angleWords('Bringing your own ergonomic pillow', 'Chiropractic')).toEqual(['bringing', 'ergonomic', 'pillow'])
    expect(jsonPrompt).not.toHaveBeenCalled()
  })
  it('asks for a long word by its start and lets a rare word count for more than a common one', () => {
    expect(termQuery('inflammation')).toBe('inflammation:*')
    expect(termQuery('stairs')).toBe('stairs:*')
    expect(termQuery('tree')).toBe('tree')
    // "pillow" is in 12 of 53,000 articles, "health" in 2,600.
    expect(termWeight(12, 53_000)).toBeGreaterThan(termWeight(2_600, 53_000) * 2)
    expect(termWeight(0, 53_000)).toBe(0)
    expect(termWeight(53_000, 53_000)).toBe(0.1)
  })
  it('asks the database for any of those words, and lets no source fill the shortlist alone', async () => {
    catalogHas([...Array.from({ length: 20 }, (_, i) => row(i, 'articles.mercola.com', `pillow article number ${i}`)), row(90, 'mercola.com', 'another pillow article here'), row(91, 'drhyman.com', 'travel pillow and sleep'), row(92, 'drjockers.com', 'episode 532 the best pillow'), row(93, 'drhyman.com', 'travel pillow and sleep')], { 'bringing:*': 300, 'ergonomic:*': 20, 'pillow:*': 0 })
    const list = await shortlist(['bringing', 'ergonomic', 'pillow'])
    // Mercola's two addresses are one source: eight of its articles at most.
    expect(list.filter((r) => r.host.endsWith('mercola.com'))).toHaveLength(8)
    expect(list.map((r) => r.host)).toContain('drhyman.com')
    // The same article under a second address is listed once.
    expect(list.filter((r) => r.host === 'drhyman.com')).toHaveLength(1)
    // A podcast episode that an older rule let into the catalog is passed over.
    expect(list.map((r) => r.host)).not.toContain('drjockers.com')
    const [asked, ranked] = queryRaw.mock.calls.map((c) => c[0] as { values: unknown[] })
    expect(asked.values).toEqual([['bringing:*', 'ergonomic:*', 'pillow:*']])
    // A word no article has is left out of the search; the rarer of the others counts for more.
    expect(ranked.values[0]).toBe('bringing:* | ergonomic:*')
    const weights = ranked.values.filter((v) => typeof v === 'number') as number[]
    expect(weights).toHaveLength(2)
    expect(weights[1]).toBeGreaterThan(weights[0] * 2)
    queryRaw.mockClear()
    expect(await shortlist([])).toEqual([])
    expect(queryRaw).not.toHaveBeenCalled()
  })
  it('reads the picks of the model as places in the shortlist, at most three, each once', () => {
    expect(readPicks({ picks: [3, '17', 3, 0, 41, 2, 5] }, 40)).toEqual([3, 17, 2])
    expect(readPicks({ picks: 'none' }, 40)).toEqual([])
    expect(readPicks(null, 40)).toEqual([])
  })
  it('tells the model what counts as a match and that none is a good answer', () => {
    expect(CATALOG_PICK_PROMPT).toContain('{{industry}}')
    expect(CATALOG_PICK_PROMPT).toContain('{{angle}}')
    expect(CATALOG_PICK_PROMPT).toContain('{{articles}}')
    expect(CATALOG_PICK_PROMPT).toContain('an empty list is a good answer')
    expect(CATALOG_PICK_PROMPT).toContain('It does not have to match every detail')
    expect(CATALOG_PICK_PROMPT).toContain('Leave out what is written for practitioners')
    // Veit, 2026-12-19: "A buying guide would be fine, but a product page of a single supplement ... would not be."
    expect(CATALOG_PICK_PROMPT).toContain('pages that present one single product, a course or an event. A buying guide that compares several products is fine.')
    expect(CATALOG_PICK_PROMPT).toContain('{"picks": [3, 17]}')
  })
  it('gives the picked articles in order', async () => {
    catalogHas([row(1, 'drhyman.com', 'travel pillow and sleep'), row(2, 'draxe.com', 'best pillow for neck pain'), row(3, 'drweil.com', 'tea tree oil uses')])
    answers([2, 1])
    expect(await catalogCandidates('ergonomic pillow', 'Chiropractic', new Set())).toEqual(['https://draxe.com/articles/best-pillow-for-neck-pain', 'https://drhyman.com/articles/travel-pillow-and-sleep'])
    const vars = jsonPrompt.mock.calls.find((c) => c[0] === CATALOG_PICK_KEY)![1] as { articles: string; industry: string }
    expect(vars.articles).toBe('1. [drhyman.com] travel pillow and sleep\n2. [draxe.com] best pillow for neck pain\n3. [drweil.com] tea tree oil uses')
    expect(vars.industry).toBe('Chiropractic')
  })
  // Veit, 2026-12-19: all three teasers of an issue may come from his sites, "but only one per website".
  it('leaves a website the issue links to already out of the choice: the pick is made among the other sites', async () => {
    catalogHas([row(1, 'articles.mercola.com', 'travel pillow and sleep'), row(2, 'draxe.com', 'best pillow for neck pain'), row(3, 'mercola.com', 'pillow height matters')])
    answers([1])
    expect(await catalogCandidates('ergonomic pillow', 'Chiropractic', new Set(['mercola.com']))).toEqual(['https://draxe.com/articles/best-pillow-for-neck-pain'])
    const vars = jsonPrompt.mock.calls.find((c) => c[0] === CATALOG_PICK_KEY)![1] as { articles: string }
    expect(vars.articles).toBe('1. [draxe.com] best pillow for neck pain')
    // Nothing but the used website has the article: the catalog gives nothing and the search takes over.
    jsonPrompt.mockClear()
    catalogHas([row(1, 'articles.mercola.com', 'travel pillow and sleep')])
    expect(await catalogCandidates('ergonomic pillow', 'Chiropractic', new Set(['mercola.com']))).toEqual([])
    expect(jsonPrompt.mock.calls.some((c) => c[0] === CATALOG_PICK_KEY)).toBe(false)
  })
  it('gives nothing, without asking for a pick, where the catalog has no article with the words; and nothing where the model fails', async () => {
    expect(await catalogCandidates('ergonomic pillow', 'Chiropractic', new Set())).toEqual([])
    expect(jsonPrompt.mock.calls.some((c) => c[0] === CATALOG_PICK_KEY)).toBe(false)
    catalogHas([row(1, 'drhyman.com', 'travel pillow and sleep')])
    jsonPrompt.mockRejectedValue(new Error('model away'))
    expect(await catalogCandidates('ergonomic pillow', 'Chiropractic', new Set())).toEqual([])
  })
  it('is in use only with its prompt row, with articles in it, and not switched off', async () => {
    expect(await catalogOn()).toBe(true)
    count.mockResolvedValue(0)
    expect(await catalogOn()).toBe(false)
    count.mockRejectedValue(new Error('no such table'))
    expect(await catalogOn()).toBe(false)
    count.mockResolvedValue(5)
    resolve.mockResolvedValue({ isActive: false })
    expect(await catalogOn()).toBe(false)
    resolve.mockResolvedValue({ isActive: true })
    process.env.NEWSLETTER_TEASER_CATALOG = 'off'
    expect(await catalogOn()).toBe(false)
  })
})

describe('a teaser from the catalog', () => {
  const rows = [row(1, 'drhyman.com', 'travel pillow and sleep'), row(2, 'draxe.com', 'best pillow for neck pain'), row(3, 'drjockers.com', 'pillow height and posture')]

  it('comes before any web search: the picked page is read, checked as one of his own sites, and counted as used', async () => {
    catalogHas(rows)
    answers([2, 1])
    const out = await researchTeaserSources(topic(['ergonomic pillow']), voice)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ url: 'https://draxe.com/articles/best-pillow-for-neck-pain', from: 'catalog', bullet: 'ergonomic pillow' })
    expect(search).not.toHaveBeenCalled()
    const check = jsonPrompt.mock.calls.find((c) => c[0] === TEASER_SOURCE_CHECK_KEY)![1] as { siteNote: string }
    expect(check.siteNote).toBe(APPROVED_SITE_NOTE)
    expect(updateMany).toHaveBeenCalledWith({ where: { url: 'https://draxe.com/articles/best-pillow-for-neck-pain' }, data: { uses: { increment: 1 } } })
  })
  it('takes the next pick when the first page is turned down or cannot be read', async () => {
    catalogHas(rows)
    answers([1, 2, 3], (url) => (url.includes('drhyman.com') ? 'shop' : 'ok'))
    scrape.mockImplementation(async (u: string) => {
      if (u.includes('draxe.com')) throw new Error('page gone')
      return page(`Article at ${u}`)
    })
    const out = await researchTeaserSources(topic(['ergonomic pillow']), voice)
    expect(out[0]).toMatchObject({ url: 'https://drjockers.com/articles/pillow-height-and-posture', from: 'catalog' })
    expect(updateMany).toHaveBeenCalledTimes(1)
  })
  it('falls back to the search inside the trusted list where the catalog has nothing fit', async () => {
    catalogHas(rows)
    answers([])
    search.mockImplementation(async (q: string) => (q.includes('site:healthline.com') ? ['https://www.healthline.com/health/pillow'] : []))
    const out = await researchTeaserSources(topic(['ergonomic pillow']), voice)
    expect(out[0]).toMatchObject({ url: 'https://www.healthline.com/health/pillow', from: 'list' })
    expect(updateMany).not.toHaveBeenCalled()
  })
  it('gives each teaser of an issue another website, and all three may come from the catalog', async () => {
    catalogHas(rows)
    // The model always takes the first article it is shown: the websites already used are no longer among them.
    answers([1])
    const out = await researchTeaserSources(topic(['ergonomic pillow', 'pillow for travel', 'pillow height']), voice)
    expect(out.map((t) => new URL(t.url).hostname)).toEqual(['drhyman.com', 'draxe.com', 'drjockers.com'])
    expect(out.every((t) => t.from === 'catalog')).toBe(true)
    expect(CATALOG_TEASERS_PER_ISSUE).toBe(3)
  })
  it('is left out entirely while it is off or empty: the search runs as before', async () => {
    count.mockResolvedValue(0)
    search.mockImplementation(async (q: string) => (q.includes('site:healthline.com') ? ['https://www.healthline.com/health/pillow'] : []))
    const out = await researchTeaserSources(topic(['ergonomic pillow']), voice)
    expect(out[0]).toMatchObject({ from: 'list' })
    expect(queryRaw).not.toHaveBeenCalled()
    expect(jsonPrompt.mock.calls.some((c) => c[0] === CATALOG_PICK_KEY)).toBe(false)
  })
})
