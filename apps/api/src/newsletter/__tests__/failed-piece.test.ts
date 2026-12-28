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
const tips = vi.fn()
const research = vi.fn()
const TOPIC = { id: 't1', topic: 'Tech neck', secondaryTopic: 'Better sleep', bullet1: 'a', bullet2: 'b', bullet3: 'c', date: new Date('2026-12-16'), recipe: null, recipe2: null, research: {}, researchStatus: 'complete', calendar: null }

vi.mock('@omniply/shared', () => ({
  brandSettingsForUser: vi.fn(async () => null),
  prisma: {
    newsletter: {
      findUnique: vi.fn(async () => ({ id: 'n1', userId: 'u1', topicId: 't1', createdAt: new Date(), topic: TOPIC, featureArticle: { title: 'T', teaser: 'tz', body: 'x'.repeat(300), research: 'FACT: one.' }, secondaryArticle: null, teasers: null, quickHits: { tips: ['old tip'], facts: ['old fact'] }, fun: { triviaQuestion: 'old?', triviaAnswer: 'old.', joke: null }, subjectLine: 'Old subject', previewText: null, sectionsDisabled: null })),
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
  ISSUE_FACTS: 10,
  factsOnly: (s: string) => s.replace(/^FACT: /gm, '- '),
  pieceResearch: (...a: unknown[]) => research(...a),
  generateLetter: (...a: unknown[]) => letter(...a),
  letterSubject: (...a: unknown[]) => subject(...a),
}))
vi.mock('../letter-inputs', () => ({ loadLetterInputs: vi.fn(async () => ({ practice: 'The Chiropractic Clinic', spelling: 'American', styleForOtherSections: '', practiceOffers: 'A first visit takes 45 minutes.' })) }))
vi.mock('../short-piece', () => ({ shortPieceOn: vi.fn(async () => true), generateShortPiece: (...a: unknown[]) => shortPiece(...a) }))
vi.mock('../known-facts', async () => {
  const real = await vi.importActual<typeof import('../known-facts')>('../known-facts')
  return { FACTS_WANTED: real.FACTS_WANTED, fillFacts: real.fillFacts, knownFactsOn: vi.fn(async () => true), generateKnownFacts: (...a: unknown[]) => known(...a), pooledFacts: (...a: string[]) => a.filter(Boolean).join('\n') }
})
vi.mock('../known-tips', () => ({ knownTipsOn: vi.fn(async () => true), generateKnownTips: (...a: unknown[]) => tips(...a) }))
vi.mock('../article', () => ({ generateArticle: vi.fn(async () => { throw new Error('the article chain must not run in letter mode') }) }))
vi.mock('../llm', () => ({
  runNewsletterPrompt: vi.fn(async () => { throw new Error('the subject line must come from the letter') }),
  runNewsletterWriterJson: vi.fn(async (key: string) => {
    if (key === 'nl_facts_system' || key === 'nl_trivia_system' || key === 'nl_tips_system') throw new Error(`${key} must not run: tips, facts and trivia come from the research`)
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

import { MAX_FLAGGED_REGENERATIONS, confirmedByOwner, generateNewsletterForCustomer, noMoreRegenerations, notConfirmable, notFixable, notYetApprovable, openChecks, regenerateNewsletterSection, regenerateRefused, regenerationsOf, regenerationsUsedUp, withServerCheck } from '../generate'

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
  known.mockReset().mockResolvedValue({ facts: ['Fact one.', 'Fact two.', 'Fact three.', 'Fact four.'], triviaQuestion: 'Which muscles react first?', triviaAnswer: 'The ones in your neck.' })
  research.mockReset().mockResolvedValue({ facts: '- one more fact.', full: 'FACT: one more fact.' })
  tips.mockReset().mockResolvedValue({ tips: ['Tip one.', 'Tip two.', 'Tip three.'] })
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
    expect(data.quickHits).toMatchObject({ facts: ['Fact one.', 'Fact two.', 'Fact three.', 'Fact four.'] })
    expect(data.fun).toMatchObject({ triviaQuestion: 'Which muscles react first?', triviaAnswer: 'The ones in your neck.' })
    // The facts writer was handed the research of both pieces and what they already said.
    const input = known.mock.calls[0][0] as { research: string; fallbackResearch: string; alreadySaid: string[]; moreResearch: (have: string) => Promise<string> }
    // The facts are on the newsletter's topic: the letter's research, with the second article's only as a reserve.
    expect(input.research).toBe('- a fact.')
    expect(input.fallbackResearch).toBe('- a fact.')
    expect(input.alreadySaid).toEqual(['<p>Body.</p>', '<p>Body.</p>'])
    // Where the research is too thin for four facts, the facts writer can have the NEWSLETTER'S topic searched once more.
    expect(await input.moreResearch('- a fact.')).toBe('- one more fact.')
    expect(research.mock.calls[0][0]).toBe('Tech neck')
    expect(research.mock.calls[0][4]).toBe('- a fact.')
    // The tips are on the newsletter's topic: the letter's research only, the practice's notes, the angles of the
    // topic, and the letter and the facts so that none is repeated. The second article is not among them.
    expect(data.quickHits).toMatchObject({ tips: ['Tip one.', 'Tip two.', 'Tip three.'] })
    const tipsInput = tips.mock.calls[0][0] as { topic: string; research: string; angles: string[]; alreadySaid: string[]; practiceOffers: string }
    expect(tipsInput.topic).toBe('Tech neck')
    expect(tipsInput.research).toBe('- a fact.')
    expect(tipsInput.practiceOffers).toBe('A first visit takes 45 minutes.')
    expect(tipsInput.angles).toEqual(['a', 'b', 'c'])
    // The tips are told the letter, the facts and the trivia, so that no tip repeats a fact or gives the answer away.
    expect(tipsInput.alreadySaid).toEqual(['<p>Body.</p>', 'Fact one.\nFact two.\nFact three.\nFact four.', 'Which muscles react first? The ones in your neck.'])
    expect(errorLog).not.toHaveBeenCalled()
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

describe('the tips of an issue', () => {
  it('are left out, with the reason, when none passes the check', async () => {
    letter.mockResolvedValue(piece(PASSED))
    shortPiece.mockResolvedValue(piece(PASSED))
    tips.mockRejectedValue(new Error("did not pass the check after 2 versions: 'Expect a pressure test.': Your practice notes do not say this."))
    await generateNewsletterForCustomer('u1', 't1')
    expect(saved()[0].quickHits).toMatchObject({ tips: [], facts: ['Fact one.', 'Fact two.', 'Fact three.', 'Fact four.'] })
    const rows = errorLog.mock.calls.map((c) => (c[0] as { data: { errorMessage: string } }).data.errorMessage)
    expect(rows).toEqual(["tips: did not pass the check after 2 versions: 'Expect a pressure test.': Your practice notes do not say this."])
  })

  it('stay in when the check took one out, and a single tip left is noted as too few', async () => {
    letter.mockResolvedValue(piece(PASSED))
    shortPiece.mockResolvedValue(piece(PASSED))
    tips.mockResolvedValue({ tips: ['Tip one.'], check: { passed: false, attempts: 2, errors: [{ check: 'practice', quote: 'Expect a pressure test.', why: 'Your practice notes do not say this.' }] } })
    await generateNewsletterForCustomer('u1', 't1')
    expect(saved()[0].quickHits).toMatchObject({ tips: ['Tip one.'] })
    const rows = errorLog.mock.calls.map((c) => (c[0] as { data: { errorMessage: string } }).data.errorMessage)
    expect(rows).toEqual(["tips: left out after the check: [practice] 'Expect a pressure test.': Your practice notes do not say this."])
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
    expect(notYetApprovable(open)).toBe('This newsletter cannot be approved yet: our check found points in the letter that are still open. Regenerate it, edit the text, or confirm that it is correct as written, then approve.')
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
    expect(notYetApprovable([...openChecks({ featureArticle: piece(FAILED) }), ...open])).toContain('points in the letter and the second article that are still open. Regenerate them, edit the text, or confirm')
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

describe('a failed piece its owner confirms as correct', () => {
  const now = new Date('2026-12-17T12:00:00Z')

  it('keeps its words and its errors, and no longer stands in the way of approval', () => {
    const stored = piece(FAILED)
    expect(notConfirmable(stored)).toBeNull()
    const confirmed = confirmedByOwner(stored, now) as { body: string; research: string; check: Record<string, unknown> }
    expect(confirmed.body).toBe('<p>Body.</p>')
    expect(confirmed.research).toBe('FACT: a fact.')
    expect(confirmed.check).toEqual({ ...FAILED, resolvedBy: 'owner', resolvedAt: '2026-12-17T12:00:00.000Z' })
    expect(openChecks({ featureArticle: confirmed })).toEqual([])
    // The piece that was handed in is not changed.
    expect((stored as unknown as { check: Record<string, unknown> }).check.resolvedBy).toBeUndefined()
  })

  it('cannot be confirmed when the check never ran: there is nothing the owner could confirm', () => {
    const unchecked = piece({ passed: false, attempts: 1, errors: [], problem: 'the check could not be run: timeout' })
    expect(notConfirmable(unchecked)).toContain('could not be completed')
    expect(confirmedByOwner(unchecked, now)).toBeNull()
  })

  it('cannot be confirmed when it names a price: no price is ever printed', () => {
    const priced = piece({ passed: false, attempts: 2, errors: [ERR, { check: 'number', quote: 'A session is $95.', why: 'This names a price; no price is ever printed in a newsletter.' }] })
    expect(notConfirmable(priced)).toContain('a price cannot be confirmed')
    expect(confirmedByOwner(priced, now)).toBeNull()
  })

  it('has nothing to confirm on a piece that passed, was edited, was confirmed before, or does not exist', () => {
    for (const p of [piece(PASSED), piece({ ...FAILED, resolvedBy: 'edit' }), piece({ ...FAILED, resolvedBy: 'owner' }), piece(), null]) {
      expect(notConfirmable(p)).toBe('There is nothing to confirm for this section.')
      expect(confirmedByOwner(p, now)).toBeNull()
    }
  })
})

describe('regenerating the small sections', () => {
  it('writes new tips from the research and keeps the ones the client has when none can be written', async () => {
    await regenerateNewsletterSection('n1', 'quickHits')
    expect(saved()[0].quickHits).toMatchObject({ tips: ['Tip one.', 'Tip two.', 'Tip three.'] })
    update.mockClear()
    tips.mockRejectedValue(new Error('did not pass the check after 2 versions'))
    await regenerateNewsletterSection('n1', 'quickHits')
    expect(saved()[0].quickHits).toMatchObject({ tips: ['old tip'], facts: ['Fact one.', 'Fact two.', 'Fact three.', 'Fact four.'] })
  })

  it('writes new facts from the research and keeps the ones the client has when none can be written', async () => {
    await regenerateNewsletterSection('n1', 'quickHits')
    expect(saved()[0].quickHits).toMatchObject({ facts: ['Fact one.', 'Fact two.', 'Fact three.', 'Fact four.'] })
    update.mockClear()
    known.mockRejectedValue(new Error('did not pass the check after 2 versions'))
    await regenerateNewsletterSection('n1', 'quickHits')
    expect(saved()[0].quickHits).toMatchObject({ facts: ['old fact'] })
  })

  it('never leaves the client with fewer facts than before: where fewer than four new ones passed, the old ones fill the section up', async () => {
    known.mockResolvedValue({ facts: ['Fact one.'], triviaQuestion: null, triviaAnswer: null, short: '1 of 4 facts passed the check' })
    await regenerateNewsletterSection('n1', 'quickHits')
    expect(saved()[0].quickHits).toMatchObject({ facts: ['Fact one.', 'old fact'] })
  })

  // Nothing in an issue gives the trivia away (Veit, 2026-12-28): the trivia the issue holds stays on a
  // regeneration of the facts and tips, so neither a new item nor an old one put back may state what it asks for.
  it('lets no fact and no tip state what the held trivia asks for, new or put back', async () => {
    const KIDNEYS = 'Healthy kidneys filter about half a cup of blood every minute to remove wastes and extra water.'
    const { prisma } = await import('@omniply/shared')
    const find = vi.mocked(prisma.newsletter.findUnique)
    const usual = find.getMockImplementation()!
    find.mockImplementation((async () => ({
      ...(await (usual as unknown as () => Promise<Record<string, unknown>>)()),
      featureArticle: { title: 'T', teaser: 'tz', body: 'x'.repeat(300), research: `FACT: ${KIDNEYS}` },
      quickHits: { tips: [`Remember: ${KIDNEYS.toLowerCase()}`, 'old tip'], facts: [`${KIDNEYS} They work all day.`, 'old fact'] },
      fun: { triviaQuestion: 'How much blood do your kidneys filter a minute?', triviaAnswer: `Half a cup. ${KIDNEYS}`, joke: null },
    })) as never)
    try {
      known.mockResolvedValue({ facts: [`${KIDNEYS.replace('.', ',')} all day long.`, 'Fact two.'], triviaQuestion: null, triviaAnswer: null })
      tips.mockRejectedValue(new Error('no new tips'))
      await regenerateNewsletterSection('n1', 'quickHits')
      expect(saved()[0].quickHits).toEqual({ tips: ['old tip'], facts: ['Fact two.', 'old fact'] })
      // The trivia's fact was also kept from the research the tips were to be written from.
      expect((tips.mock.calls[0][0] as { research: string }).research).not.toContain('half a cup')
    } finally {
      find.mockImplementation(usual)
    }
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

// Only the piece with the error is written again, on the research the issue already has, and only so often
// (Veit, 2026-12-18: "it doesn't make sense to run a new research and then have different facts for the same
// newsletter issue" and "after a set number of regenerations, we should hide the regenerate button").
describe('regenerating a piece', () => {
  it('hands the writer the research the issue already holds, and counts the regeneration', async () => {
    letter.mockResolvedValueOnce({ title: 'New', teaser: 't', tldr: '', body: '<p>new</p>', imageUrl: null, research: 'FACT: one.', check: { passed: true, errors: [], attempts: 1 } })
    subject.mockResolvedValueOnce({ subjectLine: 'S', previewText: 'P' })
    await regenerateNewsletterSection('n1', 'feature')
    // generateLetter(topic, bullets, voice, imageKey, usage, inputs, opts)
    expect(letter.mock.calls[letter.mock.calls.length - 1][6]).toEqual({ research: 'FACT: one.' })
    const article = saved()[0].featureArticle as { regenerations: number; title: string }
    expect(article.title).toBe('New')
    expect(article.regenerations).toBe(1)
  })
  it('counts on from what the piece already holds, and reads no count as none', () => {
    expect(regenerationsOf({ regenerations: 2 })).toBe(2)
    expect(regenerationsOf({})).toBe(0)
    expect(regenerationsOf(null)).toBe(0)
    expect(regenerationsOf({ regenerations: 'many' })).toBe(0)
  })
  const FLAG = { passed: false, errors: [{ check: 'practice', quote: 'a 90-minute scan', why: 'Your practice notes say 45 minutes.' }], attempts: 2 }
  it('is no longer offered for a flagged piece that was regenerated twice, and stays open for every other piece', () => {
    expect(MAX_FLAGGED_REGENERATIONS).toBe(2)
    expect(regenerationsUsedUp({ body: 'b', check: FLAG, regenerations: 2 })).toBe(true)
    expect(regenerationsUsedUp({ body: 'b', check: FLAG, regenerations: 1 })).toBe(false)
    // Not flagged: no limit, however often it was written again.
    expect(regenerationsUsedUp({ body: 'b', check: { passed: true, errors: [], attempts: 1 }, regenerations: 9 })).toBe(false)
    // Dealt with by an edit or by the owner's confirmation: no longer flagged.
    expect(regenerationsUsedUp({ body: 'b', check: { ...FLAG, resolvedBy: 'edit' }, regenerations: 5 })).toBe(false)
  })
  it('refuses that piece and "everything", names the ways on, and lets the other sections be regenerated', () => {
    const nl = { featureArticle: { body: 'b', check: FLAG, regenerations: 2 }, secondaryArticle: { body: 'c', check: FLAG, regenerations: 0 } }
    expect(regenerateRefused(nl, 'feature')).toBe(noMoreRegenerations('the letter'))
    expect(noMoreRegenerations('the letter')).toContain('You have regenerated the letter twice')
    expect(noMoreRegenerations('the letter')).toContain('"Fix this point for me"')
    expect(regenerateRefused(nl, 'all')).toBe(noMoreRegenerations('the letter'))
    expect(regenerateRefused(nl, 'secondary')).toBeNull()
    expect(regenerateRefused(nl, 'quickHits')).toBeNull()
    expect(regenerateRefused(nl, 'fun')).toBeNull()
    // A second article the client switched off holds nothing up.
    expect(regenerateRefused({ secondaryArticle: { body: 'c', check: FLAG, regenerations: 3 }, sectionsDisabled: ['secondaryArticle'] }, 'all')).toBeNull()
  })
  it('keeps the count the server holds when the client sends an edited piece back', () => {
    const stored = { title: 'T', body: '<p>old</p>', check: FLAG, regenerations: 2 }
    const after = withServerCheck(stored, { title: 'T', body: '<p>new</p>', regenerations: 0 }) as { regenerations: number; check: { resolvedBy?: string } }
    expect(after.regenerations).toBe(2)
    expect(after.check.resolvedBy).toBe('edit')
  })
  it('can be fixed in place when the check quotes one or two points in the body, and not otherwise', () => {
    expect(notFixable({ title: 'T', teaser: '', body: '<p>We offer a 90-minute scan to all.</p>', check: FLAG })).toBeNull()
    expect(notFixable({ title: 'T', teaser: '', body: '<p>Nothing of the kind here.</p>', check: FLAG })).toContain('cannot be fixed one by one')
    expect(notFixable({ title: 'T', teaser: '', body: '<p>x</p>', check: { passed: true, errors: [], attempts: 1 } })).toBe('There is nothing to fix for this section.')
  })
})

// Research reuse applies to every way of writing a part of an issue again (Veit, 2026-12-18: it "needs to apply to
// all generations").
describe('writing parts of an issue again never searches for new facts', () => {
  it('the facts and the trivia rest on the research the issue holds: the writer is given no way to search again', async () => {
    known.mockResolvedValue({ facts: ['f1', 'f2', 'f3', 'f4'], triviaQuestion: 'Q?', triviaAnswer: 'A.' })
    tips.mockResolvedValue({ tips: ['t1', 't2'] })
    await regenerateNewsletterSection('n1', 'quickHits')
    expect((known.mock.calls[known.mock.calls.length - 1][0] as { moreResearch?: unknown }).moreResearch).toBeUndefined()
    await regenerateNewsletterSection('n1', 'fun')
    expect((known.mock.calls[known.mock.calls.length - 1][0] as { moreResearch?: unknown }).moreResearch).toBeUndefined()
  })
  it('a first issue may still search once more when its research is too thin for four facts', async () => {
    letter.mockResolvedValue(piece({ passed: true, errors: [], attempts: 1 }))
    known.mockResolvedValue({ facts: ['f1', 'f2', 'f3', 'f4'], triviaQuestion: 'Q?', triviaAnswer: 'A.' })
    tips.mockResolvedValue({ tips: ['t1', 't2'] })
    await generateNewsletterForCustomer('u1', 't1')
    expect(typeof (known.mock.calls[known.mock.calls.length - 1][0] as { moreResearch?: unknown }).moreResearch).toBe('function')
    // No research is handed in for a first issue: the letter searches.
    expect(letter.mock.calls[letter.mock.calls.length - 1][6]).toEqual({ research: undefined })
  })
  it('"Regenerate everything" writes the new letter on the research the old one had', async () => {
    letter.mockResolvedValue(piece({ passed: true, errors: [], attempts: 1 }))
    known.mockResolvedValue({ facts: ['f1', 'f2', 'f3', 'f4'], triviaQuestion: 'Q?', triviaAnswer: 'A.' })
    tips.mockResolvedValue({ tips: ['t1', 't2'] })
    await regenerateNewsletterSection('n1', 'all')
    expect(letter.mock.calls[letter.mock.calls.length - 1][6]).toEqual({ research: 'FACT: one.' })
  })
})

