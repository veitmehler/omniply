import { beforeEach, describe, expect, it, vi } from 'vitest'

// A teaser's article is looked for inside a list of trusted sites first (Veit, 2026-12-19). On 45 real angles the
// search inside the list found a fit article for 43; the open search is the fallback for the rest.
const jsonPrompt = vi.fn()
const prompt = vi.fn()
const resolve = vi.fn()
const search = vi.fn()
const status = vi.fn()
const scrape = vi.fn()
vi.mock('@omniply/shared', () => ({ prisma: {} }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../lib/prompt-resolver', () => ({ resolvePromptByKey: (...a: unknown[]) => resolve(...a) }))
vi.mock('../../lib/system-keys', () => ({ getSystemApiKey: vi.fn() }))
vi.mock('../llm', () => ({ runNewsletterJsonPrompt: (...a: unknown[]) => jsonPrompt(...a), runNewsletterPrompt: (...a: unknown[]) => prompt(...a), runNewsletterWriterJson: vi.fn() }))
vi.mock('../oxylabs', () => ({ isOxylabsConfigured: vi.fn(async () => true), googleSearch: (...a: unknown[]) => search(...a), urlStatus: (...a: unknown[]) => status(...a), scrapeUrl: (...a: unknown[]) => scrape(...a), youtubeSearch: vi.fn() }))
vi.mock('../image-overlay', () => ({ overlayPlayButton: vi.fn(), overlayTitleBanner: vi.fn(), vtoken: vi.fn() }))
vi.mock('../calendar-routing', () => ({ specializationLabel: vi.fn(async () => 'Family Care') }))

import { ALIGNED_SITES, BROAD_SITES, CORE_SITES, MAX_SITE_SEARCHES, MAX_TRUSTED_TRIES, SPECIALIST_SITES, TRUSTED_SITES, hostOf, onAlignedSite, onTrustedSite, shuffled, siteGroupsFor, siteQuery, sourceOf, trustedCandidates } from '../teaser-sites'
import { APPROVED_SITE_NOTE, TEASER_SOURCE_CHECK_PROMPT } from '../teaser-source'
import { researchTeaserSources } from '../research'

const page = (title: string) => ({ html: `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>A long enough paragraph about stretching at a desk for the reader.</p></body></html>` })
const verdict = (v: string) => ({ data: { verdict: v, why: 'because' }, response: { cost: 0.001 } })
const voice = { industry: 'Chiropractic', specializationKey: null }

beforeEach(() => {
  for (const f of [jsonPrompt, prompt, resolve, search, status, scrape]) f.mockReset()
  resolve.mockResolvedValue({ isActive: true })
  status.mockResolvedValue(200)
  scrape.mockImplementation(async (u: string) => page(`Article at ${u}`))
  jsonPrompt.mockResolvedValue(verdict('ok'))
  delete process.env.NEWSLETTER_TEASER_SITES
})

describe('the list of trusted sites', () => {
  it('has every site once, as a bare address', () => {
    expect(new Set(TRUSTED_SITES).size).toBe(TRUSTED_SITES.length)
    for (const s of TRUSTED_SITES) expect(s).toMatch(/^[a-z0-9.-]+\.[a-z]{2,}$/)
    expect(TRUSTED_SITES.some((s) => s.startsWith('www.'))).toBe(false)
    expect(TRUSTED_SITES.length).toBeGreaterThan(100)
  })
  it('takes an address exactly: nothing else under a listed name gets in', () => {
    expect(onTrustedSite('https://www.health.harvard.edu/staying-healthy/stretching')).toBe(true)
    expect(onTrustedSite('https://my.clevelandclinic.org/health/articles/neck')).toBe(true)
    expect(onTrustedSite('https://www.healthline.com/health/neck-pain')).toBe(true)
    // The research-paper archive and the astrophysics database that came in under "nih.gov" and "harvard.edu".
    expect(onTrustedSite('https://pmc.ncbi.nlm.nih.gov/articles/PMC123/')).toBe(false)
    expect(onTrustedSite('https://ui.adsabs.harvard.edu/abs/2020')).toBe(false)
    expect(onTrustedSite('https://consultqd.clevelandclinic.org/for-physicians')).toBe(false)
    expect(onTrustedSite('https://www.chirovb.com/heat')).toBe(false)
    expect(onTrustedSite('not a url')).toBe(false)
  })
  it('leaves out the sites that argue against the profession, a practice, and the pages that block our reader', () => {
    for (const s of ['sciencebasedmedicine.org', 'quackwatch.org', 'painscience.com', 'choosept.com', 'nytimes.com', 'health.com', 'thekitchn.com', 'bannerhealth.com']) expect(TRUSTED_SITES).not.toContain(s)
  })
})

// Veit, 2026-12-19: "Dr. Mercola's website, Dr. Hyman's website ... Anything in that kind of direction should be
// allowed. These are sites of chiropractors or osteopaths that do have the credibility for health articles".
describe("the owner's own choice of sources", () => {
  it('is on the list', () => {
    for (const s of ['articles.mercola.com', 'mercola.com', 'drhyman.com', 'draxe.com', 'drweil.com', 'osteopathic.org']) {
      expect(ALIGNED_SITES).toContain(s)
      expect(onTrustedSite(`https://${s}/an-article`)).toBe(true)
      expect(onAlignedSite(`https://www.${s}/an-article`)).toBe(true)
    }
    expect(onAlignedSite('https://www.healthline.com/health/neck-pain')).toBe(false)
  })
  it('is not turned down by the check for who runs the site or what it sells: the check is told so, and still judges the page', async () => {
    expect(TEASER_SOURCE_CHECK_PROMPT).toContain('URL: {{url}}{{siteNote}}')
    expect(APPROVED_SITE_NOTE).toContain('Do not answer "practice" or "shop" because of who runs the site or what else it sells.')
    // Veit, 2026-12-19: "A buying guide would be fine, but a product page of a single supplement ... would not be."
    expect(APPROVED_SITE_NOTE).toContain('a page that presents or sells one single product (one supplement, one device) and a store page are still "shop"')
    expect(APPROVED_SITE_NOTE).toContain('a buying guide or roundup that compares several products is an article')
    search.mockImplementation(async (q: string) => (q.includes('site:healthline.com') ? ['https://www.healthline.com/sleep'] : q.includes('site:') ? ['https://www.drhyman.com/blog/sleep'] : []))
    await researchTeaserSources({ id: 't1', bullet1: 'better sleep', bullet2: 'neck stretches', bullet3: '' } as never, voice)
    const notes = jsonPrompt.mock.calls.map((c) => [String((c[1] as { url: string }).url), (c[1] as { siteNote: string }).siteNote])
    expect(notes.find((n) => n[0].includes('drhyman.com'))?.[1]).toBe(APPROVED_SITE_NOTE)
    expect(notes.find((n) => n[0].includes('healthline.com'))?.[1]).toBe('')
  })
})

describe('which sites are searched for an angle', () => {
  it("searches the six core sites first, the owner's own choices second, and more broad and specialist sites third", () => {
    const [core, own, rest] = siteGroupsFor('stretches for a stiff neck')
    expect(core.slice(0, 6)).toEqual(CORE_SITES)
    expect(core).toHaveLength(8)
    expect(core.slice(6).every((s) => BROAD_SITES.includes(s) && !CORE_SITES.includes(s))).toBe(true)
    expect(own).toHaveLength(8)
    expect(own.every((s) => ALIGNED_SITES.includes(s))).toBe(true)
    expect(rest.filter((s) => BROAD_SITES.includes(s))).toHaveLength(4)
    expect(rest.filter((s) => SPECIALIST_SITES.includes(s))).toHaveLength(4)
    expect(new Set([...core, ...own, ...rest]).size).toBe(24)
    // The same angle, the same sites.
    expect(siteGroupsFor('stretches for a stiff neck')).toEqual([core, own, rest])
    expect(MAX_SITE_SEARCHES).toBe(3)
  })
  it('takes other sites beside the core for another angle', () => {
    const seconds = new Set(['neck stretches', 'safe lifting', 'better sleep', 'desk posture', 'walking on ice', 'travel stiffness'].map((a) => siteGroupsFor(a)[1].join(',')))
    expect(seconds.size).toBeGreaterThan(4)
    expect(shuffled([1, 2, 3, 4, 5, 6, 7, 8], 'a')).not.toEqual(shuffled([1, 2, 3, 4, 5, 6, 7, 8], 'b'))
    expect([...shuffled([1, 2, 3, 4, 5], 'x')].sort()).toEqual([1, 2, 3, 4, 5])
  })
  it('asks the web search for the angle inside those sites', () => {
    expect(siteQuery('  safe   lifting ', ['healthline.com', 'osha.gov'])).toBe('safe lifting (site:healthline.com OR site:osha.gov)')
  })
  it("reads the results of the core search and of the owner's sites in turn, keeps only listed pages, and leaves out a site the issue has used", async () => {
    const web = vi.fn(async (q: string) =>
      q.includes('site:healthline.com')
        ? ['https://www.healthline.com/a', 'https://pmc.ncbi.nlm.nih.gov/x', 'https://www.webmd.com/b', 'https://www.health.harvard.edu/c']
        : ['https://www.drhyman.com/blog/d', 'https://draxe.com/e'],
    )
    const cands = await trustedCandidates('neck', new Set(['healthline.com']), web)
    // Two searches were enough: the third one is only for an angle the first two have too little on.
    expect(web).toHaveBeenCalledTimes(2)
    expect(cands.length).toBeLessThanOrEqual(MAX_TRUSTED_TRIES)
    expect(cands.map(hostOf)).toEqual(['drhyman.com', 'webmd.com', 'draxe.com', 'health.harvard.edu'])
  })
  it('searches a third group when the first two gave too little, and survives a search that fails', async () => {
    const web = vi.fn(async (q: string) => {
      if (q.includes('site:healthline.com')) throw new Error('down')
      if (q.includes('site:drhyman.com') || q.includes('site:mercola.com') || q.includes('site:draxe.com') || q.includes('site:osteopathic.org')) return []
      return ['https://www.nhs.uk/b']
    })
    const cands = await trustedCandidates('neck', new Set(), web)
    expect(web).toHaveBeenCalledTimes(MAX_SITE_SEARCHES)
    expect(cands.every((u) => onTrustedSite(u))).toBe(true)
  })
})

describe('one source per issue', () => {
  it('takes the two Cleveland Clinic addresses, and the two Mercola ones, for one source each', () => {
    expect(sourceOf('https://health.clevelandclinic.org/a')).toBe('clevelandclinic.org')
    expect(sourceOf('https://my.clevelandclinic.org/health/b')).toBe('clevelandclinic.org')
    expect(sourceOf('https://articles.mercola.com/sites/articles/archive/2026/12/01/x.aspx')).toBe('mercola.com')
    expect(sourceOf('https://www.healthline.com/health/c')).toBe('healthline.com')
    expect(sourceOf('https://www.betterhealth.vic.gov.au/d')).toBe('vic.gov.au')
    expect(sourceOf('https://www.nhs.uk/e')).toBe('nhs.uk')
  })
  // Veit, 2026-12-19: "only one per website".
  it('does not offer a second page of a source the issue has used', async () => {
    const web = vi.fn(async (q: string) => (q.includes('site:healthline.com') ? ['https://my.clevelandclinic.org/health/a', 'https://www.webmd.com/b', 'https://health.clevelandclinic.org/c'] : []))
    const cands = await trustedCandidates('neck', new Set(['clevelandclinic.org']), web)
    expect(cands.map(hostOf)).toEqual(['webmd.com'])
  })
  it('holds when one missing teaser is looked up later: the websites of the pages the issue has are not used again', async () => {
    search.mockImplementation(async (q: string) => (q.includes('site:healthline.com') ? ['https://www.healthline.com/one', 'https://my.clevelandclinic.org/two', 'https://www.webmd.com/three'] : []))
    const out = await researchTeaserSources({ id: 't1', bullet1: 'feeding a baby at night', bullet2: '', bullet3: '' } as never, voice, ['https://www.healthline.com/kept', 'https://health.clevelandclinic.org/kept-too'])
    expect(out.map((s) => hostOf(s.url))).toEqual(['webmd.com'])
  })
  it('holds in the open search too: a website the issue links to is not offered a second time', async () => {
    process.env.NEWSLETTER_TEASER_SITES = 'off'
    search.mockResolvedValue(['https://www.goodhousekeeping.com/one', 'https://www.goodhousekeeping.com/two', 'https://www.realsimple.com/three'])
    prompt.mockResolvedValue({ content: 'https://www.goodhousekeeping.com/one' })
    const out = await researchTeaserSources({ id: 't1', bullet1: 'packing a suitcase', bullet2: 'packing a carry-on', bullet3: '' } as never, voice)
    expect(out.map((s) => hostOf(s.url))).toEqual(['goodhousekeeping.com', 'realsimple.com'])
  })
})

describe('picking the article for a teaser', () => {
  const topic = { id: 't1', bullet1: 'stretches for a stiff neck', bullet2: 'safe lifting at home', bullet3: '' } as never
  it('takes it from a trusted site, without the open search, and gives the two teasers of an issue different sites', async () => {
    search.mockImplementation(async (q: string) => (q.includes('site:healthline.com') ? ['https://www.healthline.com/one', 'https://www.webmd.com/two', 'https://www.health.harvard.edu/three', 'https://www.nhs.uk/four'] : []))
    const out = await researchTeaserSources(topic, voice)
    expect(out.map((s) => hostOf(s.url))).toEqual(['healthline.com', 'webmd.com'])
    // Every search was a search inside the list, and nobody had to pick among open results.
    expect(search.mock.calls.every((c) => String(c[0]).includes('site:'))).toBe(true)
    expect(prompt).not.toHaveBeenCalled()
  })
  it('reads the next trusted page when the check turns the first one down', async () => {
    search.mockImplementation(async (q: string) => (q.includes('site:healthline.com') ? ['https://www.healthline.com/one', 'https://www.webmd.com/two', 'https://www.nhs.uk/three', 'https://www.mayoclinic.org/four'] : []))
    jsonPrompt.mockResolvedValueOnce(verdict('not_article')).mockResolvedValue(verdict('ok'))
    const out = await researchTeaserSources({ id: 't1', bullet1: 'stretches for a stiff neck', bullet2: '', bullet3: '' } as never, voice)
    expect(out.map((s) => s.url)).toEqual(['https://www.webmd.com/two'])
  })
  it('falls back to the open search, still behind the check, when the list has nothing for the angle', async () => {
    search.mockImplementation(async (q: string) => (q.includes('site:') ? [] : ['https://www.someblog.com/tree-on-car']))
    prompt.mockResolvedValue({ content: 'https://www.someblog.com/tree-on-car', response: {} })
    const out = await researchTeaserSources({ id: 't1', bullet1: 'securing the tree to the car', bullet2: '', bullet3: '' } as never, voice)
    expect(out.map((s) => s.url)).toEqual(['https://www.someblog.com/tree-on-car'])
    expect(search.mock.calls.filter((c) => String(c[0]).includes('site:'))).toHaveLength(MAX_SITE_SEARCHES)
    expect(jsonPrompt).toHaveBeenCalledTimes(1)
  })
  it('is not used where it is switched off or where the page check is not on', async () => {
    search.mockResolvedValue(['https://www.healthline.com/one'])
    prompt.mockResolvedValue({ content: 'https://www.healthline.com/one', response: {} })
    process.env.NEWSLETTER_TEASER_SITES = 'off'
    await researchTeaserSources({ id: 't1', bullet1: 'neck', bullet2: '', bullet3: '' } as never, voice)
    expect(search.mock.calls.some((c) => String(c[0]).includes('site:'))).toBe(false)
    delete process.env.NEWSLETTER_TEASER_SITES
    search.mockClear()
    resolve.mockResolvedValue(null)
    await researchTeaserSources({ id: 't1', bullet1: 'neck', bullet2: '', bullet3: '' } as never, voice)
    expect(search.mock.calls.some((c) => String(c[0]).includes('site:'))).toBe(false)
  })
})
