import { beforeEach, describe, expect, it, vi } from 'vitest'

const jsonPrompt = vi.fn()
vi.mock('@omniply/shared', () => ({ prisma: {} }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../lib/prompt-resolver', () => ({ resolvePromptByKey: vi.fn() }))
vi.mock('../llm', () => ({ runNewsletterJsonPrompt: (...a: unknown[]) => jsonPrompt(...a) }))

import { CHECK_SYSTEM_PROMPT, CHECK_USER_PROMPT, checkNotes, checkOnce, errorsInWords, keepQuoted, plainText, priceErrors, readErrors, stillOpen, writeChecked, type CheckSources } from '../piece-check'
import { notPassedReason } from '../generate'

vi.mock('../article', () => ({ generateArticle: vi.fn() }))
vi.mock('../letter', () => ({ generateLetter: vi.fn(), letterModeOn: vi.fn(), factsOnly: vi.fn(), letterSubject: vi.fn(), subjectFromLetterOn: vi.fn() }))
vi.mock('../known-facts', () => ({ generateKnownFacts: vi.fn(), knownFactsOn: vi.fn(), pooledFacts: vi.fn() }))
vi.mock('../letter-inputs', () => ({ loadLetterInputs: vi.fn() }))
vi.mock('../short-piece', () => ({ generateShortPiece: vi.fn(), shortPieceOn: vi.fn() }))
vi.mock('../../lib/alerts', () => ({ sendFailureAlert: vi.fn() }))
vi.mock('../render', () => ({ renderNewsletterHtml: vi.fn(), buildRenderInput: vi.fn() }))
vi.mock('../cover', () => ({ generateCoverImage: vi.fn() }))
vi.mock('../calendar-routing', () => ({ specializationLabel: vi.fn() }))
vi.mock('../../article-pipeline/enrichment/plain-language', () => ({ loadPlainLanguageConfig: vi.fn(), formatExemplars: vi.fn() }))
vi.mock('../../lib/text/dash-sanitizer', () => ({ sanitizeDashesText: vi.fn() }))

const usage = { record: vi.fn(async () => {}) }
const sources: CheckSources = { pieceKind: 'a letter', author: 'Dr. Elena Vargas', practice: 'The Chiropractic Clinic', practiceFacts: 'A clinic in Miami.', practiceOffers: '', material: 'My grandmother gardened through back pain.', voiceCard: '', signatureLine: 'spines keeping receipts', research: '- Sitting still stiffens the neck.' }
const piece = (body: string) => ({ title: 'Your Spine Reads Too', teaser: 'A chair, a book and three hours.', body })
// The slips Veit and two outside reads found in the first letters (2026-12-15).
const LETTER = `<p>You sit in the car line with your phone. My spine keeps receipts.</p><p>Rest your elbow on a armrest. Her shoes were part of that.</p><ul><li>Stand with your back against a wall while you wait in the car line.</li></ul>`
const answer = (errors: unknown[]) => ({ data: { errors }, response: { cost: 0.01 } })

beforeEach(() => {
  jsonPrompt.mockReset()
  usage.record.mockClear()
})

describe('reading a piece', () => {
  it('sees the words a reader sees', () => {
    expect(plainText('<p>One&nbsp;two.</p><ul><li>It&rsquo;s three</li></ul>')).toBe("One two.\nIt's three")
  })

  it('counts only errors it can point at in the text', () => {
    const errors = [
      { check: 'language' as const, quote: 'a armrest', why: 'wrong article' },
      { check: 'language' as const, quote: 'My  spine keeps receipts.', why: 'the wrong person owns the spine' },
      { check: 'practice' as const, quote: 'Her shoes were part of that... and more', why: 'not in the story' },
      { check: 'number' as const, quote: 'ten pounds per inch', why: 'not in the research' },
      { check: 'language' as const, quote: 'x', why: 'too short to mean anything' },
    ]
    expect(keepQuoted(errors, piece(LETTER)).map((e) => e.quote)).toEqual(['a armrest', 'My  spine keeps receipts.', 'Her shoes were part of that... and more'])
    // The title and the teaser are part of the piece.
    expect(keepQuoted([{ check: 'language', quote: 'a chair, a book', why: 'w' }], piece(LETTER))).toHaveLength(1)
  })

  it('takes a promised result and a loose end as errors too', () => {
    expect(readErrors({ errors: [{ check: 'claim', quote: 'fixes back pain for good', why: 'This promises a result.' }, { check: 'thread', quote: 'a spot in the suitcase', why: 'The letter never mentions a trip.' }] }).map((e) => e.check)).toEqual(['claim', 'thread'])
  })

  it('knows which failed piece the client still has to deal with', () => {
    expect(stillOpen({ passed: false, errors: [], attempts: 2 })).toBe(true)
    expect(stillOpen({ passed: false, errors: [], attempts: 2, resolvedBy: 'edit' })).toBe(false)
    expect(stillOpen({ passed: true, errors: [], attempts: 1 })).toBe(false)
    expect(stillOpen(undefined)).toBe(false)
  })

  it('takes only errors of the known kinds that carry a quote', () => {
    expect(readErrors({ errors: [{ check: 'style', quote: 'q', why: 'w' }, { check: 'number', quote: '', why: 'w' }, { check: 'instruction', quote: ' wall ', why: 'cannot be done' }, 'nonsense'] })).toEqual([{ check: 'instruction', quote: 'wall', why: 'cannot be done' }])
    expect(readErrors(null)).toEqual([])
    expect(readErrors({ errors: 'none' })).toEqual([])
  })

  it('finds a price in code, whatever the check says', () => {
    expect(priceErrors(piece('<p>A first visit is $95 and worth it.</p><p>Nothing here.</p>'))).toEqual([{ check: 'number', quote: 'A first visit is $95 and worth it.', why: 'This names a price; no price is ever printed in a newsletter.' }])
    expect(priceErrors(piece('<p>Set a timer for 20 minutes.</p>'))).toEqual([])
  })
})

describe('the check prompts', () => {
  it('ask for the six kinds of error and nothing about style', () => {
    for (const kind of ['1. practice:', '2. number:', '3. instruction:', '4. language:', '5. claim:', '6. thread:']) expect(CHECK_SYSTEM_PROMPT).toContain(kind)
    // The reasons are read by the practice's owner, so they are written for the owner.
    expect(CHECK_SYSTEM_PROMPT).toContain("Write 'why' for the owner of the practice")
    expect(CHECK_USER_PROMPT).toContain('ADVERTISING RULES')
    expect(CHECK_SYSTEM_PROMPT).toContain('You do not judge style, voice, humor, opinions or structure, and you suggest no rewrites.')
    expect(CHECK_SYSTEM_PROMPT + CHECK_USER_PROMPT).not.toMatch(/[–—]/)
  })

  it('hands the checker the piece as plain text and everything the writer was given', async () => {
    jsonPrompt.mockResolvedValue(answer([]))
    await checkOnce(piece(LETTER), { ...sources, practiceOffers: '' }, usage)
    const [key, vars] = jsonPrompt.mock.calls[0] as [string, Record<string, string>]
    expect(key).toBe('nl_piece_check')
    expect(vars.body).toContain('Rest your elbow on a armrest.')
    expect(vars.body).not.toContain('<p>')
    expect(vars.practiceOffers).toBe('(none)')
    expect(vars.material).toBe('My grandmother gardened through back pain.')
    expect(vars.research).toBe('- Sitting still stiffens the neck.')
    expect(vars.restrictions).toBe('(none on record beyond the rule above)')
    expect(usage.record).toHaveBeenCalledTimes(1)
  })
})

describe('write, check, write once more', () => {
  it('passes a clean first version without writing again', async () => {
    jsonPrompt.mockResolvedValue(answer([]))
    const write = vi.fn(async () => piece('<p>Clean.</p>'))
    const { piece: out, check } = await writeChecked(write, sources, usage)
    expect(write).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith('')
    expect(check).toEqual({ passed: true, errors: [], attempts: 1 })
    expect(out.body).toBe('<p>Clean.</p>')
  })

  it('has a turned-down letter written again from its brief, with the errors named, and never patches it', async () => {
    jsonPrompt.mockResolvedValueOnce(answer([{ check: 'language', quote: 'a armrest', why: 'wrong article' }, { check: 'instruction', quote: 'Stand with your back against a wall while you wait in the car line.', why: 'nobody can stand at a wall while sitting in a car' }])).mockResolvedValueOnce(answer([]))
    const write = vi.fn(async (notes: string) => piece(notes ? '<p>Second version.</p>' : LETTER))
    const { piece: out, check } = await writeChecked(write, sources, usage)
    expect(write).toHaveBeenCalledTimes(2)
    const notes = write.mock.calls[1][0]
    expect(notes).toContain("- 'a armrest': wrong article")
    expect(notes).toContain('nobody can stand at a wall while sitting in a car')
    expect(notes).toContain('Write the piece afresh from this brief.')
    expect(out.body).toBe('<p>Second version.</p>')
    expect(check).toMatchObject({ passed: true, errors: [], attempts: 2 })
    // What the first version was turned down for stays with the piece, for whoever asks why it was written twice.
    expect(check.turnedDown?.map((e) => e.quote)).toEqual(['a armrest', 'Stand with your back against a wall while you wait in the car line.'])
  })

  it('stops after the second version: a letter that fails twice comes back as not passed, with its errors', async () => {
    jsonPrompt.mockResolvedValueOnce(answer([{ check: 'language', quote: 'a armrest', why: 'wrong article' }])).mockResolvedValueOnce(answer([{ check: 'practice', quote: 'Her shoes were part of that.', why: 'the story does not mention shoes' }]))
    const write = vi.fn(async () => piece(LETTER))
    const { check } = await writeChecked(write, sources, usage)
    expect(write).toHaveBeenCalledTimes(2)
    expect(jsonPrompt).toHaveBeenCalledTimes(2)
    expect(check.passed).toBe(false)
    expect(check.attempts).toBe(2)
    expect(check.errors).toEqual([{ check: 'practice', quote: 'Her shoes were part of that.', why: 'the story does not mention shoes' }])
    expect(notPassedReason(check)).toBe("did not pass the check after 2 versions: [practice] 'Her shoes were part of that.': the story does not mention shoes")
  })

  it('does not rewrite for an error the checker cannot point at', async () => {
    jsonPrompt.mockResolvedValue(answer([{ check: 'number', quote: 'ten pounds per inch', why: 'not in the research' }]))
    const write = vi.fn(async () => piece('<p>Clean.</p>'))
    const { check } = await writeChecked(write, sources, usage)
    expect(write).toHaveBeenCalledTimes(1)
    expect(check.passed).toBe(true)
  })

  it('never passes a piece whose check could not be run', async () => {
    jsonPrompt.mockRejectedValue(new Error('credit balance is too low'))
    const write = vi.fn(async () => piece('<p>Clean.</p>'))
    const { check } = await writeChecked(write, sources, usage)
    expect(write).toHaveBeenCalledTimes(1)
    expect(jsonPrompt).toHaveBeenCalledTimes(2)
    expect(check.passed).toBe(false)
    expect(check.problem).toBe('the check could not be run: credit balance is too low')
    expect(notPassedReason(check)).toBe('did not pass the check after 1 version: the check could not be run: credit balance is too low')
  })

  it('writes again for a price even when the checker is silent', async () => {
    jsonPrompt.mockResolvedValue(answer([]))
    const write = vi.fn(async (notes: string) => piece(notes ? '<p>No price.</p>' : '<p>A first visit is $95.</p>'))
    const { check, piece: out } = await writeChecked(write, sources, usage)
    expect(write).toHaveBeenCalledTimes(2)
    expect(write.mock.calls[1][0]).toContain('no price is ever printed')
    expect(out.body).toBe('<p>No price.</p>')
    expect(check.passed).toBe(true)
  })
})

describe('telling the writer and the Errors page', () => {
  it('is empty when there is nothing to tell', () => {
    expect(checkNotes([])).toBe('')
    expect(errorsInWords([])).toBe('')
  })
})

// Veit, 2026-12-21, on a second article flagged for "a brisk walk ... costs you nothing but the time": the rule
// against prices is about the practice and about products ("yes, narrow it to the practice and products").
describe('what counts as a price', () => {
  it('is a price or cost of the practice, of a service or of a product, not a remark that a habit costs nothing', () => {
    expect(CHECK_SYSTEM_PROMPT).toContain('A price or a cost of the practice, of one of its services or of a product is always an error, and so is calling any of them free.')
    expect(CHECK_SYSTEM_PROMPT).toContain("A remark that an everyday habit costs nothing or little ('a walk costs you nothing but the time') is no error.")
    expect(CHECK_SYSTEM_PROMPT).not.toContain('A price or a cost is always an error.')
  })
  it('still finds a money amount in code, wherever it stands', () => {
    expect(priceErrors({ title: 't', teaser: '', body: '<p>A foam roller for $25 does the same.</p>' })).toHaveLength(1)
    expect(priceErrors({ title: 't', teaser: '', body: '<p>A brisk walk costs you nothing but the time.</p>' })).toHaveLength(0)
  })
})

// The second proof of the issue plan: a planned comparison ("a calm flight ritual as an anchor holding a boat
// steady") was flagged as a boat that appears from nowhere.
describe('a comparison is no loose thread', () => {
  it('tells the check that an image brought in as a comparison is there on purpose', () => {
    expect(CHECK_SYSTEM_PROMPT).toContain('A comparison is not this error')
    expect(CHECK_SYSTEM_PROMPT).toContain('only when the image is spoken of as if it were really there and nothing marked it as a comparison')
  })
})

