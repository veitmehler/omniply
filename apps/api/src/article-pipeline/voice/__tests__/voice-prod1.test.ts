/**
 * After Veit's Gemini read of the first three production articles (2026-12-01): the service notes were recited,
 * a frostbite figure appeared in an article from the tropics, every heading of one article asked two things,
 * keyword strings were printed as typed, and two of three callout boxes ended on their own see-your-doctor line.
 */
import { describe, it, expect } from 'vitest'
import { resolve } from 'path'
import { authorBoxReason, AUTHOR_BOX_RULE } from '../../enrichment/plain-language'

const DB_PRISMA = resolve(__dirname, '../../../../../../packages/db/prisma')
const voice = async () => (await import(/* @vite-ignore */ `${DB_PRISMA}/author-voice-prompts.ts`)) as Record<string, string>
const standard = async () => (await import(/* @vite-ignore */ `${DB_PRISMA}/article-writer-prompts.ts`)) as Record<string, string>

describe('both writers after the first production read', () => {
  it('use the service notes for accuracy, not as material', async () => {
    const { AV_WRITER_SYSTEM_PROMPT: v, AV_WRITER_USER_PROMPT: vu } = await voice()
    const { WRITER_USER_PROMPT: s } = await standard()
    expect(v).toMatch(/A service appears only where this article's topic calls for it/)
    // Since 2026-12-03 the writer no longer receives hours, house rules and screening lists of a service the
    // article is not about (practice-services.ts), so the rule against printing them is gone from the prompt.
    expect(v).not.toMatch(/Opening hours, booking details and house rules/)
    expect(s).not.toMatch(/Opening hours, booking details and house rules/)
    expect(v).toMatch(/is not mentioned in every article/)
    expect(vu).toMatch(/It is not a list of things to mention/)
    expect(s).toMatch(/A service appears only where this article's topic calls for it/)
  })
  it('leave out weather the practice does not have', async () => {
    const { AV_WRITER_SYSTEM_PROMPT: v } = await voice()
    const { WRITER_SYSTEM_PROMPT: s } = await standard()
    for (const p of [v, s]) expect(p).toMatch(/the same country, the same climate\. A fact about weather or conditions that the place where you practice does not have/)
  })
  it('ask one thing per heading', async () => {
    const { AV_WRITER_SYSTEM_PROMPT: v } = await voice()
    const { WRITER_SYSTEM_PROMPT: s } = await standard()
    expect(v).toMatch(/A heading asks one thing\./)
    expect(s).toMatch(/A heading asks one thing:/)
  })
  it('write a keyword the way the language is written', async () => {
    const { AV_WRITER_USER_PROMPT: v } = await voice()
    const { WRITER_USER_PROMPT: s } = await standard()
    for (const p of [v, s]) expect(p).toMatch(/with the hyphen a compound needs before a noun, with the articles and prepositions a sentence needs/)
  })
})

describe('a callout box in an article written as its author', () => {
  it('is sent back when it sends the reader to a doctor', () => {
    expect(authorBoxReason('The dial stays parked at one end. If something feels off, bring it to your doctor.')).toMatch(/sends the reader to a doctor/)
    expect(authorBoxReason('It is one tool among several, and anyone with a medical concern should check with their doctor first.')).toMatch(/sends the reader to a doctor/)
  })
  it('is sent back when it turns into a neutral report', () => {
    expect(authorBoxReason('Researchers have studied this in older adults, and many clients use it as a lower-impact way to keep training.')).toMatch(/reports what researchers/)
  })
  it('passes an explanation in her own voice', () => {
    expect(authorBoxReason('Your nervous system is a dial, and I watch where yours tends to sit. Both ends have a job.')).toBeNull()
    expect(AUTHOR_BOX_RULE).toMatch(/sends nobody to a doctor and adds no caution/)
  })
})
