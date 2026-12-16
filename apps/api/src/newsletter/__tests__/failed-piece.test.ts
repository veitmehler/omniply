import { beforeEach, describe, expect, it, vi } from 'vitest'

// A piece that fails its check twice (Veit, 2026-12-16): it is kept with the exact reasons, the issue goes to the
// client, and it cannot be approved until the client has regenerated or edited the piece.
const update = vi.fn(async (_: unknown) => ({}))
const alert = vi.fn(async (_: unknown) => {})
const errorLog = vi.fn(async (_: unknown) => ({}))
const letter = vi.fn()
const shortPiece = vi.fn()
const subject = vi.fn()
const known = vi.fn()
const TOPIC = { id: 't1', topic: 'Tech neck', secondaryTopic: 'Better sleep', bullet1: 'a', bullet2: 'b', bullet3: 'c', date: new Date('2026-12-16'), recipe: null, recipe2: null, research: {}, researchStatus: 'complete', calendar: null }

vi.mock('@omniply/shared', () => ({
  brandSettingsForUser: vi.fn(async () => null),
  prisma: {
    newsletter: {
      findUnique: vi.fn(async () => ({ id: 'n1', userId: 'u1', topicId: 't1', createdAt: new Date(), topic: TOPIC, featureArticle: { title: 'T', teaser: 'tz', body: 'x'.repeat(300), research: 'FACT: one.' }, secondaryArticle: null, teasers: null, quickHits: { tips: [], facts: ['old fact'] }, fun: { triviaQuestion: 'old?', triviaAnswer: 'old.', joke: null }, subjectLine: 'Old subject', previewText: null, sectionsDisabled: null })),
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
vi.mock('../letter', () => ({
  letterModeOn: vi.fn(async () => true),
  subjectFromLetterOn: vi.fn(async () => true),
  factsOnly: (s: string) => s.replace(/^FACT: /gm, '- '),
  generateLetter: (...a: unknown[]) => letter(...a),
  letterSubject: (...a: unknown[]) => subject(...a),
}))
vi.mock('../letter-inputs', () => ({ loadLetterInputs: vi.fn(async () => ({ practice: 'The Chiropractic Clinic', spelling: 'American', styleForOtherSections: '' })) }))
vi.mock('../short-piece', () => ({ shortPieceOn: vi.fn(async () => true), generateShortPiece: (...a: unknown[]) => shortPiece(...a) }))
vi.mock('../known-facts', () => ({ knownFactsOn: vi.fn(async () => true), generateKnownFacts: (...a: unknown[]) => known(...a), pooledFacts: (...a: string[]) => a.filter(Boolean).join('\n') }))
vi.mock('../article', () => ({ generateArticle: vi.fn(async () => { throw new Error('the article chain must not run in letter mode') }) }))
vi.mock('../llm', () => ({
  runNewsletterPrompt: vi.fn(async () => { throw new Error('the subject line must come from the letter') }),
  runNewsletterWriterJson: vi.fn(async (key: string) => {
    if (key === 'nl_facts_system' || key === 'nl_trivia_system') throw new Error(`${key} must not run: facts and trivia come from the research`)
    return { data: {}, response: { cost: 0, tokens: { input: 0, output: 0 }, provider: 'x', model: 'y' } }
  }),
  runNewsletterJsonPrompt: vi.fn(),
}))
vi.mock('../render', () => ({ renderNewsletterHtml: vi.fn(() => '<html></html>'), buildRenderInput: vi.fn(() => ({})) }))
vi.mock('../cover', () => ({ generateCoverImage: vi.fn(async () => ({ summaryTitle: null, summaryImageUrl: null })) }))
vi.mock('../calendar-routing', () => ({ specializationLabel: vi.fn(async () => 'Family care') }))
vi.mock('../../article-pipeline/enrichment/plain-language', () => ({ loadPlainLanguageConfig: vi.fn(async () => null), formatExemplars: vi.fn() }))
vi.mock('../../lib/text/dash-sanitizer', () => ({ sanitizeDashesText: vi.fn(async (t: string) => t) }))
vi.mock('../../article-pipeline/output-cleaner', () => ({ cleanTextOutput: (t: string) => t }))

import { generateNewsletterForCustomer, notYetApprovable, openChecks, regenerateNewsletterSection, withServerCheck } from '../generate'

const ERR = { check: 'practice', quote: 'Her shoes were part of that.', why: 'Your story does not mention her shoes.' }
const FAILED = { passed: false, attempts: 2, errors: [ERR] }
const PASSED = { passed: true, attempts: 1, errors: [] }
const piece = (check?: unknown) => ({ title: 'T', teaser: 'tz', tldr: 'tl', body: '<p>Body.</p>', imageUrl: null, research: 'FACT: a fact.', ...(check ? { check } : {}) })
const saved = () => update.mock.calls.map((c) => (c[0] as { data: Record<string, unknown> }).data)

beforeEach(() => {
  update.mockClear()
  alert.mockClear()
  errorLog.mockClear()
  letter.mockReset()
  shortPiece.mockReset()
  subject.mockReset().mockResolvedValue({ subjectLine: 'Your neck flinches first', previewText: 'One small thing to practice before you go.', from: 'letter' })
  known.mockReset().mockResolvedValue({ facts: ['Fact one.', 'Fact two.'], triviaQuestion: 'Which muscles react first?', triviaAnswer: 'The ones in your neck.' })
})

describe('an issue whose pieces passed', () => {
  it('goes to review with its subject line from the letter and its facts and trivia from the research', async () => {
    letter.mockResolvedValue(piece(PASSED))
    shortPiece.mockResolvedValue(piece(PASSED))
    await generateNewsletterForCustomer('u1', 't1')
    const data = saved()[0]
    expect(data.status).toBe('ready_for_review')
    expect(data.subjectLine).toBe('Your neck flinches first')
    expect(data.previewText).toBe('One small thing to practice before you go.')
    expect(data.quickHits).toMatchObject({ facts: ['Fact one.', 'Fact two.'] })
    expect(data.fun).toMatchObject({ triviaQuestion: 'Which muscles react first?', triviaAnswer: 'The ones in your neck.' })
    // The facts writer was handed the research of both pieces and what they already said.
    const input = known.mock.calls[0][0] as { research: string; alreadySaid: string[] }
    expect(input.research).toBe('- a fact.\n- a fact.')
    expect(input.alreadySaid).toEqual(['<p>Body.</p>', '<p>Body.</p>'])
    expect(alert).not.toHaveBeenCalled()
    expect(openChecks(data)).toEqual([])
  })

  it('leaves the facts and the trivia out, with the reason, when they cannot be written from the research', async () => {
    letter.mockResolvedValue(piece(PASSED))
    shortPiece.mockResolvedValue(piece(PASSED))
    known.mockRejectedValue(new Error('the research of this issue found no fact that holds, so none is printed'))
    await generateNewsletterForCustomer('u1', 't1')
    expect(saved()[0].quickHits).toMatchObject({ facts: [] })
    expect(saved()[0].fun).toMatchObject({ triviaQuestion: null, triviaAnswer: null })
    const rows = errorLog.mock.calls.map((c) => (c[0] as { data: { errorMessage: string } }).data.errorMessage)
    expect(rows).toEqual(['facts: the research of this issue found no fact that holds, so none is printed', 'trivia: the research of this issue found no fact that holds, so none is printed'])
  })
})

describe('an issue whose letter failed its check twice', () => {
  it('goes to the client with the exact reasons, cannot be approved yet, and operations are told', async () => {
    letter.mockResolvedValue(piece(FAILED))
    shortPiece.mockResolvedValue(piece(PASSED))
    await generateNewsletterForCustomer('u1', 't1')
    const data = saved()[0]
    expect(data.status).toBe('ready_for_review')
    expect(data.featureArticle).toMatchObject({ body: '<p>Body.</p>', check: FAILED })
    const open = openChecks(data)
    expect(open).toEqual([{ section: 'featureArticle', label: 'the letter', errors: [ERR], problem: null }])
    expect(notYetApprovable(open)).toBe('This newsletter cannot be approved yet: our check found points in the letter that are still open. Regenerate it or edit the text, then approve.')
    expect(alert).toHaveBeenCalledTimes(1)
    const sent = alert.mock.calls[0][0] as { errorType: string; message: string }
    expect(sent.errorType).toBe('newsletter_check_failed')
    expect(sent.message).toContain("the letter did not pass the check after 2 versions: [practice] 'Her shoes were part of that.': Your story does not mention her shoes.")
  })

  it('shows the client a regenerated letter that failed too, with its reasons, and writes the subject line for it', async () => {
    letter.mockResolvedValue(piece(FAILED))
    await regenerateNewsletterSection('n1', 'feature')
    const data = saved()[0]
    expect(data.featureArticle).toMatchObject({ check: FAILED })
    expect(data.subjectLine).toBe('Your neck flinches first')
    expect(openChecks(data)).toHaveLength(1)
  })
})

describe('a second article that failed its check twice', () => {
  it('is kept with its reasons like the letter, unless the client switches the section off for this issue', async () => {
    letter.mockResolvedValue(piece(PASSED))
    shortPiece.mockResolvedValue(piece(FAILED))
    await generateNewsletterForCustomer('u1', 't1')
    const data = saved()[0]
    expect(data.secondaryArticle).toMatchObject({ check: FAILED })
    const open = openChecks(data)
    expect(open.map((o) => o.label)).toEqual(['the second article'])
    expect(openChecks({ ...data, sectionsDisabled: ['secondaryArticle'] })).toEqual([])
    expect(notYetApprovable([...openChecks({ featureArticle: piece(FAILED) }), ...open])).toContain('points in the letter and the second article that are still open. Regenerate them or edit the text')
  })
})

describe('an edit by the client', () => {
  const stored = piece(FAILED)
  const now = new Date('2026-12-16T12:00:00Z')

  it('deals with a failed piece: after it, the issue can be approved', () => {
    const edited = withServerCheck(stored, { ...stored, body: '<p>Body, without the shoes.</p>' }, now) as { check: Record<string, unknown> }
    expect(edited.check).toMatchObject({ passed: false, errors: [ERR], resolvedBy: 'edit', resolvedAt: '2026-12-16T12:00:00.000Z' })
    expect(openChecks({ featureArticle: edited })).toEqual([])
  })

  it('does not count when nothing was changed, or when only the picture was', () => {
    expect(openChecks({ featureArticle: withServerCheck(stored, { ...stored }, now) })).toHaveLength(1)
    expect(openChecks({ featureArticle: withServerCheck(stored, { ...stored, imageUrl: 'https://x/y.jpg' }, now) })).toHaveLength(1)
  })

  it('cannot rewrite the result of the check or the research: both stay what the server holds', () => {
    const forged = withServerCheck(stored, { ...stored, check: PASSED, research: 'FACT: invented.' }, now) as { check: unknown; research: string }
    expect(forged.check).toEqual(FAILED)
    expect(forged.research).toBe('FACT: a fact.')
    // A piece that never had a check gets none from the client either.
    expect(withServerCheck({ title: 'T', body: 'b' }, { title: 'T', body: 'c', check: PASSED })).toEqual({ title: 'T', body: 'c' })
  })

  it('leaves a piece that passed as it was', () => {
    const ok = piece(PASSED)
    expect((withServerCheck(ok, { ...ok, body: '<p>New.</p>' }, now) as { check: unknown }).check).toEqual(PASSED)
  })
})

describe('regenerating the small sections', () => {
  it('writes new facts from the research and keeps the ones the client has when none can be written', async () => {
    await regenerateNewsletterSection('n1', 'quickHits')
    expect(saved()[0].quickHits).toMatchObject({ facts: ['Fact one.', 'Fact two.'] })
    update.mockClear()
    known.mockRejectedValue(new Error('did not pass the check after 2 versions'))
    await regenerateNewsletterSection('n1', 'quickHits')
    expect(saved()[0].quickHits).toMatchObject({ facts: ['old fact'] })
  })

  it('writes a new trivia question from the research and keeps the old one when none can be written', async () => {
    await regenerateNewsletterSection('n1', 'fun')
    expect(saved()[0].fun).toMatchObject({ triviaQuestion: 'Which muscles react first?' })
    update.mockClear()
    known.mockRejectedValue(new Error('no'))
    await regenerateNewsletterSection('n1', 'fun')
    expect(saved()[0].fun).toMatchObject({ triviaQuestion: 'old?', triviaAnswer: 'old.' })
  })

  it('writes the subject line and the preview text from the letter the issue has', async () => {
    await regenerateNewsletterSection('n1', 'subject')
    expect(saved()[0]).toMatchObject({ subjectLine: 'Your neck flinches first' })
    expect(saved()[0].previewText).toBeUndefined()
    update.mockClear()
    await regenerateNewsletterSection('n1', 'preview')
    expect(saved()[0]).toMatchObject({ previewText: 'One small thing to practice before you go.' })
  })
})
