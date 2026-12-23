import { beforeEach, describe, expect, it, vi } from 'vitest'

// The issue's teasers are read together against their pages; a teaser with a fault is written again with the fault
// named, twice at most; one that still fails becomes the plain fallback, so no issue loses a teaser to the check
// (Veit, 2026-12-23: "we need to have the teasers in the newsletter issues" / "give it a fallback, please").
const jsonPrompt = vi.fn()
const resolve = vi.fn()
vi.mock('@omniply/shared', () => ({ prisma: {} }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../lib/prompt-resolver', () => ({ resolvePromptByKey: (...a: unknown[]) => resolve(...a) }))
vi.mock('../llm', () => ({ runNewsletterJsonPrompt: (...a: unknown[]) => jsonPrompt(...a) }))

import { MAX_TEASER_REWRITES, TEASER_CHECK_KEY, TEASER_CHECK_PROMPT, checkTeasers, fallbackTeaser, keepTeaserFaults, readTeaserFaults, settleTeasers, teaserBlock, teaserCheckOn, teaserFaultsInWords, type TeaserFault, type TeaserPage, type TeaserText } from '../teaser-check'
import { TEASER_SOURCE_CHECK_PROMPT, readGives, readVerdict } from '../teaser-source'
import { TEASER_USER_PROMPT } from '../teaser-prompts'

const page = (bullet: string, gives?: string): TeaserPage => ({ bullet, headline: `Article on ${bullet}`, extract: `The page text about ${bullet}. `.repeat(20), ...(gives ? { gives } : {}) })
const teaser = (body: string, title = 'A line'): TeaserText => ({ title, body: `<p>${body}</p>`, cta: '<p>The last line.</p>' })
const fault = (quote: string, kind: TeaserFault['kind'] = 'source_voice'): TeaserFault => ({ kind, quote, why: 'because' })

beforeEach(() => {
  jsonPrompt.mockReset()
  resolve.mockReset().mockResolvedValue({ isActive: true })
})

describe('the prompt of the check', () => {
  it('names the five faults and keeps the owner speaking as a reader out of them', () => {
    for (const k of ['"source_voice"', '"health_promise"', '"practice"', '"price"', '"not_on_page"']) expect(TEASER_CHECK_PROMPT).toContain(k)
    expect(TEASER_CHECK_PROMPT).toContain('The owner speaking as a READER of the article is NOT this')
    expect(TEASER_CHECK_PROMPT).toContain('the page text shown is the START of the page')
    expect(TEASER_CHECK_PROMPT).toContain('{{teasers}}')
    expect(TEASER_CHECK_PROMPT).not.toMatch(/[—–]/)
  })
  it('shows each teaser with its article title, what the article gives, and the start of the page', () => {
    const block = teaserBlock([{ teaser: teaser('First text.', 'Line one'), page: page('a stiff neck', 'This article explains three neck stretches.') }, { teaser: teaser('Second.'), page: page('desk height') }])
    expect(block).toContain('TEASER 1\nArticle title: Article on a stiff neck\nWhat the article gives its reader: This article explains three neck stretches.\nTeaser line: Line one\nTeaser text: First text.')
    expect(block).toContain('TEASER 2')
    expect(block).toContain('What the article gives its reader: (not noted)')
  })
})

describe('reading what the check answered', () => {
  it('takes faults of the known kinds per teaser, by its number, and drops the rest', () => {
    const read = readTeaserFaults({ teasers: [{ n: 2, faults: [fault('our team found'), { kind: 'style', quote: 'x', why: 'y' }, { kind: 'price', quote: '', why: 'no words' }] }, { n: 1, faults: [] }] }, 3)
    expect(read).toEqual([[], [fault('our team found')], []])
    expect(readTeaserFaults({ nothing: true }, 3)).toBeNull()
    expect(readTeaserFaults(null, 3)).toBeNull()
  })
  it('keeps only faults whose words really stand in the teaser', () => {
    const t = teaser('In our clinic we found that a taller desk helps. It’s a small change.')
    expect(keepTeaserFaults([fault('in our clinic we found'), fault('we guarantee results'), fault('"It\'s a small change."')], t).map((f) => f.quote)).toEqual(['in our clinic we found', '"It\'s a small change."'])
  })
  it('says a fault to the writer with its own words and what is wrong with them', () => {
    const words = teaserFaultsInWords([fault('our team found'), fault('this will end your back pain', 'health_promise')])
    expect(words).toContain('- You wrote "our team found". It speaks as if you or your business had written or researched the article.')
    expect(words).toContain('- You wrote "this will end your back pain". It promises the reader a result for their health.')
  })
})

describe('the check itself', () => {
  it('is on only where its row exists and is active', async () => {
    expect(await teaserCheckOn()).toBe(true)
    resolve.mockResolvedValue(null)
    expect(await teaserCheckOn()).toBe(false)
    expect(resolve).toHaveBeenCalledWith(TEASER_CHECK_KEY, {})
  })
  it('reads all teasers in ONE call and reports the cost of that call', async () => {
    jsonPrompt.mockResolvedValue({ data: { teasers: [{ n: 1, faults: [] }, { n: 2, faults: [fault('our study')] }] }, response: { cost: 0.002 } })
    const seen: unknown[] = []
    const faults = await checkTeasers([{ teaser: teaser('Fine.'), page: page('a') }, { teaser: teaser('As our study shows.'), page: page('b') }], 'Chiropractic', (r) => void seen.push(r))
    expect(jsonPrompt).toHaveBeenCalledTimes(1)
    expect(faults).toEqual([[], [fault('our study')]])
    expect(seen).toEqual([{ cost: 0.002 }])
  })
  it('concludes nothing where it could not be run or read', async () => {
    jsonPrompt.mockRejectedValue(new Error('down'))
    expect(await checkTeasers([{ teaser: teaser('x'), page: page('a') }], 'Chiropractic')).toBeNull()
    jsonPrompt.mockResolvedValue({ data: { verdict: 'what?' }, response: {} })
    expect(await checkTeasers([{ teaser: teaser('x'), page: page('a') }], 'Chiropractic')).toBeNull()
  })
})

describe('the fallback teaser', () => {
  it('is the angle, the one sentence on what the article gives, and a plain last line', () => {
    expect(fallbackTeaser(page('choosing the right shovel for your height', 'This article explains how to pick a snow shovel that fits your height'))).toEqual({
      title: 'Choosing the right shovel for your height',
      body: '<p>This article explains how to pick a snow shovel that fits your height.</p>',
      cta: '<p>Read the full article.</p>',
    })
  })
  it('still says something true where the page check left no sentence', () => {
    expect(fallbackTeaser(page('Heat therapy vs cold therapy in autumn.')).body).toBe('<p>This article is about heat therapy vs cold therapy in autumn.</p>')
  })
})

describe('check, rewrite with the fault named, fall back', () => {
  const items = [{ teaser: teaser('one'), page: page('a') }, { teaser: teaser('our team found two'), page: page('b', 'This article is about b.') }, { teaser: teaser('three'), page: page('c') }]
  const asFallback = (_item: unknown, words: TeaserText) => ({ ...words })

  it('leaves teasers without a fault exactly as they are', async () => {
    const rewrite = vi.fn()
    const out = await settleTeasers({ items, check: async (its) => its.map(() => []), rewrite, fallback: asFallback })
    expect(out.map((o) => o.teaser)).toEqual(items.map((i) => i.teaser))
    expect(out.map((o) => o.note)).toEqual([{ passed: true, rewrites: 0 }, { passed: true, rewrites: 0 }, { passed: true, rewrites: 0 }])
    expect(rewrite).not.toHaveBeenCalled()
  })
  it('writes only the failed teaser again, hands the writer its faults, and reads only the new version', async () => {
    const check = vi.fn().mockResolvedValueOnce([[], [fault('our team found')], []]).mockResolvedValueOnce([[]])
    const rewrite = vi.fn(async (_item: unknown, _faults: TeaserFault[], _index: number) => teaser('the article reports two'))
    const out = await settleTeasers({ items, check, rewrite, fallback: asFallback })
    expect(rewrite).toHaveBeenCalledTimes(1)
    expect(rewrite.mock.calls[0][1]).toEqual([fault('our team found')])
    expect(rewrite.mock.calls[0][2]).toBe(1)
    expect(check.mock.calls[1][0]).toHaveLength(1)
    expect(out[1]).toEqual({ teaser: teaser('the article reports two'), note: { passed: true, rewrites: 1 } })
    expect(out[0].teaser).toBe(items[0].teaser)
  })
  it('names the NEW fault in the second rewrite, not the old one', async () => {
    const check = vi.fn().mockResolvedValueOnce([[], [fault('our team found')], []]).mockResolvedValueOnce([[fault('this will end your pain', 'health_promise')]]).mockResolvedValueOnce([[]])
    const rewrite = vi.fn().mockResolvedValueOnce(teaser('this will end your pain')).mockResolvedValueOnce(teaser('a calm third version'))
    const out = await settleTeasers({ items, check, rewrite, fallback: asFallback })
    expect(rewrite.mock.calls[1][1]).toEqual([fault('this will end your pain', 'health_promise')])
    expect(out[1].note).toEqual({ passed: true, rewrites: 2 })
  })
  it('falls back after two rewrites that still fail: the teaser stays in the issue, none is dropped', async () => {
    const check = vi.fn(async (its: unknown[]) => (its.length === 3 ? [[], [fault('our team found')], []] : [[fault('our team found')]]))
    const rewrite = vi.fn(async () => teaser('our team found it again'))
    const out = await settleTeasers({ items, check, rewrite, fallback: asFallback })
    expect(rewrite).toHaveBeenCalledTimes(MAX_TEASER_REWRITES)
    expect(out).toHaveLength(3)
    expect(out[1].teaser).toEqual({ title: 'B', body: '<p>This article is about b.</p>', cta: '<p>Read the full article.</p>' })
    expect(out[1].note).toEqual({ passed: false, rewrites: 2, fallback: true, faults: [fault('our team found')] })
  })
  it('changes nothing where the check could not be run', async () => {
    const rewrite = vi.fn()
    const out = await settleTeasers({ items, check: async () => null, rewrite, fallback: asFallback })
    expect(out.map((o) => o.teaser)).toEqual(items.map((i) => i.teaser))
    expect(out.every((o) => o.note === null)).toBe(true)
    expect(rewrite).not.toHaveBeenCalled()
  })
  it('falls back where the writer gives nothing for the rewrite', async () => {
    const out = await settleTeasers({ items, check: async (its) => (its.length === 3 ? [[], [fault('our team found')], []] : [[]]), rewrite: async () => null, fallback: asFallback })
    expect(out[1].note?.fallback).toBe(true)
    expect(out[1].teaser.body).toBe('<p>This article is about b.</p>')
  })
  it('keeps a rewritten teaser where its second reading could not be run, and says nobody read it', async () => {
    const check = vi.fn().mockResolvedValueOnce([[], [fault('our team found')], []]).mockResolvedValueOnce(null)
    const out = await settleTeasers({ items, check, rewrite: async () => teaser('the article reports two'), fallback: asFallback })
    expect(out[1]).toEqual({ teaser: teaser('the article reports two'), note: { passed: false, rewrites: 1, faults: [] } })
  })
})

describe('what the article gives its reader (from the page check)', () => {
  it('is asked for in the page check and handed to the teaser writer', () => {
    expect(TEASER_SOURCE_CHECK_PROMPT).toContain('"gives": "one sentence, or empty"')
    expect(TEASER_SOURCE_CHECK_PROMPT).toContain('also where that is a little different from the angle above')
    expect(TEASER_USER_PROMPT).toContain('WHAT THE ARTICLE GIVES ITS READER (one sentence from someone who read it): {{pageGives}}')
    expect(TEASER_USER_PROMPT).toContain('tease what the article holds, not the angle')
    expect(TEASER_USER_PROMPT).toContain('You are a reader of this article, not its author')
  })
  it('is kept only for a page that is fit, and only as one plain sentence without a price', () => {
    expect(readVerdict({ verdict: 'ok', why: 'fine', gives: 'This article explains three neck stretches' })).toEqual({ verdict: 'ok', why: 'fine', gives: 'This article explains three neck stretches.' })
    expect(readVerdict({ verdict: 'shop', why: 'sells', gives: 'This article sells a pillow.' })?.gives).toBe('')
    expect(readVerdict({ verdict: 'ok', why: 'fine' })?.gives).toBe('')
    expect(readGives('This article lists <b>five</b>\n tips.')).toBe('This article lists five tips.')
    expect(readGives('This article compares pillows from $40 to $90.')).toBe('')
    expect(readGives('This article offers a free guide.')).toBe('')
    expect(readGives(Array.from({ length: 50 }, () => 'word').join(' '))).toBe('')
    expect(readGives(42)).toBe('')
  })
})
