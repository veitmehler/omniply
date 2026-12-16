import { beforeEach, describe, expect, it, vi } from 'vitest'

// The hold (Veit, 2026-12-16): a letter that fails its check twice keeps the whole issue from the client's review.
const update = vi.fn(async (_: unknown) => ({}))
const alert = vi.fn(async (_: unknown) => {})
const errorLog = vi.fn(async (_: unknown) => ({}))
const letter = vi.fn()
const shortPiece = vi.fn()
const TOPIC = { id: 't1', topic: 'Tech neck', secondaryTopic: 'Better sleep', bullet1: 'a', bullet2: 'b', bullet3: 'c', date: new Date('2026-12-16'), recipe: null, recipe2: null, research: {}, researchStatus: 'complete', calendar: null }

vi.mock('@omniply/shared', () => ({
  brandSettingsForUser: vi.fn(async () => null),
  prisma: {
    newsletter: {
      findUnique: vi.fn(async () => ({ id: 'n1', userId: 'u1', topicId: 't1', createdAt: new Date(), topic: TOPIC, featureArticle: { title: 'T', body: 'x'.repeat(300) }, teasers: null, quickHits: null, fun: null, subjectLine: null, previewText: null, sectionsDisabled: null })),
      findMany: vi.fn(async () => []),
      update: (a: unknown) => update(a),
    },
    user: { findUnique: vi.fn(async () => ({ brandSettings: { who: 'W', industry: 'Chiropractor' }, settings: { writingStyle: '' } })) },
    brandSettings: { findFirst: vi.fn(async () => null) },
    newsletterOffer: { findMany: vi.fn(async () => []) },
    lLMUsage: { create: vi.fn(async () => ({})) },
    errorLog: { create: (a: unknown) => errorLog(a) },
  },
}))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../lib/alerts', () => ({ sendFailureAlert: (a: unknown) => alert(a) }))
vi.mock('../../lib/prompt-resolver', () => ({ resolvePromptByKey: vi.fn() }))
vi.mock('../letter', () => ({ letterModeOn: vi.fn(async () => true), generateLetter: (...a: unknown[]) => letter(...a) }))
vi.mock('../letter-inputs', () => ({ loadLetterInputs: vi.fn(async () => ({ practice: 'The Chiropractic Clinic', spelling: 'American', styleForOtherSections: '' })) }))
vi.mock('../short-piece', () => ({ shortPieceOn: vi.fn(async () => true), generateShortPiece: (...a: unknown[]) => shortPiece(...a) }))
vi.mock('../article', () => ({ generateArticle: vi.fn(async () => { throw new Error('the article chain must not run in letter mode') }) }))
vi.mock('../llm', () => ({
  runNewsletterPrompt: vi.fn(async () => ({ content: 'A subject', response: { cost: 0, tokens: { input: 0, output: 0 }, provider: 'x', model: 'y' } })),
  runNewsletterWriterJson: vi.fn(async () => ({ data: {}, response: { cost: 0, tokens: { input: 0, output: 0 }, provider: 'x', model: 'y' } })),
  runNewsletterJsonPrompt: vi.fn(),
}))
vi.mock('../render', () => ({ renderNewsletterHtml: vi.fn(() => '<html></html>'), buildRenderInput: vi.fn(() => ({})) }))
vi.mock('../cover', () => ({ generateCoverImage: vi.fn(async () => ({ summaryTitle: null, summaryImageUrl: null })) }))
vi.mock('../calendar-routing', () => ({ specializationLabel: vi.fn(async () => 'Family care') }))
vi.mock('../../article-pipeline/enrichment/plain-language', () => ({ loadPlainLanguageConfig: vi.fn(async () => null), formatExemplars: vi.fn() }))
vi.mock('../../lib/text/dash-sanitizer', () => ({ sanitizeDashesText: vi.fn(async (t: string) => t) }))
vi.mock('../../article-pipeline/output-cleaner', () => ({ cleanTextOutput: (t: string) => t }))

