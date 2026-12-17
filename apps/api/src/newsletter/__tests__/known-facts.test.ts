import { beforeEach, describe, expect, it, vi } from 'vitest'

// The 'Did You Know?' section shows four facts (Veit, 2026-12-17: "we should always have 4 facts to show ...
// whatever that requires"). A fact the check takes out is replaced by another one that passes the check; where the
// research is too thin, the topic is searched once more. No fact is ever printed without the check.
const writer = vi.fn()
const jsonPrompt = vi.fn()
const resolve = vi.fn()
vi.mock('@omniply/shared', () => ({ prisma: {} }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../lib/prompt-resolver', () => ({ resolvePromptByKey: (...a: unknown[]) => resolve(...a) }))
vi.mock('../llm', () => ({ runNewsletterWriterJson: (...a: unknown[]) => writer(...a), runNewsletterJsonPrompt: (...a: unknown[]) => jsonPrompt(...a) }))
vi.mock('../../article-pipeline/enrichment/plain-language', () => ({ loadPlainLanguageConfig: vi.fn(async () => ({ restrictions: 'No promise of a cure.' })) }))
vi.mock('../../lib/text/dash-sanitizer', () => ({ sanitizeDashesText: vi.fn(async (t: string) => t) }))

import type { CheckError } from '../piece-check'
import { FACTS_WANTED, KNOWN_FACTS_SYSTEM_PROMPT, KNOWN_FACTS_USER_PROMPT, TASK_BOTH, countFacts, fillFacts, generateKnownFacts, pooledFacts, sameFact, topUpTask, withoutObjected } from '../known-facts'

const usage = { record: vi.fn(async () => {}) }
const voice = { writingStyle: '', targetAudience: 'desk workers', industry: 'Chiropractor', specialization: 'Family care' }
const SIX = ['- Fact a.', '- Fact b.', '- Fact c.', '- Fact d.', '- Fact e.', '- Fact f.'].join('\n')
const input = (over: Record<string, unknown> = {}) => ({ topic: 'Desk slouch', research: SIX, alreadySaid: ['<p>The letter.</p>'], practice: 'The Chiropractic Clinic', spelling: 'American', ...over })
const wrote = (facts: string[], q = 'Which muscle tires first?', a = 'The one between your shoulder blades.') => ({ data: { facts, trivia_question: q, trivia_answer: a }, response: { cost: 0.01 } })
const checked = (errors: unknown[]) => ({ data: { errors }, response: { cost: 0.01 } })
const objects = (quote: string): CheckError => ({ check: 'claim', quote, why: 'This promises a health result.' })
const vars = (call: number) => writer.mock.calls[call][2] as Record<string, string>

beforeEach(() => {
  writer.mockReset()
  jsonPrompt.mockReset()
  usage.record.mockClear()
  resolve.mockReset().mockResolvedValue({ isActive: true })
})

describe('the facts prompt', () => {
  it('asks for four facts and takes the task from the brief', () => {
    expect(FACTS_WANTED).toBe(4)
    expect(KNOWN_FACTS_SYSTEM_PROMPT).toContain('Four items, each built on one fact from RESEARCH')
    expect(KNOWN_FACTS_SYSTEM_PROMPT).toContain('Then write exactly what it asks for.')
    expect(KNOWN_FACTS_USER_PROMPT).toContain('{{task}} Output STRICT JSON only')
    expect(topUpTask(1)).toContain("Write 1 more 'Did You Know?' item and nothing else. It rests on a fact")
    expect(topUpTask(3)).toContain("Write 3 more 'Did You Know?' items and nothing else. Each rests on a fact")
  })
})

describe('small helpers', () => {
  it('count the facts of a research block and pool two blocks without repeats', () => {
    expect(countFacts(SIX)).toBe(6)
    expect(countFacts('')).toBe(0)
    expect(countFacts(pooledFacts('- Fact a.\n- Fact b.', '- fact A\n- Fact g.'))).toBe(3)
  })

  it('fill a section up to four: the new facts first, then the ones the client had, each once', () => {
    expect(fillFacts(['New one.'], ['Old one.', 'new one', 'Old two.', 'Old three.', 'Old four.'])).toEqual(['New one.', 'Old one.', 'Old two.', 'Old three.'])
    expect(fillFacts(['A.', 'B.', 'C.', 'D.', 'E.'], ['Old.'])).toEqual(['A.', 'B.', 'C.', 'D.'])
    expect(fillFacts([], [])).toEqual([])
  })

  it('see the same fact told twice, also with a sentence added or in slightly other words, and tell two facts apart', () => {
    // From the staging proof of 2026-12-17: the section showed this fact twice.
    const once = 'People who squeeze all their exercise into just 1 or 2 sessions a week are more likely to injure their shoulders and elbows because they lack proper conditioning.'
    expect(sameFact(once, `${once} Spreading your movement across more days of the week may be worth a look.`)).toBe(true)
    expect(sameFact(once, 'Squeezing all your exercise into 1 or 2 sessions a week makes shoulder and elbow injuries more likely, because proper conditioning is missing.')).toBe(true)
    expect(sameFact(once, 'Athletes who regularly get less than 8 hours of sleep a night are almost twice as likely to get injured.')).toBe(false)
    expect(sameFact('Fact a.', 'Fact b.')).toBe(false)
    expect(sameFact('', 'Fact b.')).toBe(false)
    expect(fillFacts([once, 'Sleep matters for recovery after hard training days.'], [`${once} More days is better.`, 'Walking breaks lower blood sugar after meals.'])).toEqual([once, 'Sleep matters for recovery after hard training days.', 'Walking breaks lower blood sugar after meals.'])
  })

  it('take out exactly the item the check quoted', () => {
    expect(withoutObjected(['Sitting still stiffens the neck.', 'A chair cures back pain.'], 'Which muscle tires first?', 'The one between your shoulder blades.', [objects('A chair cures back pain.')])).toEqual({ facts: ['Sitting still stiffens the neck.'], question: 'Which muscle tires first?', answer: 'The one between your shoulder blades.' })
  })
})

describe('writing the facts', () => {
  it('needs no replacement when four facts pass', async () => {
    writer.mockResolvedValue(wrote(['Fact a.', 'Fact b.', 'Fact c.', 'Fact d.']))
    jsonPrompt.mockResolvedValue(checked([]))
    const out = await generateKnownFacts(input(), voice, usage)
    expect(out.facts).toHaveLength(4)
    expect(out.triviaQuestion).toBe('Which muscle tires first?')
    expect(out.short).toBeUndefined()
    expect(writer).toHaveBeenCalledTimes(1)
    expect(vars(0).task).toBe(TASK_BOTH)
  })

  it('replaces the facts the check took out, and checks the replacements too', async () => {
    // Two versions, and in the second the check still objects to two of four facts.
    writer
      .mockResolvedValueOnce(wrote(['Fact a.', 'Bad one.', 'Fact c.', 'Bad two.']))
      .mockResolvedValueOnce(wrote(['Fact a.', 'Bad three.', 'Fact c.', 'Bad four.']))
      .mockResolvedValueOnce(wrote(['Fact e.', 'Fact f.'], '', ''))
    jsonPrompt
      .mockResolvedValueOnce(checked([objects('Bad one.'), objects('Bad two.')]))
      .mockResolvedValueOnce(checked([objects('Bad three.'), objects('Bad four.')]))
      .mockResolvedValueOnce(checked([]))
    const out = await generateKnownFacts(input(), voice, usage)
    expect(out.facts).toEqual(['Fact a.', 'Fact c.', 'Fact e.', 'Fact f.'])
    expect(out.triviaQuestion).toBe('Which muscle tires first?')
    expect(out.short).toBeUndefined()
    // The replacement brief: two more, no trivia, told what the issue already has and what was turned down.
    expect(vars(2).task).toBe(topUpTask(2))
    expect(vars(2).alreadySaid).toContain('Fact a.')
    expect(vars(2).alreadySaid).toContain('Which muscle tires first?')
    expect(vars(2).checkNotes).toContain('Bad three.')
    expect(vars(2).checkNotes).toContain('Bad one.')
    // The check read the two replacements on their own.
    expect((jsonPrompt.mock.calls[2][1] as Record<string, string>).body).toBe('Fact e.\nFact f.')
  })

  it('fills up when the writer gave fewer than four although the check passed', async () => {
    writer.mockResolvedValueOnce(wrote(['Fact a.', 'Fact b.'])).mockResolvedValueOnce(wrote(['Fact c.', 'Fact a.', 'Fact d.'], '', ''))
    jsonPrompt.mockResolvedValue(checked([]))
    const out = await generateKnownFacts(input(), voice, usage)
    // A replacement that repeats a fact the section has does not count.
    expect(out.facts).toEqual(['Fact a.', 'Fact b.', 'Fact c.', 'Fact d.'])
  })

  it('has the topic searched once more when the research is too thin for four facts and a trivia question', async () => {
    const moreResearch = vi.fn(async () => '- Fact x.\n- Fact y.\n- Fact z.')
    writer.mockResolvedValue(wrote(['Fact a.', 'Fact b.', 'Fact x.', 'Fact y.']))
    jsonPrompt.mockResolvedValue(checked([]))
    const out = await generateKnownFacts(input({ research: '- Fact a.\n- Fact b.', moreResearch }), voice, usage)
    expect(out.facts).toHaveLength(4)
    expect(moreResearch).toHaveBeenCalledTimes(1)
    expect(moreResearch).toHaveBeenCalledWith('- Fact a.\n- Fact b.')
    // The writer and the check both work from the larger research.
    expect(vars(0).research).toBe('- Fact a.\n- Fact b.\n- Fact x.\n- Fact y.\n- Fact z.')
    expect((jsonPrompt.mock.calls[0][1] as Record<string, string>).research).toContain('- Fact z.')
  })

  it('searches once more before the second round of replacements, and never more than once', async () => {
    const moreResearch = vi.fn(async () => '- Fact x.')
    writer
      .mockResolvedValueOnce(wrote(['Fact a.', 'Fact b.', 'Fact c.']))
      .mockResolvedValueOnce(wrote(['Bad one.'], '', ''))
      .mockResolvedValueOnce(wrote(['Bad two.'], '', ''))
      .mockResolvedValueOnce(wrote(['Fact x.'], '', ''))
    jsonPrompt
      .mockResolvedValueOnce(checked([]))
      .mockResolvedValueOnce(checked([objects('Bad one.')]))
      .mockResolvedValueOnce(checked([objects('Bad two.')]))
      .mockResolvedValueOnce(checked([]))
    const out = await generateKnownFacts(input({ moreResearch }), voice, usage)
    expect(out.facts).toEqual(['Fact a.', 'Fact b.', 'Fact c.', 'Fact x.'])
    expect(moreResearch).toHaveBeenCalledTimes(1)
    expect(vars(1).research).toBe(SIX)
    expect(vars(2).research).toContain('- Fact x.')
  })

  it('shows the facts that passed and says why there are fewer than four, when three rounds of replacements bring none', async () => {
    writer.mockResolvedValueOnce(wrote(['Fact a.', 'Fact b.'])).mockResolvedValue(wrote(['Bad one.'], '', ''))
    jsonPrompt.mockResolvedValueOnce(checked([])).mockResolvedValue(checked([objects('Bad one.')]))
    const out = await generateKnownFacts(input(), voice, usage)
    expect(out.facts).toEqual(['Fact a.', 'Fact b.'])
    expect(out.short).toContain('2 of 4 facts passed the check after 3 rounds of replacements')
    expect(out.short).toContain("'Bad one.': This promises a health result.")
    // The first version and three replacement rounds, and not one more.
    expect(writer).toHaveBeenCalledTimes(4)
  })

  it('prints no replacement the check could not read', async () => {
    writer.mockResolvedValueOnce(wrote(['Fact a.', 'Fact b.', 'Fact c.'])).mockResolvedValueOnce(wrote(['Fact d.'], '', ''))
    jsonPrompt.mockResolvedValueOnce(checked([])).mockRejectedValueOnce(new Error('timeout'))
    const out = await generateKnownFacts(input(), voice, usage)
    expect(out.facts).toEqual(['Fact a.', 'Fact b.', 'Fact c.'])
    expect(out.short).toContain('3 of 4 facts')
  })

  it('gives nothing when there is no research at all, even after the second search', async () => {
    await expect(generateKnownFacts(input({ research: '', moreResearch: async () => '' }), voice, usage)).rejects.toThrow('the research of this issue found no fact that holds, so none is printed')
    expect(writer).not.toHaveBeenCalled()
  })
})
