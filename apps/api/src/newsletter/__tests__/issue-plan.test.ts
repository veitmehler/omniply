import { beforeEach, describe, expect, it, vi } from 'vitest'

// Veit, 2026-12-21, on an issue about a cold neck in which the letter had a "rusty gate hinge", the teasers a
// "tight rope" and a "drawbridge with its chains pulled tight", the joke "a door in a haunted house", and four
// sections opened on a cold morning by the car: "we are carrying the same type of metaphor from beginning to end".
// His rulings: plan each section's moment and comparison before anything is written, a cap of four comparisons,
// fed the previous editions; a letter is built around the owner's material only where it belongs to the topic;
// a view about the trade "once a month is okay"; the stored example metaphors: "drop them now".
const jsonPrompt = vi.fn()
const resolve = vi.fn()
const findMany = vi.fn()
vi.mock('@omniply/shared', () => ({ prisma: { newsletter: { findMany: (...a: unknown[]) => findMany(...a) } } }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../lib/prompt-resolver', () => ({ resolvePromptByKey: (...a: unknown[]) => resolve(...a) }))
vi.mock('../llm', () => ({ runNewsletterJsonPrompt: (...a: unknown[]) => jsonPrompt(...a) }))

import { ISSUE_PLAN_KEY, ISSUE_PLAN_PROMPT, MAX_COMPARISONS, MAX_SCENES, PLAN_MEMORY, alreadyUsedText, hookFor, issuePlanOn, makeIssuePlan, planFor, readPlan, recentPlans, storedPlan, withoutTimestamp, type IssuePlan } from '../issue-plan'
import { MATERIAL_PICK_KEY, MATERIAL_PICK_PROMPT, MATERIAL_REST, TRADE_DAYS, chooseAmong, materialPickOn, pickFittingMaterial, readJudgements } from '../letter-material'
import { TEASER_SYSTEM_PROMPT, TEASER_USER_PROMPT } from '../teaser-prompts'
import { LETTER_SYSTEM_PROMPT, LETTER_USER_PROMPT } from '../letter'
import { SHORT_SYSTEM_PROMPT, SHORT_USER_PROMPT } from '../short-piece'
import { JOKE_USER_PROMPT } from '../joke'
import type { MaterialCandidate } from '../letter-inputs'

const PLAN: IssuePlan = {
  sections: {
    letter: { scene: 'stepping out of the front door at seven', comparison: 'the neck as a coat collar that is too thin (clothing)' },
    second: { scene: 'adjusting the driver seat in the driveway', comparison: '' },
    teaser1: { scene: '', comparison: 'muscle tension as a kettle left on low heat (the kitchen)' },
    teaser2: { scene: 'waiting at the school gate', comparison: '' },
    teaser3: { scene: '', comparison: '' },
    joke: { scene: 'the office car park at lunch', comparison: '' },
  },
}

beforeEach(() => {
  for (const f of [jsonPrompt, resolve, findMany]) f.mockReset()
  resolve.mockResolvedValue({ isActive: true })
  findMany.mockResolvedValue([])
  delete process.env.NEWSLETTER_ISSUE_PLAN
  delete process.env.NEWSLETTER_MATERIAL_PICK
})

describe('the plan of an issue', () => {
  it('asks for a moment and a comparison of its own for every section, at most four comparisons, away from the recent issues', () => {
    for (const v of ['{{industry}}', '{{who}}', '{{topic}}', '{{sections}}', '{{maxComparisons}}', '{{maxScenes}}', '{{alreadyUsed}}']) expect(ISSUE_PLAN_PROMPT).toContain(v)
    expect(ISSUE_PLAN_PROMPT).toContain('no two share a place or an activity')
    expect(ISSUE_PLAN_PROMPT).toContain('Name no day of the week, no clock time, and no town, district, street or venue.')
    expect(ISSUE_PLAN_PROMPT).toContain('away from the business itself')
    expect(MAX_SCENES).toBe(3)
    expect(ISSUE_PLAN_PROMPT).toContain('Every comparison comes from a different area of life')
    expect(ISSUE_PLAN_PROMPT).toContain('A plain section is a good section.')
    expect(ISSUE_PLAN_PROMPT).toContain('Stay away from everything under ALREADY USED')
    expect(MAX_COMPARISONS).toBe(4)
    expect(PLAN_MEMORY).toBe(5)
  })
  it('reads the answer for the sections that were asked for, with "none" as nothing', () => {
    const got = readPlan({ sections: { letter: { scene: ' Stepping out at seven ', comparison: 'None' }, second: { scene: 'none.', comparison: 'a kettle (the kitchen)' }, extra: { scene: 'x', comparison: 'y' } } }, ['letter', 'second', 'teaser1'])
    expect(got).toEqual({ letter: { scene: 'Stepping out at seven', comparison: '' }, second: { scene: '', comparison: 'a kettle (the kitchen)' } })
    expect(readPlan(null, ['letter'])).toEqual({})
    expect(readPlan({ sections: 'x' }, ['letter'])).toEqual({})
  })
  it('lets at most four sections keep a comparison, never the joke, and drops a moment or comparison given twice', () => {
    const all = Object.fromEntries(['letter', 'second', 'teaser1', 'teaser2', 'teaser3', 'joke'].map((n, i) => [n, { scene: i === 1 ? 'in the car' : i === 2 ? 'In the car.' : `the moment number ${i}`, comparison: `image ${i}` }]))
    const got = readPlan({ sections: all }, ['letter', 'second', 'teaser1', 'teaser2', 'teaser3', 'joke'])
    expect(Object.values(got).filter((s) => s!.comparison)).toHaveLength(4)
    expect(got.teaser3!.comparison).toBe('')
    expect(got.joke!.comparison).toBe('')
    expect(got.second!.scene).toBe('in the car')
    expect(got.teaser1!.scene).toBe('')
  })
  // The first proof on staging: every section got a scene written as "Friday 8:00 PM outside a Wynwood haunted
  // house", and every section then opened with a day, a clock time and a district.
  it('lets at most three sections besides the joke open on a scene, and takes the day and the clock time off a scene', () => {
    const all = Object.fromEntries(['letter', 'second', 'teaser1', 'teaser2', 'teaser3', 'joke'].map((n, i) => [n, { scene: `Friday 8:00 PM at the place number ${i}`, comparison: 'none' }]))
    const got = readPlan({ sections: all }, ['letter', 'second', 'teaser1', 'teaser2', 'teaser3', 'joke'])
    expect(['letter', 'second', 'teaser1', 'teaser2', 'teaser3'].filter((n) => got[n as 'letter']!.scene)).toEqual(['letter', 'second', 'teaser1'])
    expect(got.joke!.scene).toBe('at the place number 5')
    expect(withoutTimestamp('Friday 8:00 PM outside a haunted house, standing in line with friends.')).toBe('outside a haunted house, standing in line with friends.')
    expect(withoutTimestamp('Every Monday at 8:00 AM in the kitchen when the toaster pops')).toBe('in the kitchen when the toaster pops')
    expect(withoutTimestamp('waiting at the school gate on a Thursday at 3 PM')).toBe('waiting at the school gate')
    expect(withoutTimestamp('Sitting in a noisy airport lounge before a ten-hour flight.')).toBe('Sitting in a noisy airport lounge before a ten-hour flight.')
  })
  it('tells each writer its own moment and comparison and what the other sections have', () => {
    const letter = planFor('letter', PLAN)
    expect(letter).toContain('If you open on an everyday moment, it is this one: stepping out of the front door at seven. Tell it in your own words, and name no day of the week, no clock time and no town, district or street.')
    // In the second proof a writer told "without announcing it" wrote "the boat stays steady while the terminal
    // churns around you", and the check took the boat for something that appears from nowhere.
    expect(letter).toContain("The one comparison you may use: the neck as a coat collar that is too thin (clothing). Work it into a sentence of your own, once, in a way that shows plainly it is a comparison ('like', 'the way', 'as ... as')")
    expect(letter).toContain("Do not lead into it with 'Picture', 'Imagine' or 'Think of'. Use no other comparison, simile or metaphor.")
    expect(letter).toContain('· muscle tension as a kettle left on low heat (the kitchen)')
    expect(letter).toContain('· waiting at the school gate')
    expect(letter).not.toContain('· stepping out of the front door at seven')
    const plain = planFor('teaser3', PLAN)
    expect(plain).toContain('Open straight on the point or on a question, without an everyday scene.')
    expect(plain).toContain('Use no comparison, simile or metaphor in this section. Say it plainly.')
  })
  it('leaves the joke its own comic images: it gets its moment and what to stay away from', () => {
    const joke = planFor('joke', PLAN)
    expect(joke).toContain('it is this one: the office car park at lunch.')
    // A joke the plan gave no scene is not told to do without one.
    expect(planFor('joke', { sections: { ...PLAN.sections, joke: { scene: '', comparison: '' } } })).not.toContain('Open straight on the point')
    expect(joke).not.toContain('Use no comparison')
    expect(joke).toContain('· the neck as a coat collar that is too thin (clothing)')
  })
  it('says nothing to a writer where the issue has no plan or none for its section', () => {
    expect(planFor('letter', null)).toBe('')
    expect(planFor('second', { sections: { letter: PLAN.sections.letter } })).toBe('')
  })
  it('gives a teaser the hook its plan calls for, and the old rotation without a plan', () => {
    expect(hookFor('teaser1', PLAN, 'scene')).toBe('metaphor')
    expect(hookFor('teaser2', PLAN, 'metaphor')).toBe('scene')
    expect(hookFor('teaser3', PLAN, 'scene')).toBe('question')
    expect(hookFor('teaser2', null, 'metaphor')).toBe('metaphor')
  })
  it('lists what earlier issues used, each line once', () => {
    const text = alreadyUsedText([PLAN, PLAN])
    expect(text.split('\n')).toHaveLength(6)
    expect(text).toContain('- moment: waiting at the school gate')
    expect(text).toContain('- comparison: muscle tension as a kettle left on low heat (the kitchen)')
    expect(alreadyUsedText([])).toContain('nothing yet')
  })
  it('reads a stored plan back, and tells "no note of the material" from "none"', () => {
    expect(storedPlan(null)).toBeNull()
    expect(storedPlan({ nothing: 1 })).toBeNull()
    expect(storedPlan({ sections: { letter: { scene: 'a', comparison: 'none' } } })).toEqual({ sections: { letter: { scene: 'a', comparison: '' } } })
    expect(storedPlan({ sections: {}, material: null })).toEqual({ sections: {}, material: null })
    expect(storedPlan({ sections: {}, material: { key: 'k1', kind: 'story', trade: false } })!.material).toEqual({ key: 'k1', kind: 'story', trade: false })
  })
  it('plans the sections it is given, with the recent issues as what to stay away from', async () => {
    jsonPrompt.mockResolvedValue({ data: { sections: { letter: { scene: 'at the bus stop', comparison: 'none' }, joke: { scene: 'in the garage', comparison: 'a turtle' } } }, response: { cost: 0.001 } })
    const record = vi.fn(async () => {})
    const plan = await makeIssuePlan({ topic: 'Why your neck hurts more in cold weather', industry: 'Chiropractic', who: 'busy parents', sections: { letter: 'a personal letter', joke: 'a short joke' } }, [PLAN], record)
    expect(plan).toEqual({ sections: { letter: { scene: 'at the bus stop', comparison: '' }, joke: { scene: 'in the garage', comparison: '' } } })
    const [key, vars] = jsonPrompt.mock.calls[0] as [string, Record<string, string>]
    expect(key).toBe(ISSUE_PLAN_KEY)
    expect(vars.sections).toBe('- letter: a personal letter\n- joke: a short joke')
    expect(vars.maxComparisons).toBe('4')
    expect(vars.maxScenes).toBe('3')
    expect(vars.alreadyUsed).toContain('waiting at the school gate')
    expect(record).toHaveBeenCalledTimes(1)
  })
  it('gives no plan where it is off, where the planner fails or where it answers nothing: the issue is written as before', async () => {
    resolve.mockResolvedValue(null)
    expect(await issuePlanOn()).toBe(false)
    expect(await makeIssuePlan({ topic: 't', industry: 'i', who: 'w', sections: { letter: 'x' } }, [])).toBeNull()
    expect(jsonPrompt).not.toHaveBeenCalled()
    resolve.mockResolvedValue({ isActive: true })
    jsonPrompt.mockRejectedValue(new Error('model away'))
    expect(await makeIssuePlan({ topic: 't', industry: 'i', who: 'w', sections: { letter: 'x' } }, [])).toBeNull()
    jsonPrompt.mockResolvedValue({ data: {}, response: {} })
    expect(await makeIssuePlan({ topic: 't', industry: 'i', who: 'w', sections: { letter: 'x' } }, [])).toBeNull()
    process.env.NEWSLETTER_ISSUE_PLAN = 'off'
    expect(await issuePlanOn()).toBe(false)
  })
  it('reads the plans of the five most recent issues that have one', async () => {
    findMany.mockResolvedValue([...Array.from({ length: 7 }, () => ({ plan: PLAN })), { plan: { broken: true } }])
    expect(await recentPlans('u1', 'n1')).toHaveLength(5)
    expect(findMany.mock.calls[0][0]).toMatchObject({ orderBy: { createdAt: 'desc' } })
    findMany.mockRejectedValue(new Error('database away'))
    expect(await recentPlans('u1', 'n1')).toEqual([])
  })
})

describe('what the writers are told', () => {
  it('hands every writer its line of the plan', () => {
    for (const p of [LETTER_USER_PROMPT, SHORT_USER_PROMPT, TEASER_USER_PROMPT, JOKE_USER_PROMPT]) expect(p).toContain('{{imagePlan}}')
    expect(LETTER_SYSTEM_PROMPT).toContain('follow SCENE AND COMPARISON in the brief where it is given')
    expect(SHORT_SYSTEM_PROMPT).toContain('Where the brief gives SCENE AND COMPARISON, the moment and any comparison follow it.')
  })
  it('no longer shows the teaser writer the stored example metaphors', () => {
    expect(TEASER_SYSTEM_PROMPT).not.toContain('exemplars')
    expect(TEASER_SYSTEM_PROMPT).not.toContain('Metaphor')
    expect(TEASER_SYSTEM_PROMPT).toContain('{{restrictions}}')
    expect(TEASER_USER_PROMPT).toContain('HOOK TYPE for this teaser: {{hookType}}')
  })
})

describe("the letter's material", () => {
  const c = (key: string, kind: MaterialCandidate['kind'] = 'story'): MaterialCandidate => ({ key, kind, text: `text of ${key}` })
  const yes = { fits: true, trade: false }
  const no = { fits: false, trade: false }
  const trade = { fits: true, trade: true }

  it('asks whether a piece belongs to the topic and whether it is about the trade', () => {
    for (const v of ['{{industry}}', '{{topic}}', '{{angles}}', '{{items}}']) expect(MATERIAL_PICK_PROMPT).toContain(v)
    expect(MATERIAL_PICK_PROMPT).toContain('When in doubt, it does not fit.')
    expect(MATERIAL_PICK_PROMPT).toContain('how other practitioners or businesses work, sell or bill')
    expect(MATERIAL_REST).toBe(8)
    expect(TRADE_DAYS).toBe(30)
  })
  it('reads the answer by item number; an item the model left out does not fit', () => {
    expect(readJudgements({ items: [{ n: 2, fits: true, trade: true }, { n: '1', fits: 'yes' }, { n: 9, fits: true }] }, 3)).toEqual([no, trade, no])
    expect(readJudgements(null, 2)).toEqual([no, no])
  })
  it('gives the letter nothing where nothing fits', () => {
    expect(chooseAmong([c('a'), c('b')], [no, no], [], true)).toBeNull()
  })
  it('takes a piece that fits, the one that has waited longest first', () => {
    expect(chooseAmong([c('a'), c('b'), c('d')], [yes, yes, yes], [], true)!.key).toBe('a')
    // 'a' was in the latest letter and rests; of the others, 'd' was never used.
    expect(chooseAmong([c('a'), c('b'), c('d')], [yes, yes, yes], ['a', 'x', 'b'], true)!.key).toBe('d')
    expect(chooseAmong([c('a'), c('b')], [yes, yes], ['a'], true)!.key).toBe('b')
    // An account with one piece of material does not get it in every letter that it fits: with nothing else to
    // take turns with, it is still free, because there is nothing to rest behind.
    expect(chooseAmong([c('a')], [yes], ['a'], true)!.key).toBe('a')
  })
  it('lets a piece about the trade in only where no issue within a month has one', () => {
    expect(chooseAmong([c('rant', 'opinion'), c('b')], [trade, no], [], true)).toMatchObject({ key: 'rant', trade: true })
    expect(chooseAmong([c('rant', 'opinion'), c('b')], [trade, no], [], false)).toBeNull()
    expect(chooseAmong([c('rant', 'opinion'), c('b')], [trade, yes], [], false)!.key).toBe('b')
  })

  const input = { userId: 'u1', newsletterId: 'n1', topicDate: new Date('2027-01-08T00:00:00Z'), topic: 'Why your neck hurts more in cold weather', angles: ['a scarf', ''], industry: 'Chiropractic', candidates: [c('rant', 'opinion'), c('scarf-story')] }

  it('chooses by fit and notes what it used for the plan', async () => {
    jsonPrompt.mockResolvedValue({ data: { items: [{ n: 1, fits: false, trade: true }, { n: 2, fits: true, trade: false }] }, response: {} })
    const pick = await pickFittingMaterial(input)
    expect(pick).toEqual({ material: { kind: 'story', text: 'text of scarf-story' }, used: { key: 'scarf-story', kind: 'story', trade: false } })
    const [key, vars] = jsonPrompt.mock.calls[0] as [string, Record<string, string>]
    expect(key).toBe(MATERIAL_PICK_KEY)
    expect(vars.items).toBe('1. (opinion) text of rant\n\n2. (story) text of scarf-story')
    expect(vars.angles).toBe('a scarf')
  })
  it('gives a letter about a cold neck no rant about what others sell', async () => {
    jsonPrompt.mockResolvedValue({ data: { items: [{ n: 1, fits: false, trade: true }, { n: 2, fits: false, trade: false }] }, response: {} })
    expect(await pickFittingMaterial(input)).toEqual({ material: { kind: 'none', text: '' }, used: null })
  })
  it('holds a fitting piece about the trade back while another issue within thirty days has one', async () => {
    jsonPrompt.mockResolvedValue({ data: { items: [{ n: 1, fits: true, trade: true }, { n: 2, fits: false, trade: false }] }, response: {} })
    findMany.mockImplementation(async (q: { where: { topic?: unknown } }) => (q.where.topic ? [{ plan: { sections: {}, material: { key: 'other', kind: 'opinion', trade: true } } }] : []))
    expect((await pickFittingMaterial(input))!.material.kind).toBe('none')
    const near = findMany.mock.calls.map((x) => x[0] as { where: { topic?: { date: { gte: Date; lte: Date } } } }).find((q) => q.where.topic)!
    expect(near.where.topic!.date.gte.toISOString().slice(0, 10)).toBe('2026-12-09')
    expect(near.where.topic!.date.lte.toISOString().slice(0, 10)).toBe('2027-02-07')
    findMany.mockResolvedValue([])
    expect((await pickFittingMaterial(input))!.used).toEqual({ key: 'rant', kind: 'opinion', trade: true })
  })
  it('is off without its prompt row (the material is then taken in turn as before), and gives none where the model fails', async () => {
    resolve.mockResolvedValue(null)
    expect(await materialPickOn()).toBe(false)
    expect(await pickFittingMaterial(input)).toBeNull()
    resolve.mockResolvedValue({ isActive: true })
    jsonPrompt.mockRejectedValue(new Error('model away'))
    expect(await pickFittingMaterial(input)).toEqual({ material: { kind: 'none', text: '' }, used: null })
    expect(await pickFittingMaterial({ ...input, candidates: [] })).toEqual({ material: { kind: 'none', text: '' }, used: null })
  })
})