import { generateNewsletterForCustomer, regenerateNewsletterSection } from '../generate'

const piece = (check?: unknown) => ({ title: 'T', teaser: 'tz', tldr: 'tl', body: '<p>Body.</p>', imageUrl: null, ...(check ? { check } : {}) })
const FAILED = { passed: false, attempts: 2, errors: [{ check: 'practice', quote: 'Her shoes were part of that.', why: 'the story does not mention shoes' }] }
const PASSED = { passed: true, attempts: 1, errors: [] }
const saved = () => update.mock.calls.map((c) => (c[0] as { data: Record<string, unknown> }).data)

beforeEach(() => {
  update.mockClear()
  alert.mockClear()
  errorLog.mockClear()
  letter.mockReset()
  shortPiece.mockReset()
})

describe('an issue whose letter passed', () => {
  it('goes to the client\'s review, and nobody is alerted', async () => {
    letter.mockResolvedValue(piece(PASSED))
    shortPiece.mockResolvedValue(piece(PASSED))
    await generateNewsletterForCustomer('u1', 't1')
    expect(saved()[0].status).toBe('ready_for_review')
    expect(saved()[0].secondaryArticle).toMatchObject({ title: 'T' })
    expect(alert).not.toHaveBeenCalled()
  })
})

describe('an issue whose letter failed its check twice', () => {
  it('is saved whole but held: not ready for review, and operations are told why in the exact words', async () => {
    letter.mockResolvedValue(piece(FAILED))
    shortPiece.mockResolvedValue(piece(PASSED))
    await generateNewsletterForCustomer('u1', 't1')
    expect(saved()[0].status).toBe('failed')
    expect(saved()[0].featureArticle).toMatchObject({ body: '<p>Body.</p>' })
    expect(saved().some((d) => d.status === 'ready_for_review')).toBe(false)
    expect(alert).toHaveBeenCalledTimes(1)
    const sent = alert.mock.calls[0][0] as { errorType: string; message: string; context: { newsletterId: string } }
    expect(sent.errorType).toBe('newsletter_held')
    expect(sent.message).toBe("Newsletter held, not sent to review: the letter did not pass the check after 2 versions: [practice] 'Her shoes were part of that.': the story does not mention shoes")
    expect(sent.context.newsletterId).toBe('n1')
  })

  it('keeps the letter the client already has when a regenerated one fails', async () => {
    letter.mockResolvedValue(piece(FAILED))
    await expect(regenerateNewsletterSection('n1', 'feature')).rejects.toThrow('The new version did not pass our quality check')
    expect(update).not.toHaveBeenCalled()
  })
})

describe('a second piece that failed its check twice', () => {
  it('is dropped with its reason on the Errors page, and the issue still goes to review', async () => {
    letter.mockResolvedValue(piece(PASSED))
    shortPiece.mockResolvedValue(piece({ passed: false, attempts: 2, errors: [{ check: 'number', quote: 'ten pounds per inch', why: 'the research does not say so' }] }))
    await generateNewsletterForCustomer('u1', 't1')
    expect(saved()[0].status).toBe('ready_for_review')
    expect(saved()[0].secondaryArticle).toBeUndefined()
    const row = (errorLog.mock.calls[0][0] as { data: { errorType: string; errorMessage: string } }).data
    expect(row.errorType).toBe('newsletter_section_dropped')
    expect(row.errorMessage).toBe("secondaryArticle: did not pass the check after 2 versions: [number] 'ten pounds per inch': the research does not say so")
    expect(alert).not.toHaveBeenCalled()
  })

  it('keeps the piece the client already has when a regenerated one fails', async () => {
    shortPiece.mockResolvedValue(piece(FAILED))
    await expect(regenerateNewsletterSection('n1', 'secondary')).rejects.toThrow('The new version did not pass our quality check')
    expect(update).not.toHaveBeenCalled()
  })
})
