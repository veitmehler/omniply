import { beforeEach, describe, expect, it, vi } from 'vitest'

// A piece written again for an issue rests on the research the issue already holds (Veit, 2026-12-18: "it doesn't
// make sense to run a new research and then have different facts for the same newsletter issue", and it "needs
// to apply to all generations"). Proven here at the level of the calls: no search goes out.
const prompt = vi.fn()
const writer = vi.fn()
const resolve = vi.fn()
vi.mock('@omniply/shared', () => ({ prisma: {} }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../lib/prompt-resolver', () => ({ resolvePromptByKey: (...a: unknown[]) => resolve(...a) }))
vi.mock('../../lib/text/dash-sanitizer', () => ({ sanitizeDashesText: vi.fn(async (t: string) => t) }))
vi.mock('../article', () => ({ articleImage: vi.fn(async () => null) }))
vi.mock('../llm', () => ({ runNewsletterPrompt: (...a: unknown[]) => prompt(...a), runNewsletterWriterJson: (...a: unknown[]) => writer(...a) }))
vi.mock('../piece-check', () => ({ advertisingRules: vi.fn(async () => ''), checkOn: vi.fn(async () => false), plainText: (s: string) => s, writeChecked: vi.fn() }))

import { RESEARCH_KEY, generateLetter } from '../letter'
import { generateShortPiece } from '../short-piece'
import type { LetterInputs } from '../letter-inputs'

const usage = { record: vi.fn(async () => {}) }
const voice = { writingStyle: 'Warm.', targetAudience: 'families', industry: 'Chiropractic', specialization: 'Family Care' }
const inputs = { author: 'Dr. Simon', practice: 'Simon Chiropractic Center', voiceCard: '', material: { kind: 'none', text: '' }, signatureLine: '', ownRules: '', practiceFacts: '', practiceOffers: '', spelling: 'American', styleForOtherSections: '' } as unknown as LetterInputs
const STORED = 'FACT: Looking up for long strains the neck.\nSOURCE: https://example.org/a\nFACT: Short breaks help.'
const searches = () => prompt.mock.calls.filter((c) => c[0] === RESEARCH_KEY).length

beforeEach(() => {
  prompt.mockReset().mockResolvedValue({ content: 'FACT: A new fact from a new search.', response: { cost: 0.09 } })
  writer.mockReset().mockResolvedValue({ data: { article_title: 'T', article_teaser: 't', article_tldr: '', article_body: '<p>b</p>' }, response: { cost: 0.05 } })
  resolve.mockReset().mockResolvedValue({ isActive: true })
})

describe('the letter written again', () => {
  it('does not search when the issue holds research, hands the writer those facts and keeps the research with the piece', async () => {
    const letter = await generateLetter('Holiday lights', ['a'], voice, 'k', usage, inputs, { research: STORED })
    expect(searches()).toBe(0)
    expect((writer.mock.calls[0][2] as Record<string, string>).research).toBe('- Looking up for long strains the neck.\n- Short breaks help.')
    expect(letter.research).toBe(STORED)
  })
  it('searches as before for a first version, and when the stored research found nothing', async () => {
    await generateLetter('Holiday lights', ['a'], voice, 'k', usage, inputs)
    expect(searches()).toBe(1)
    await generateLetter('Holiday lights', ['a'], voice, 'k', usage, inputs, { research: 'NO FACTS' })
    expect(searches()).toBe(2)
  })
})

describe('the second article written again', () => {
  it('does not search when the issue holds research for it', async () => {
    const piece = await generateShortPiece('Better sleep', voice, 'k2', usage, { practice: 'Simon Chiropractic Center', spelling: 'American' }, STORED)
    expect(searches()).toBe(0)
    expect((writer.mock.calls[0][2] as Record<string, string>).research).toContain('Short breaks help.')
    expect(piece.research).toBe(STORED)
  })
  it('searches for a first version', async () => {
    await generateShortPiece('Better sleep', voice, 'k2', usage, { practice: 'Simon Chiropractic Center', spelling: 'American' })
    expect(searches()).toBe(1)
  })
})

// Veit, 2026-12-21: each section gets its own moment and comparison from the issue's plan (issue-plan.ts).
describe("the writers get their line of the issue's plan", () => {
  const LINE = '\nSCENE AND COMPARISON (planned for the whole issue, so that its sections differ from each other):\n- Open straight on the point, without an everyday scene.\n'
  it('hands it to the letter writer, and nothing where the issue has no plan', async () => {
    await generateLetter('Holiday lights', ['a'], voice, 'k', usage, { ...inputs, imagePlan: LINE }, { research: STORED })
    expect((writer.mock.calls[0][2] as Record<string, string>).imagePlan).toBe(LINE)
    await generateLetter('Holiday lights', ['a'], voice, 'k', usage, inputs, { research: STORED })
    expect((writer.mock.calls[1][2] as Record<string, string>).imagePlan).toBe('')
  })
  it('hands it to the writer of the second article', async () => {
    await generateShortPiece('Better sleep', voice, 'k2', usage, { practice: 'Simon Chiropractic Center', spelling: 'American', imagePlan: LINE }, STORED)
    expect((writer.mock.calls[0][2] as Record<string, string>).imagePlan).toBe(LINE)
  })
  it('gives the letter writer no notes on how a visit goes, whatever the account holds', async () => {
    await generateLetter('Holiday lights', ['a'], voice, 'k', usage, { ...inputs, practiceOffers: 'A first visit takes about 45 minutes.' }, { research: STORED })
    const vars = writer.mock.calls[0][2] as Record<string, string>
    expect(JSON.stringify(vars)).not.toContain('45 minutes')
  })
})
