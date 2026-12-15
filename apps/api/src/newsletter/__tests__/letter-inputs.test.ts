import { describe, expect, it, vi } from 'vitest'

vi.mock('@omniply/shared', () => ({ prisma: {} }))
vi.mock('../../lib/prompt-resolver', () => ({ resolvePromptByKey: vi.fn() }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { buildLetterInputs, buildVoiceCard, excerpt, fitScore, pickInTurn, pickMaterial, rotate, spellingFor, splitWritingStyle, withoutPrices, type LetterSource } from '../letter-inputs'
import { LETTER_SYSTEM_PROMPT, LETTER_USER_PROMPT, letterVars } from '../letter'
import { fillPrompt } from '../llm'

// The two style notes as they stand on production (2026-12-15), shortened where the text does not matter here.
const CHIRO_STYLE = `Adopt the persona of an honest, plain-spoken expert who prioritizes transparency over medical jargon. Your tone should be warm, authoritative, and fiercely anti-gatekeeping, explicitly rejecting "scare tactics" or "subscription-style" treatment plans in favor of clear end dates and patient education. Use relatable, grounded metaphors—like "spines keeping receipts" or "body sending invoices"—to describe physical health, and speak directly to the lifestyle of busy, active professionals. The goal is to sound like a trusted advisor who values the patient's time and intelligence.

Structurally, organize content with clear, punchy headers and use numbered or bulleted lists to provide immediate, actionable value. End with a direct call to action that emphasizes a thorough, narrated examination and a transparent timeline for recovery.`

const WHEALTH_STYLE = `VOICE: Dasha Maximov, founder of Whealth Recovery Center in Cabarete. She writes the way she explains things to a member across the table: plain, direct, unhurried.

RHYTHM: Medium sentences that state one thing each. Light hedges where memory or evidence is uncertain ("I believe it was", "within a matter of a couple of months"); no hedging on what she actually does.

NEVER: influencer scolding, "radical responsibility" sermons, telling a reader to leave, promised outcomes, "biohacking" as a brand word, invented clients or scenes, prescription-drug or peptide claims, supplements as treatment.

DOSAGE (hard rules, these outrank everything above): no "invitation" or "permission slip" by name, ever. Her own recovery is mentioned at most once per article, in one sentence.`

const POOLS = {
  proof: ['The mistake: in my first year I let the schedule get overbooked because saying no felt like failing.'],
  opinion: ['The lifetime care plan racket. Somebody comes in with simple low back pain and walks out with a 60-visit plan.'],
  framework: ['First visit, about 45 minutes. We start by just talking.'],
  leadership: ['I want them to say she actually listened to me, and she told me the truth.', 'A second answer about what I stand for.'],
  belief_shift: ['Once you go to a chiropractor you have to go forever.', 'Cracking your own neck is the same thing.'],
}
const chiro: LetterSource = { profile: null, writingStyle: CHIRO_STYLE, pools: POOLS, storyBeats: null, stories: [], brand: { organizationName: 'The Chiropractic Clinic', defaultAuthorName: 'Dr. Elena Vargas', businessDescription: 'A family chiropractic clinic in Miami.', organizationCountryCode: 'US' } }

describe('the style note', () => {
  it('gives up its catchphrase examples and keeps what it says about manner', () => {
    const { manner, signatures } = splitWritingStyle(CHIRO_STYLE)
    expect(signatures).toEqual(['spines keeping receipts', 'body sending invoices'])
    expect(manner).not.toMatch(/receipts|invoices/)
    expect(manner).toContain('Use relatable, grounded metaphors to describe physical health, and speak directly to the lifestyle of busy, active professionals.')
    expect(manner).toContain('honest, plain-spoken expert')
  })

  it('never takes a phrase the owner rejects for one of their lines', () => {
    const { manner, signatures } = splitWritingStyle(CHIRO_STYLE)
    expect(signatures).not.toContain('scare tactics')
    expect(manner).toContain('rejecting "scare tactics"')
  })

  it('leaves a note without catchphrases as it is and returns the owner\'s own NEVER rules', () => {
    const { manner, signatures, never } = splitWritingStyle(WHEALTH_STYLE)
    expect(signatures).toEqual([])
    expect(manner).toBe(WHEALTH_STYLE)
    expect(never).toMatch(/^influencer scolding, "radical responsibility" sermons/)
    expect(never).toMatch(/supplements as treatment\.$/)
  })

  it('copes with no note at all', () => {
    expect(splitWritingStyle(null)).toEqual({ manner: '', signatures: [], never: '' })
  })
})

describe('what the letter gets per issue', () => {
  const issues = (n: number, topic = 'tech neck') => Array.from({ length: n }, () => topic)

  it('gives every story and opinion its turn before any returns', () => {
    // One story and five views: six issues, six different items; the seventh starts again.
    const seen = [1, 2, 3, 4, 5, 6, 7].map((n) => pickMaterial(chiro, issues(n)))
    expect(new Set(seen.slice(0, 6).map((m) => m.text)).size).toBe(6)
    expect(seen.slice(0, 6).map((m) => m.kind)).toEqual(['story', 'opinion', 'myth', 'myth', 'opinion', 'opinion'])
    expect(seen[0].text).toContain('overbooked')
    expect(seen[1].text).toContain('lifetime care plan racket')
    expect(seen[6].text).toBe(seen[0].text)
  })

  it('prefers what fits the topic, from the story bank before anything else, and still does not repeat it next week', () => {
    const src: LetterSource = { ...chiro, pools: null, stories: [{ text: 'A runner with a knee.', topics: ['running'] }, { text: 'A member and the chamber.', topics: ['hyperbaric', 'sleep'] }, { text: 'A third.', topics: [] }] }
    expect(pickMaterial(src, ['A quiet hyperbaric hour'])).toEqual({ kind: 'story', text: 'A member and the chamber.' })
    const second = pickMaterial(src, ['A quiet hyperbaric hour', 'Another hyperbaric hour'])
    expect(second.text).not.toBe('A member and the chamber.')
    expect(pickInTurn(src.stories, ['x', 'y', 'hyperbaric again'])?.text).toBe('A third.')
  })

  it('fits by the item\'s own words where it has no tags, and lets a tag count double', () => {
    const topic = 'your first quiet hour: what a hyperbaric session is like'
    expect(fitScore({ text: 'She told me the hyperbaric chamber was the first quiet hour she had had in years.', topics: [] }, topic)).toBe(2)
    expect(fitScore({ text: 'Her results showed a high metals level.', topics: [] }, topic)).toBe(0)
    expect(fitScore({ text: 'A story.', topics: ['hyperbaric'] }, topic)).toBe(2)
    const src: LetterSource = { ...chiro, pools: null, stories: [{ text: 'Her results showed a high metals level.', topics: ['heavy metals'] }, { text: 'After the hyperbaric chamber she slept.', topics: [] }] }
    expect(pickMaterial(src, [topic]).text).toBe('After the hyperbaric chamber she slept.')
  })

  it('uses whatever an account has, and none when it has nothing', () => {
    expect(pickMaterial({ ...chiro, pools: { proof: ['A true story.'] } }, issues(3)).kind).toBe('story')
    expect(pickMaterial({ ...chiro, pools: null }, issues(1))).toEqual({ kind: 'none', text: '' })
  })

  it('hands over one line of the owner\'s per issue, a different one each time', () => {
    expect([1, 2, 3].map((n) => buildLetterInputs(chiro, issues(n)).signatureLine)).toEqual(['spines keeping receipts', 'body sending invoices', 'spines keeping receipts'])
    expect(buildLetterInputs({ ...chiro, writingStyle: WHEALTH_STYLE }, issues(1)).signatureLine).toBe('')
  })

  it('gives the other sections the style note without the catchphrases', () => {
    const inputs = buildLetterInputs(chiro, issues(1))
    expect(inputs.styleForOtherSections).not.toMatch(/receipts|invoices/)
    expect(inputs.author).toBe('Dr. Elena Vargas')
    expect(inputs.practice).toBe('The Chiropractic Clinic')
    expect(inputs.spelling).toBe('American')
  })

  it('builds the voice from the spoken-word profile where there is one', () => {
    const profile = {
      author: { name: 'Dasha Maximov', practice: 'Whealth Recovery Center', industry: 'Wellness', location: 'Cabarete' },
      identity: { role: 'the sherpa, the guide', stated: 'I do the wellness consultations myself. A session costs $200.', does: [], teamDoes: [] },
      beliefs: [{ kind: 'fights', statement: 'Influencers who have no clue.', topics: ['influencers'] }, { kind: 'myth', statement: 'That I do the healing for them.', topics: ['healing'] }],
      stories: [{ kind: 'client', text: 'One client came back with a very high HbA1c.', topics: ['diabetes'] }],
      manner: { habits: [{ habit: 'Names the situation first', example: 'So here is what happened.', where: 'opening', seen: 3 }], phrases: ['out-supplement a trauma', 'the big levers'], opening: null, closing: null, reader: 'Directly addresses the audience.', measured: { answers: null, sample: null }, ownWords: [{ source: 'spoken', text: 'You cannot out-supplement a trauma. I tried.' }, { source: 'q_enemy', text: 'It drives me crazy.' }] },
    } as never
    const src: LetterSource = { ...chiro, profile, writingStyle: WHEALTH_STYLE }
    const inputs = buildLetterInputs(src, ['an earlier issue', 'healing takes work'])
    expect(inputs.author).toBe('Dasha Maximov')
    expect(inputs.voiceCard).toContain('the sherpa, the guide')
    expect(inputs.voiceCard).toContain("Names the situation first (for example: 'So here is what happened.')")
    expect(inputs.voiceCard).not.toContain('VOICE: Dasha')
    expect(inputs.signatureLine).toBe('the big levers')
    expect(inputs.material).toEqual({ kind: 'myth', text: 'That I do the healing for them.' })
    expect(inputs.ownRules).toContain('promised outcomes')
    expect(inputs.practiceFacts).toContain('I do the wellness consultations myself.')
    expect(inputs.practiceFacts).not.toContain('$200')
  })

  it('without a profile, the voice comes from the cleaned style note and what the owner said at onboarding', () => {
    const card = buildVoiceCard(chiro, 'Dr. Elena Vargas', 0)
    expect(card).toContain('Ignore anything in it about structure, headings, lists, length or how to end')
    expect(card).toContain("'I want them to say she actually listened to me, and she told me the truth.'")
    expect(card).not.toMatch(/receipts|invoices/)
  })
})

describe('small helpers', () => {
  it('rotate, excerpt, prices, spelling', () => {
    expect(rotate(['a', 'b'], 3)).toBe('b')
    expect(rotate([], 3)).toBeNull()
    expect(excerpt('One. Two is longer. Three.', 12)).toBe('One.')
    expect(withoutPrices('It helps. A session is $70. Members pay 50 dollars. Come by.')).toBe('It helps. Come by.')
    expect(spellingFor('AU')).toBe('British')
    expect(spellingFor('DO')).toBe('American')
    expect(spellingFor(null)).toBe('American')
  })
})

describe('the letter prompts', () => {
  it('leave no placeholder unfilled and carry the brief Veit agreed', () => {
    const inputs = buildLetterInputs(chiro, ['an earlier issue', 'tech neck'])
    const vars = letterVars('Fall reading without tech neck', ['a', 'b', 'c'], { writingStyle: '', targetAudience: 'Miami professionals', industry: 'Chiropractor', specialization: 'Family care' }, inputs, 'FACT ONE')
    const sys = fillPrompt(LETTER_SYSTEM_PROMPT, vars)
    const usr = fillPrompt(LETTER_USER_PROMPT, vars)
    expect(sys + usr).not.toMatch(/\{\{/)
    expect(sys).toContain('500 to 650 words')
    expect(sys).toContain('letter from Dr. Elena Vargas of The Chiropractic Clinic')
    expect(sys).toContain('American English spelling')
    expect(usr).toContain('something they hold and have said; argue it')
    expect(usr).toContain('A LINE OF THEIR OWN (use once, or not at all): body sending invoices')
    expect(usr).toContain('FACT ONE')
    expect(LETTER_SYSTEM_PROMPT + LETTER_USER_PROMPT).not.toMatch(/[–—]/)
  })
})
