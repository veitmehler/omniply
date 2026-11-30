/**
 * What the Gemini read of voice bench 5 found (2026-11-30) and what was changed for it.
 */
import { describe, it, expect } from 'vitest'
import { readerEnglishFor, englishLine } from '../../english'
import { normalizeH2Questions } from '../../approval-service'
import { pronounOpeners, sectionOpeners } from '../own-words'
import { overLimit } from '../habits'
import { DEFAULT_LIMITS } from '../../../lib/voice/render'
import { resolve } from 'path'

// The prompt file lives outside this package's rootDir, so it is loaded at run time (as argon-round.test.ts does).
const DB_PRISMA = resolve(__dirname, '../../../../../../packages/db/prisma')
const prompts = async () => (await import(/* @vite-ignore */ `${DB_PRISMA}/author-voice-prompts.ts`)) as Record<string, string>

describe('the English of the clinic\'s readers', () => {
  it('is American for a US practice, and by default', () => {
    expect(readerEnglishFor('Miami, FL')).toBe('American English')
    expect(readerEnglishFor('Texas, USA')).toBe('American English')
    expect(readerEnglishFor('')).toBe('American English')
    expect(readerEnglishFor(null)).toBe('American English')
  })
  it('is American where English is not the first language (an American author in Cabarete wrote "car park" and "GP")', () => {
    expect(readerEnglishFor('Plaza Mariposa, Kite Beach, Cabarete, Dominican Republic')).toBe('American English')
  })
  it('follows the country elsewhere', () => {
    expect(readerEnglishFor('Australia, Queensland')).toBe('Australian English')
    expect(readerEnglishFor('Kawana, Queensland, Australia')).toBe('Australian English')
    expect(readerEnglishFor('London, United Kingdom')).toBe('British English')
    expect(readerEnglishFor('Toronto, Ontario, Canada')).toBe('Canadian English')
    expect(readerEnglishFor('Auckland, New Zealand')).toBe('New Zealand English')
  })
  it('lets a US state win over a namesake abroad', () => {
    expect(readerEnglishFor('Victoria, TX')).toBe('American English')
  })
  it('gives every step that writes as the author one line', () => {
    expect(englishLine('Australia, Queensland')).toBe('You write in Australian English: its spelling and its everyday words.')
  })
})

describe('a heading that is a question followed by a statement', () => {
  it('gets no second question mark', () => {
    const h = '<h2>How Should You Train in the Off-season? Start by Putting the Grind Down</h2>'
    expect(normalizeH2Questions(h)).toBe(h)
  })
  it('a plain question still gets its mark', () => {
    expect(normalizeH2Questions('<h2>How long does soreness last</h2>')).toBe('<h2>How long does soreness last?</h2>')
  })
})

describe('an opener that leans on its heading with a pronoun', () => {
  const md = [
    '## What does a low reading mean?',
    '',
    'It means that morning you sit below your own usual range. One number tells me little.',
    '',
    '### When do the tools make sense?',
    '',
    'They make sense once the basics are in place.',
    '',
    '## How long should the phase last?',
    '',
    "It's worth asking your coach. Most phases run for weeks.",
    '',
    '## Why does sand feel harder?',
    '',
    'Sand gives way under every step, so your legs work harder.',
  ].join('\n')
  it('is found under H2 and H3', () => {
    expect(pronounOpeners(md).map((o) => o.heading)).toEqual(['What does a low reading mean?', 'When do the tools make sense?'])
  })
  it('leaves an "it" that stands for nothing, and an opener that names its subject', () => {
    const found = pronounOpeners(md).map((o) => o.text)
    expect(found.some((t) => t.startsWith("It's worth"))).toBe(false)
    expect(found.some((t) => t.startsWith('Sand gives'))).toBe(false)
  })
  it('the echo rule still looks at H2 only', () => {
    expect(sectionOpeners(md).map((o) => o.heading)).toEqual(['What does a low reading mean?', 'How long should the phase last?', 'Why does sand feel harder?'])
  })
})

describe('punctuation is the author\'s, not counted', () => {
  it('exclamation marks are neither counted nor trimmed', () => {
    const html = '<p>' + Array.from({ length: 30 }, (_, i) => `Sentence number ${i} ends loudly!`).join(' ') + '</p>'
    const counts = overLimit(html, DEFAULT_LIMITS)
    expect(counts.map((c) => c.habit)).toEqual(['question', 'contrast', 'interjection', 'completion'])
    expect(counts.every((c) => c.surplus.length === 0)).toBe(true)
  })
  it('the writer is given no rate for them', async () => {
    const { AV_WRITER_SYSTEM_PROMPT } = await prompts()
    expect(AV_WRITER_SYSTEM_PROMPT).toContain('Your punctuation is your own')
  })
})

describe('no phrase a writer can copy, and no label of opinion on every conviction', () => {
  it('the belief check no longer flags a conviction for being stated plainly, and names no marker to add', async () => {
    const { AV_BELIEF_CHECK_SYSTEM_PROMPT } = await prompts()
    expect(AV_BELIEF_CHECK_SYSTEM_PROMPT).not.toContain('it states a conviction as an established or proven fact')
    for (const marker of ['"I believe"', '"in my view"', '"the way I see it"']) expect(AV_BELIEF_CHECK_SYSTEM_PROMPT).not.toContain(marker)
    expect(AV_BELIEF_CHECK_SYSTEM_PROMPT).toContain('is NOT flagged')
  })
  it('the fact check does not ask for a marker of opinion either', async () => {
    const { AV_FACT_CHECK_SYSTEM_PROMPT } = await prompts()
    expect(AV_FACT_CHECK_SYSTEM_PROMPT).not.toContain('no marker of opinion, stated as proven')
    expect(AV_FACT_CHECK_SYSTEM_PROMPT).toContain('needs no marker of opinion')
  })
  it('the writer is told which English to use and is given no British example to copy', async () => {
    const { AV_WRITER_SYSTEM_PROMPT } = await prompts()
    expect(AV_WRITER_SYSTEM_PROMPT).toContain('{{reader_english}}')
    expect(AV_WRITER_SYSTEM_PROMPT).not.toMatch(/\bGP\b/)
    expect(AV_WRITER_SYSTEM_PROMPT).not.toContain('never a diagnosis and never the sole basis')
  })
})
