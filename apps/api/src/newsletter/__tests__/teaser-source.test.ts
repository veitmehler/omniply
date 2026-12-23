import { beforeEach, describe, expect, it, vi } from 'vitest'

// A teaser never links to a competitor, a shop, a page against the profession or a page that is no article
// (Veit, 2026-12-18). 11 of the 160 teaser links on production went to another practice's own website.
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

import { MAX_SOURCE_TRIES, TEASER_SOURCE_CHECK_KEY, TEASER_SOURCE_CHECK_PROMPT, addressIsAPractice, checkTeaserSource, readVerdict } from '../teaser-source'
import { researchTeaserSources } from '../research'

const page = (title: string) => ({ html: `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>A long enough paragraph about stretching at a desk for the reader.</p></body></html>` })
const topic = { id: 't1', bullet1: 'stretches for a stiff neck', bullet2: '', bullet3: '' } as never
const voice = { industry: 'Chiropractic', specializationKey: null }
const verdict = (v: string) => ({ data: { verdict: v, why: 'because' }, response: { cost: 0.001 } })

beforeEach(() => {
  for (const f of [jsonPrompt, prompt, resolve, search, status, scrape]) f.mockReset()
  resolve.mockResolvedValue({ isActive: true })
  // These tests are about the open search and the page check; the list of trusted sites has its own (teaser-sites.test.ts).
  process.env.NEWSLETTER_TEASER_SITES = 'off'
  status.mockResolvedValue(200)
  scrape.mockImplementation(async (u: string) => page(`Article at ${u}`))
})

describe('what the check is asked and how its answer is read', () => {
  it('names the four reasons to turn a page down, and leaves hospitals, universities and publishers alone', () => {
    for (const v of ['"practice"', '"shop"', '"critical"', '"not_article"', '"ok"']) expect(TEASER_SOURCE_CHECK_PROMPT).toContain(v)
    expect(TEASER_SOURCE_CHECK_PROMPT).toContain('Such a site is a competitor of the business')
    expect(TEASER_SOURCE_CHECK_PROMPT).toContain('NOT this: large hospital systems, universities, government sites')
    // A company's blog that informs without pushing its product is a valid article; a product page is not.
    expect(TEASER_SOURCE_CHECK_PROMPT).toContain("An article on a company's blog that informs the reader without pushing the company's own product is NOT this, and neither is a buying guide by a publisher that compares the products of several makers.")
    expect(TEASER_SOURCE_CHECK_PROMPT).toContain('an error, access-denied or cookie notice, raw code')
  })
  it('reads a verdict of a known kind and nothing else', () => {
    expect(readVerdict({ verdict: 'practice', why: 'A chiropractor in Virginia Beach.' })).toEqual({ verdict: 'practice', why: 'A chiropractor in Virginia Beach.', gives: '' })
    expect(readVerdict({ verdict: 'fine' })).toBeNull()
    expect(readVerdict(null)).toBeNull()
  })
  it('knows an address that says outright it is a practice of the same kind, and no other', () => {
    expect(addressIsAPractice('https://www.chirovb.com/heat-therapy')).toBe(true)
    expect(addressIsAPractice('https://formchiropractickc.com/blog/stretches')).toBe(true)
    expect(addressIsAPractice('https://www.healthline.com/health/neck-pain')).toBe(false)
    expect(addressIsAPractice('https://www.spine-health.com/blog')).toBe(false)
    expect(addressIsAPractice('not a url')).toBe(false)
  })
  it('counts a page as not fit when the check cannot be run or says nothing', async () => {
    jsonPrompt.mockRejectedValueOnce(new Error('down'))
    expect((await checkTeaserSource({ url: 'u', title: 't', extract: 'x', bullet: 'b', industry: 'Chiropractic' })).ok).toBe(false)
    jsonPrompt.mockResolvedValueOnce({ data: {}, response: {} })
    expect((await checkTeaserSource({ url: 'u', title: 't', extract: 'x', bullet: 'b', industry: 'Chiropractic' })).ok).toBe(false)
  })
})

describe('picking the page a teaser links to', () => {
  it('never offers a practice of the same kind to the selector, and never fetches it', async () => {
    search.mockResolvedValue(['https://www.chirovb.com/heat', 'https://www.healthline.com/neck'])
    prompt.mockResolvedValue({ content: 'https://www.healthline.com/neck', response: {} })
    jsonPrompt.mockResolvedValue(verdict('ok'))
    const out = await researchTeaserSources(topic, voice)
    expect(out.map((s) => s.url)).toEqual(['https://www.healthline.com/neck'])
    expect((prompt.mock.calls[0][1] as { urls: string }).urls).not.toContain('chirovb')
    expect(scrape.mock.calls.map((c) => c[0])).toEqual(['https://www.healthline.com/neck'])
  })
  it('turns down another practice, a shop and a page against the profession, and takes the next candidate', async () => {
    search.mockResolvedValue(['https://loudounsportstherapy.com/car', 'https://sunaofe.com/desk', 'https://example.com/why-it-is-a-scam', 'https://www.webmd.com/neck'])
    prompt.mockResolvedValue({ content: 'https://loudounsportstherapy.com/car', response: {} })
    jsonPrompt.mockResolvedValueOnce(verdict('practice')).mockResolvedValueOnce(verdict('shop')).mockResolvedValueOnce(verdict('critical')).mockResolvedValueOnce(verdict('ok'))
    const out = await researchTeaserSources(topic, voice)
    expect(out.map((s) => s.url)).toEqual(['https://www.webmd.com/neck'])
    expect(jsonPrompt.mock.calls.every((c) => c[0] === TEASER_SOURCE_CHECK_KEY)).toBe(true)
    expect((jsonPrompt.mock.calls[0][1] as { industry: string; extract: string }).industry).toBe('Chiropractic')
  })
  it('gives the teaser up after a few candidates instead of linking to a page that is not fit', async () => {
    search.mockResolvedValue(Array.from({ length: 8 }, (_, i) => `https://clinic${i}.com/a`))
    prompt.mockResolvedValue({ content: 'https://clinic0.com/a', response: {} })
    jsonPrompt.mockResolvedValue(verdict('practice'))
    expect(await researchTeaserSources(topic, voice)).toEqual([])
    expect(scrape).toHaveBeenCalledTimes(MAX_SOURCE_TRIES)
  })
  it('takes the picked page as before where the check is not switched on', async () => {
    resolve.mockResolvedValue(null)
    search.mockResolvedValue(['https://loudounsportstherapy.com/car', 'https://www.webmd.com/neck'])
    prompt.mockRejectedValue(new Error('no selector row'))
    const out = await researchTeaserSources(topic, voice)
    expect(out.map((s) => s.url)).toEqual(['https://loudounsportstherapy.com/car'])
    expect(jsonPrompt).not.toHaveBeenCalled()
  })
})
