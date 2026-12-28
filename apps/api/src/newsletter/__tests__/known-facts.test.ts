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
import { FACTS_WANTED, KNOWN_FACTS_SYSTEM_PROMPT, KNOWN_FACTS_USER_PROMPT, MAX_TOP_UPS, OFF_TOPIC, ON_TOPIC, TASK_BOTH, TASK_TRIVIA_AGAIN, countFacts, fillFacts, generateKnownFacts, pooledFacts, researchInParts, sameFact, topUpTask, withoutObjected } from '../known-facts'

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
    // The facts are on the newsletter's topic (Veit, 2026-12-17); the second article's are a reserve.
    expect(KNOWN_FACTS_SYSTEM_PROMPT).toContain("Build the items and the trivia on the facts ON THIS WEEK'S TOPIC. Take a fact from the second part only when the first part has no usable fact left.")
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

  it("put the facts on the newsletter's topic first and the second article's, without repeats, under their own heading", () => {
    expect(researchInParts('- Fact a.\n- Fact b.', '- Fact b.\n- Fact x.')).toBe(`${ON_TOPIC}\n- Fact a.\n- Fact b.\n\n${OFF_TOPIC}\n- Fact x.`)
    // One kind only: a plain list.
    expect(researchInParts('- Fact a.', '')).toBe('- Fact a.')
    expect(researchInParts('- Fact a.', '- Fact a.')).toBe('- Fact a.')
    expect(researchInParts('', '- Fact x.')).toBe('- Fact x.')
    expect(researchInParts('', undefined)).toBe('')
    // The headings are not counted as facts.
    expect(countFacts(researchInParts('- Fact a.\n- Fact b.', '- Fact x.'))).toBe(3)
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
      .mockResolvedValueOnce(wrote(['Fact x.'], '', ''))
    jsonPrompt
      .mockResolvedValueOnce(checked([]))
      .mockResolvedValueOnce(checked([objects('Bad one.')]))
      .mockResolvedValueOnce(checked([]))
    const out = await generateKnownFacts(input({ moreResearch }), voice, usage)
    expect(out.facts).toEqual(['Fact a.', 'Fact b.', 'Fact c.', 'Fact x.'])
    expect(moreResearch).toHaveBeenCalledTimes(1)
    expect(vars(1).research).toBe(SIX)
    expect(vars(2).research).toContain('- Fact x.')
  })

  it("keeps the second article's facts as a reserve under their own heading, and needs no second search when the two together are enough", async () => {
    const moreResearch = vi.fn(async () => '- Fact z.')
    writer.mockResolvedValue(wrote(['Fact a.', 'Fact b.', 'Fact c.', 'Fact x.']))
    jsonPrompt.mockResolvedValue(checked([]))
    const out = await generateKnownFacts(input({ research: '- Fact a.\n- Fact b.\n- Fact c.', fallbackResearch: '- Fact x.\n- Fact y.', moreResearch }), voice, usage)
    expect(out.facts).toHaveLength(4)
    // No second search: it costs money, and five facts were at hand.
    expect(moreResearch).not.toHaveBeenCalled()
    expect(vars(0).research).toBe(`${ON_TOPIC}\n- Fact a.\n- Fact b.\n- Fact c.\n\n${OFF_TOPIC}\n- Fact x.\n- Fact y.`)
    expect((jsonPrompt.mock.calls[0][1] as Record<string, string>).research).toContain('- Fact y.')
  })

  it('shows the facts that passed and says why there are fewer than four, when two rounds of replacements bring none', async () => {
    writer.mockResolvedValueOnce(wrote(['Fact a.', 'Fact b.'])).mockResolvedValue(wrote(['Bad one.'], '', ''))
    jsonPrompt.mockResolvedValueOnce(checked([])).mockResolvedValue(checked([objects('Bad one.')]))
    const out = await generateKnownFacts(input(), voice, usage)
    expect(out.facts).toEqual(['Fact a.', 'Fact b.'])
    expect(out.short).toContain('2 of 4 facts passed the check after 2 rounds of replacements')
    expect(out.short).toContain("'Bad one.': This promises a health result.")
    // The first version and two replacement rounds, and not one more: the cost of a section has a ceiling.
    expect(MAX_TOP_UPS).toBe(2)
    expect(writer).toHaveBeenCalledTimes(3)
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

// Nothing in an issue gives the trivia away (Veit, 2026-12-28). From the second test issue of that day.
describe('the trivia is not given away', () => {
  const KIDNEYS = 'Healthy kidneys filter about half a cup of blood every minute to remove wastes and extra water.'
  const RESEARCH = [`- ${KIDNEYS}`, '- Drinking lots of liquids helps to prevent or relieve kidney infections.', '- Mindful eating encourages you to pay attention to your food moment by moment.', '- Gentle stretching after a long sit eases stiffness in the lower back.', '- A short walk after a meal helps the body settle its blood sugar.', '- Adults need seven to nine hours of sleep a night to recover well.'].join('\n')
  const Q = 'About how much blood do healthy kidneys filter every minute?'
  const A = `Half a cup. ${KIDNEYS} A good reason to keep water handy.`
  const spoiler = `${KIDNEYS} They work quietly all day.`

  it('takes out a fact that states what the trivia asks for, and fills its place from the other facts', async () => {
    writer
      .mockResolvedValueOnce(wrote([spoiler, 'Drinking lots of liquids helps to prevent kidney infections.', 'Mindful eating means paying attention to your food.', 'Gentle stretching after a long sit eases stiffness.'], Q, A))
      .mockResolvedValueOnce(wrote(['A short walk after a meal helps the body settle its blood sugar.'], '', ''))
    jsonPrompt.mockResolvedValue(checked([]))
    const out = await generateKnownFacts(input({ topic: 'Boxing Day recovery', research: RESEARCH }), voice, usage)
    expect(out.triviaQuestion).toBe(Q)
    expect(out.facts).toHaveLength(4)
    expect(out.facts.some((f) => f.includes('half a cup'))).toBe(false)
    expect(out.facts[3]).toContain('short walk')
    // The replacement was written from research that no longer held the trivia's fact.
    expect(vars(1).research).not.toContain('half a cup')
    expect(vars(1).task).toBe(topUpTask(1))
  })

  it('writes a new trivia when the letter already states its fact, from facts nobody states', async () => {
    const letter = `<p>Here is one for the table: ${KIDNEYS.toLowerCase()}</p>`
    writer
      .mockResolvedValueOnce(wrote(['Drinking lots of liquids helps to prevent kidney infections.', 'Mindful eating means paying attention to your food.', 'Gentle stretching after a long sit eases stiffness.', 'A short walk after a meal helps the body settle its blood sugar.'], Q, A))
      .mockResolvedValueOnce(wrote([], 'How many hours of sleep does an adult need a night?', 'Seven to nine. Adults need seven to nine hours of sleep a night to recover well. Worth guarding.'))
    jsonPrompt.mockResolvedValue(checked([]))
    const out = await generateKnownFacts(input({ topic: 'Boxing Day recovery', research: RESEARCH, alreadySaid: [letter] }), voice, usage)
    expect(out.triviaQuestion).toBe('How many hours of sleep does an adult need a night?')
    expect(vars(1).task).toBe(TASK_TRIVIA_AGAIN)
    // What the second trivia could be built on: no fact the letter states, none an item already uses.
    expect(vars(1).research).toBe('- Adults need seven to nine hours of sleep a night to recover well.')
    expect(out.facts).toHaveLength(4)
  })

  it('leaves the trivia out when the second one is given away as well, and counts texts that stay', async () => {
    const tip = 'Remember: healthy kidneys filter about half a cup of blood every minute to remove wastes and extra water.'
    writer
      .mockResolvedValueOnce(wrote(['Drinking lots of liquids helps to prevent kidney infections.', 'Mindful eating means paying attention to your food.', 'Gentle stretching after a long sit eases stiffness.', 'A short walk after a meal helps the body settle its blood sugar.'], Q, A))
      .mockResolvedValueOnce(wrote([], Q, A))
    jsonPrompt.mockResolvedValue(checked([]))
    const out = await generateKnownFacts(input({ topic: 'Boxing Day recovery', research: RESEARCH, mustNotTell: [tip] }), voice, usage)
    expect(out.triviaQuestion).toBeNull()
    expect(out.triviaAnswer).toBeNull()
    expect(out.facts).toHaveLength(4)
  })
})
