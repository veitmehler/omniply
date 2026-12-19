import { beforeEach, describe, expect, it, vi } from 'vitest'

// Veit, 2026-12-19: "find maybe another couple of articles loosely related or angles loosely related if we can't
// fill up 3 teasers". An angle that finds no article is asked again in two looser wordings.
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

import { MAX_REWORDINGS, TEASER_REWORD_KEY, TEASER_REWORD_PROMPT, looserWordings, readWordings, rewordOn } from '../teaser-reword'
import { TEASER_SOURCE_CHECK_KEY } from '../teaser-source'
import { researchTeaserSources } from '../research'

const NARROW = 'Setting up gaming and screen time stations correctly'
const LOOSER = ['Ergonomic screen setup for kids and teens', 'Healthy posture for children during screen time']
const page = (title: string) => ({ html: `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>A long enough paragraph about screens and how a child sits in front of them.</p></body></html>` })
const voice = { industry: 'Chiropractic', specializationKey: null }
const topic = (b: string[]) => ({ id: 't1', bullet1: b[0] ?? '', bullet2: b[1] ?? '', bullet3: b[2] ?? '' }) as never

/** The web search finds a page only for the wordings in `found`. */
function searchFinds(found: Record<string, string>) {
  search.mockImplementation(async (q: string) => {
    const hit = Object.keys(found).find((w) => q.startsWith(w) && q.includes('site:healthline.com'))
    return hit ? [found[hit]] : []
  })
}

beforeEach(() => {
  for (const f of [jsonPrompt, prompt, resolve, search, status, scrape]) f.mockReset()
  resolve.mockResolvedValue({ isActive: true })
  status.mockResolvedValue(200)
  scrape.mockImplementation(async (u: string) => page(`Article at ${u}`))
  jsonPrompt.mockImplementation(async (key: string) => {
    if (key === TEASER_REWORD_KEY) return { data: { wordings: LOOSER }, response: { cost: 0.0003 } }
    if (key === TEASER_SOURCE_CHECK_KEY) return { data: { verdict: 'ok', why: 'fits' }, response: { cost: 0.001 } }
    return { data: {}, response: { cost: 0 } }
  })
  delete process.env.NEWSLETTER_TEASER_REWORD
  delete process.env.NEWSLETTER_TEASER_SITES
})

describe('the looser wordings of an angle', () => {
  it('asks for the wider subject, for the same reader, without a product', () => {
    expect(TEASER_REWORD_PROMPT).toContain('{{industry}}')
    expect(TEASER_REWORD_PROMPT).toContain('ANGLE: {{angle}}')
    expect(TEASER_REWORD_PROMPT).toContain('the wider subject the angle belongs to')
    expect(TEASER_REWORD_PROMPT).toContain('Keep the same reader and the same part of everyday life.')
    expect(TEASER_REWORD_PROMPT).toContain('Do not name a product or a brand.')
    expect(TEASER_REWORD_PROMPT).toContain('{"wordings": ["first wording", "second wording"]}')
  })
  it('reads two real wordings and leaves out the angle itself, a repeat, and anything that is no sentence', () => {
    expect(readWordings({ wordings: [NARROW.toUpperCase() + '.', ' Ergonomic screen   setup for kids and teens ', 'ergonomic screen setup for kids and teens', 'tips', 42, 'Healthy posture for children during screen time', 'A third one that is not needed'] }, NARROW)).toEqual(LOOSER)
    expect(readWordings({ wordings: 'none' }, NARROW)).toEqual([])
    expect(readWordings(null, NARROW)).toEqual([])
    expect(MAX_REWORDINGS).toBe(2)
  })
  it('gives none where the model fails, and is off without its prompt row or when switched off', async () => {
    expect(await looserWordings(NARROW, 'Chiropractic')).toEqual(LOOSER)
    jsonPrompt.mockRejectedValue(new Error('model away'))
    expect(await looserWordings(NARROW, 'Chiropractic')).toEqual([])
    expect(await rewordOn()).toBe(true)
    resolve.mockResolvedValue(null)
    expect(await rewordOn()).toBe(false)
    resolve.mockResolvedValue({ isActive: true })
    process.env.NEWSLETTER_TEASER_REWORD = 'off'
    expect(await rewordOn()).toBe(false)
  })
})

describe('an angle that finds no article', () => {
  it('is looked up again in a looser wording, and the page is kept under the angle of the calendar', async () => {
    searchFinds({ [LOOSER[0]]: 'https://www.healthline.com/health/kids-screens' })
    const out = await researchTeaserSources(topic([NARROW]), voice)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ bullet: NARROW, askedAs: LOOSER[0], url: 'https://www.healthline.com/health/kids-screens', from: 'list' })
    // The page was judged against the wording it was found with.
    const checked = jsonPrompt.mock.calls.filter((c) => c[0] === TEASER_SOURCE_CHECK_KEY).map((c) => (c[1] as { bulletPoint: string }).bulletPoint)
    expect(checked).toEqual([LOOSER[0]])
  })
  it('tries the second wording when the first finds nothing either, and gives up after the two', async () => {
    searchFinds({ [LOOSER[1]]: 'https://www.healthline.com/health/child-posture' })
    const out = await researchTeaserSources(topic([NARROW]), voice)
    expect(out[0]).toMatchObject({ bullet: NARROW, askedAs: LOOSER[1] })
    searchFinds({})
    expect(await researchTeaserSources(topic([NARROW]), voice)).toEqual([])
    expect(jsonPrompt.mock.calls.filter((c) => c[0] === TEASER_REWORD_KEY)).toHaveLength(2)
  })
  it('does not use a website the issue links to already', async () => {
    searchFinds({ 'neck stretches': 'https://www.healthline.com/health/neck', [LOOSER[0]]: 'https://www.healthline.com/health/kids-screens', [LOOSER[1]]: 'https://www.webmd.com/children/posture' })
    search.mockImplementation(async (q: string) => {
      if (!q.includes('site:healthline.com')) return []
      if (q.startsWith('neck stretches')) return ['https://www.healthline.com/health/neck']
      if (q.startsWith(LOOSER[0])) return ['https://www.healthline.com/health/kids-screens']
      if (q.startsWith(LOOSER[1])) return ['https://www.webmd.com/children/posture']
      return []
    })
    const out = await researchTeaserSources(topic(['neck stretches', NARROW]), voice)
    expect(out.map((t) => new URL(t.url).hostname)).toEqual(['www.healthline.com', 'www.webmd.com'])
    expect(out[1]).toMatchObject({ bullet: NARROW, askedAs: LOOSER[1] })
  })
  it('is not asked again where the angle itself finds a page, nor while the second try is off', async () => {
    searchFinds({ [NARROW]: 'https://www.healthline.com/health/gaming-setup', [LOOSER[0]]: 'https://www.healthline.com/health/kids-screens' })
    const out = await researchTeaserSources(topic([NARROW]), voice)
    expect(out[0].askedAs).toBeUndefined()
    expect(jsonPrompt.mock.calls.some((c) => c[0] === TEASER_REWORD_KEY)).toBe(false)
    process.env.NEWSLETTER_TEASER_REWORD = 'off'
    searchFinds({ [LOOSER[0]]: 'https://www.healthline.com/health/kids-screens' })
    expect(await researchTeaserSources(topic([NARROW]), voice)).toEqual([])
    expect(jsonPrompt.mock.calls.some((c) => c[0] === TEASER_REWORD_KEY)).toBe(false)
  })
})
