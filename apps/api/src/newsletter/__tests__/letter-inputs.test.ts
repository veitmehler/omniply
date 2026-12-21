import { describe, expect, it, vi } from 'vitest'

vi.mock('@omniply/shared', () => ({ prisma: {} }))
vi.mock('../../lib/prompt-resolver', () => ({ resolvePromptByKey: vi.fn() }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../article-pipeline/enrichment/plain-language', () => ({ loadPlainLanguageConfig: vi.fn(async () => null) }))

import { buildLetterInputs, buildVoiceCard, excerpt, fitScore, materialCandidates, materialKey, pickInTurn, pickMaterial, practiceNotes, rotate, saysHowAVisitGoes, spellingFor, splitStories, splitWritingStyle, talksAboutTheTrade, withoutPrices, withoutPricesOrFree, withoutVisitProcess, type LetterSource } from '../letter-inputs'
import { LETTER_SYSTEM_PROMPT, LETTER_USER_PROMPT, NO_RESEARCH, RESEARCH_SYSTEM_PROMPT, RESEARCH_USER_PROMPT, SUBJECT_SYSTEM_PROMPT, SUBJECT_USER_PROMPT, factsOnly, firstSentence, letterSources, letterVars, storedResearch, subjectFallback } from '../letter'
import { KNOWN_FACTS_SYSTEM_PROMPT, KNOWN_FACTS_USER_PROMPT, pooledFacts, withoutObjected } from '../known-facts'
import { OLD_QUOTES_RULE, QUOTES_RULE } from '../llm'
import { SHORT_SYSTEM_PROMPT, SHORT_USER_PROMPT, shortPieceSources } from '../short-piece'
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
    // One story and three views: four issues, four different items; the fifth starts again.
    const seen = [1, 2, 3, 4, 5].map((n) => pickMaterial(chiro, issues(n)))
    expect(new Set(seen.slice(0, 4).map((m) => m.text)).size).toBe(4)
    expect(seen.slice(0, 4).map((m) => m.kind)).toEqual(['story', 'opinion', 'myth', 'myth'])
    expect(seen[0].text).toContain('overbooked')
    expect(seen[1].text).toContain('lifetime care plan racket')
    expect(seen[4].text).toBe(seen[0].text)
  })

  it('never builds a letter on what a patient should say about the owner, and still lets it show how they talk', () => {
    const all = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => pickMaterial(chiro, issues(n)).text)
    expect(all.join(' ')).not.toMatch(/she actually listened|what I stand for/)
    expect([0, 1, 2].map((i) => buildVoiceCard(chiro, 'Dr. Elena Vargas', i)).join(' ')).toContain('she actually listened to me')
  })

  it('takes an onboarding answer that holds several stories apart, one story per issue', () => {
    const three = `The mistake: in my first year I let the schedule get overbooked because saying no felt like failing. Visits got shorter and I explained less.\n\nThe lesson that cost me: I once spent a small fortune on a fancy decompression machine because a sales rep convinced me it was the future. It collected dust.\n\nThe proud moment: setting up our Saturday morning hours. Everyone told me weekends were for burnout, and they are now my favorite shift.`
    expect(splitStories(three)).toHaveLength(3)
    expect(splitStories('One story.\n\nA short stray line.')).toEqual(['One story.\n\nA short stray line.'])
    expect(splitStories('  ')).toEqual([])
    const src: LetterSource = { ...chiro, pools: { proof: [three] } }
    const seen = [1, 2, 3].map((n) => pickMaterial(src, issues(n)).text)
    expect(seen[0]).toMatch(/^The mistake:/)
    expect(seen[0]).not.toContain('decompression')
    expect(seen[1]).toMatch(/^The lesson that cost me:/)
    expect(seen[2]).toMatch(/^The proud moment:/)
    // The same holds for the older single field the stories were first kept in.
    expect(pickMaterial({ ...chiro, pools: null, storyBeats: three }, issues(2)).text).toMatch(/^The lesson that cost me:/)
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

describe('the practice\'s own notes', () => {
  const SHEET = `SERVICES AND PRICES (member prices are fixed member rates, not discounts):
- Hyperbaric Oxygen (HBOT): $70 per session, members $50. HBOT 10-Pack $500 (members get PEMF included).
- PEMF therapy (15-minute session): $45, members $35.
- Membership: $150 per month. Includes 15 W Points monthly.

PUBLISHED GUIDANCE:
- HBOT: a short intake and screening is required before the first session. The time in the chamber is about 80 minutes (10 min compression, about 60 min at pressure, 10 min decompression). Allow about 90 minutes for the whole visit.`
  const FAQS = [
    { q: 'How much does a visit cost?', a: 'Single sessions: HBOT $70 (members $50).' },
    { q: 'What should I bring or wear to my appointment?', a: 'regular, comfortable clothes' },
    { q: 'What happens at a first visit and how long does it take?', a: 'A first visit takes about 45 minutes. You will know what it costs before you leave. Then a focused exam that Dr. Vargas narrates.' },
    { q: 'How do I book, reschedule or cancel an appointment?', a: 'On the website' },
    { q: 'Where do I park and how accessible is the practice?', a: 'parking in front' },
    { q: 'Which insurers or health funds do you accept?', a: 'We accept: Veterans.' },
    { q: 'What are the payment options for members?', a: 'Cash.' },
    { q: 'Empty answer', a: '' },
  ]

  it('gives the letter what the practice offers and how a visit goes, and nothing about money', () => {
    const notes = practiceNotes(SHEET, FAQS, 'Your First Quiet Hour: What a Hyperbaric Session Is Like')
    expect(notes).toContain('Hyperbaric Oxygen (HBOT)')
    expect(notes).toContain('about 80 minutes')
    expect(notes).toContain('- What should I bring or wear to my appointment? regular, comfortable clothes')
    expect(notes).toContain('A first visit takes about 45 minutes. Then a focused exam that Dr. Vargas narrates.')
    expect(notes).not.toMatch(/\$|\b(?:price|cost|member|pack|pay)/i)
    expect(notes).not.toMatch(/park|insur|website|Veterans/i)
  })

  it('is empty where the practice wrote nothing down', () => {
    expect(practiceNotes(null, null, 'anything')).toBe('')
    expect(practiceNotes('', 'not a list', 'anything')).toBe('')
    const inputs = buildLetterInputs(chiro, ['tech neck'])
    expect(inputs.practiceOffers).toBe('')
    const usr = fillPrompt(LETTER_USER_PROMPT, letterVars('Tech neck', [], { writingStyle: '', targetAudience: 'x', industry: 'y', specialization: 'z' }, inputs, ''))
    expect(usr).toContain(NO_RESEARCH)
  })

  it('still reaches the tips through the inputs', () => {
    const src: LetterSource = { ...chiro, brand: { ...chiro.brand, agentExtraKnowledge: SHEET, clinicFaqs: FAQS } }
    const inputs = buildLetterInputs(src, ['an earlier issue', 'What a hyperbaric session is like'])
    expect(inputs.practiceOffers).toContain('about 80 minutes')
    expect(inputs.practiceOffers).not.toMatch(/\$/)
  })
})

// Veit, 2026-12-21, on a letter about a cold neck that spent a hundred words on "a 30-visit plan sold on day one"
// and "my first visit is about 45 minutes": "The article should be about the content, not a pitch about the
// practice." Whether the letter may describe the practice's process where the topic is about a visit: "never".
describe('nothing about how a visit goes reaches the letter', () => {
  const src: LetterSource = {
    ...chiro,
    brand: {
      ...chiro.brand,
      businessDescription: 'A family chiropractic clinic in Miami. Care begins with a consultation and a thorough examination, including a health history and x-rays where appropriate.',
      ourExperience: 'Dr. Vargas is a Palmer College graduate with over 15 years of clinical experience. Her process begins with a 45-minute consultation focused on listening and measurement.',
      agentExtraKnowledge: 'Hyperbaric Oxygen (HBOT): a session lasts about 80 minutes in a soft chamber.',
      clinicFaqs: [{ q: 'What happens at a first visit?', a: 'A first visit takes about 45 minutes.' }],
    },
  }
  const voice = { writingStyle: '', targetAudience: 'x', industry: 'y', specialization: 'z' }

  it('tells a sentence about a visit from one about who the owner is', () => {
    for (const t of ['A first visit takes about 45 minutes.', 'Her process begins with a consultation.', 'The first visit is about 45 minutes and consists mostly of listening and measuring.', 'I measure before I touch, every visit.', 'Sessions last about an hour.', 'We take a full history and x-rays where appropriate.']) expect(saysHowAVisitGoes(t)).toBe(true)
    for (const t of ['A family chiropractic clinic in Miami.', 'Dr. Vargas is a Palmer College graduate with over 15 years of clinical experience.', 'I cut my schedule by a third the next week.']) expect(saysHowAVisitGoes(t)).toBe(false)
    expect(withoutVisitProcess('A family clinic in Miami. A first visit takes about 45 minutes. We like kids.')).toBe('A family clinic in Miami. We like kids.')
  })
  it('tells talk about the trade from a line that only shows how the owner talks', () => {
    for (const t of ['People walk in here having already been sold a 30-visit plan on day one.', 'The crack and bill model.', 'The lifetime care plan racket: a 60-visit plan.', 'A conference salesman was better at his job than I was at mine.', 'Some gadget for the month.']) expect(talksAboutTheTrade(t)).toBe(true)
    for (const t of ['I want them to say she actually listened to me, and she told me the truth.', 'Small habits do the quiet work.']) expect(talksAboutTheTrade(t)).toBe(false)
  })
  it('keeps who the owner is and where the practice is among the facts, and drops how a visit goes', () => {
    const inputs = buildLetterInputs(src, ['an earlier issue', 'What a hyperbaric session is like'])
    expect(inputs.practiceFacts).toContain('A family chiropractic clinic in Miami.')
    expect(inputs.practiceFacts).toContain('Palmer College graduate with over 15 years')
    expect(inputs.practiceFacts).not.toMatch(/45|consultation|examination|x-ray|process/i)
  })
  it('gives the writer no notes on visits and the check no source for a sentence about one', () => {
    const inputs = buildLetterInputs(src, ['an earlier issue', 'What a hyperbaric session is like'])
    const usr = fillPrompt(LETTER_USER_PROMPT, letterVars('What a hyperbaric session is like', [], voice, inputs, ''))
    expect(usr).not.toContain('WHAT THE PRACTICE OFFERS')
    expect(usr).not.toContain('about 80 minutes')
    expect(usr).not.toContain('{{')
    expect(letterSources(inputs, '').practiceOffers).toBe('')
    expect(LETTER_SYSTEM_PROMPT).toContain('It never describes how a visit, a session or an appointment at the practice goes')
    expect(LETTER_SYSTEM_PROMPT).toContain('It does not recommend the practice\'s services.')
  })
  it('shows the writer how the owner talks without the lines about a visit or about the trade', () => {
    // The chiropractor's pools hold four such lines: the first-visit one and the care-plan one are left out.
    const cards = [0, 1, 2, 3].map((i) => buildVoiceCard(chiro, 'Dr. Elena Vargas', i)).join('\n')
    expect(cards).toContain('she actually listened to me')
    expect(cards).toContain('A second answer about what I stand for.')
    expect(cards).not.toContain('First visit, about 45 minutes')
    expect(cards).not.toContain('60-visit plan')
  })
  it('tells the writer what to do with material that was chosen for the topic, and what to do without any', () => {
    expect(LETTER_SYSTEM_PROMPT).toContain('it was chosen because it belongs to this week\'s topic')
    expect(LETTER_SYSTEM_PROMPT).toContain('Where the brief gives none, the letter is about the topic alone')
    expect(LETTER_SYSTEM_PROMPT).toContain('no opinion about other practitioners or what they sell')
    expect(LETTER_SYSTEM_PROMPT).not.toContain('take only the part that truly connects')
  })
  it('lists everything the account holds as candidates, each once, with a key that stays the same', () => {
    const c = materialCandidates(chiro)
    expect(c.map((x) => x.kind)).toEqual(['story', 'opinion', 'myth', 'myth'])
    expect(new Set(c.map((x) => x.key)).size).toBe(4)
    expect(materialKey('The lifetime care plan racket.')).toBe(materialKey('  the LIFETIME care-plan racket '))
    expect(buildLetterInputs(chiro, ['tech neck']).candidates).toEqual(c)
  })
})

describe('the research', () => {
  it('reaches the writer as bare facts, without the sources', () => {
    const answer = `FACT: Adults who sit for long stretches report more neck pain than those who take breaks.\nSOURCE: National Institute of Something, https://example.org/a\n\n**FACT:** Walking for a few minutes eases stiffness.\nSOURCE: A review, https://example.org/b`
    expect(factsOnly(answer)).toBe('- Adults who sit for long stretches report more neck pain than those who take breaks.\n- Walking for a few minutes eases stiffness.')
  })

  it('is nothing when the research found nothing that holds', () => {
    expect(factsOnly('NO FACTS')).toBe('')
    expect(factsOnly(' No facts. ')).toBe('')
    expect(factsOnly('')).toBe('')
  })

  it('passes an answer in another form on without its sources and links', () => {
    const out = factsOnly('1. Sitting still stiffens the neck (https://example.org/x).\nSource: Somewhere, https://example.org/y')
    expect(out).toContain('Sitting still stiffens the neck')
    expect(out).not.toMatch(/https?:|Somewhere/)
  })

  it('asks for nothing rather than something doubtful, and never for a set number of facts', () => {
    const vars = { topic: 'T', angles: '- a', industry: 'Chiropractor', specialization: 'Family care', who: 'W', alreadyHave: '(nothing yet)', howMany: 'ten' }
    const usr = fillPrompt(RESEARCH_USER_PROMPT, vars)
    expect(usr).not.toMatch(/\{\{/)
    expect(usr).toContain('If none does, return exactly: NO FACTS')
    // The search on the newsletter's topic is asked for up to ten, so that the small sections need no search of their own.
    expect(usr).toContain('Return up to ten facts.')
    expect(usr).toContain('If fewer than ten facts meet the bar, return fewer.')
    expect(usr).toContain('ALREADY FOUND (return none of these again, in these or in other words; find different facts):\n(nothing yet)')
    // The letter's writer is still handed six at most.
    expect(factsOnly(Array.from({ length: 9 }, (_, i) => `FACT: Fact number ${i + 1} is here.\nSOURCE: s`).join('\n\n')).split('\n')).toHaveLength(6)
    expect(factsOnly(Array.from({ length: 9 }, (_, i) => `FACT: Fact number ${i + 1} is here.\nSOURCE: s`).join('\n\n'), 12).split('\n')).toHaveLength(9)
    expect(usr).toContain('does not argue against Family care care itself')
    expect(RESEARCH_SYSTEM_PROMPT).toContain('nothing rather than something doubtful')
    // How a session is run comes from the practice's own notes, never from research (a "cotton gown" came back for a center that says "regular, comfortable clothes").
    expect(usr).toContain('Leave out how a treatment or a session is run')
    // ... nor from a hospital's settings: "breathe pure oxygen at pressure" reached a letter from a center whose chamber is not hospital-grade.
    expect(usr).toContain("Leave out a treatment's technical settings as well")
    expect(LETTER_SYSTEM_PROMPT).toContain("It never tells you how this practice's own service works")
  })
})

describe('the letter prompts', () => {
  const voice = { writingStyle: 'Warm and plain.', targetAudience: 'Miami professionals', industry: 'Chiropractor', specialization: 'Family care' }

  it('leave no placeholder unfilled and carry the brief Veit agreed', () => {
    const inputs = buildLetterInputs(chiro, ['an earlier issue', 'tech neck'])
    const vars = letterVars('Fall reading without tech neck', ['a', 'b', 'c'], voice, inputs, '- FACT ONE')
    const sys = fillPrompt(LETTER_SYSTEM_PROMPT, vars)
    const usr = fillPrompt(LETTER_USER_PROMPT, vars)
    expect(sys + usr).not.toMatch(/\{\{/)
    expect(sys).toContain('between 500 and 650 words')
    expect(sys).toContain('stays under 50 words')
    expect(sys).toContain('letter from Dr. Elena Vargas of The Chiropractic Clinic')
    expect(sys).toContain('American English spelling')
    expect(sys).toContain('A letter without any fact is fine.')
    expect(sys).toContain('No price and no cost of the practice, of its services or of any product, and none of them is called free. A remark that an everyday habit costs nothing is fine.')
    expect(usr).toContain('something they hold and have said; argue it')
    expect(usr).toContain('A LINE OF THEIR OWN (once, built into a sentence of your own, or left out): body sending invoices')
    expect(usr).toContain('- FACT ONE')
    expect(LETTER_SYSTEM_PROMPT + LETTER_USER_PROMPT).not.toMatch(/[–—]/)
  })

  it('are not themselves written in the rhythm the letters came back in', () => {
    // The first brief said "It is not an article, not a health explainer..." and "Shorter is fine. Longer is not."
    for (const prompt of [LETTER_SYSTEM_PROMPT, SHORT_SYSTEM_PROMPT]) {
      expect(prompt).not.toMatch(/\bIt is not\b|\bLonger is not\b|\bNot [a-z]+\. [A-Z]/)
      expect(prompt).not.toMatch(/[–—]/)
    }
  })

  it('hand the errors of a turned-down version to the writer who writes it again', () => {
    const inputs = buildLetterInputs(chiro, ['tech neck'])
    const first = fillPrompt(LETTER_USER_PROMPT, letterVars('T', [], voice, inputs, ''))
    expect(first).not.toContain('TURNED DOWN')
    const again = fillPrompt(LETTER_USER_PROMPT, letterVars('T', [], voice, inputs, '', "\nA FIRST VERSION WAS TURNED DOWN FOR THESE ERRORS.\n- 'a armrest': wrong article\n"))
    expect(again).toContain("- 'a armrest': wrong article")
    expect(again.indexOf('TURNED DOWN')).toBeLessThan(again.indexOf('Write the letter.'))
  })

  it('give the check everything the writer was given, and the short piece nothing about the practice', () => {
    const inputs = buildLetterInputs(chiro, ['tech neck'])
    const sources = letterSources(inputs, '- FACT ONE')
    expect(sources.material).toBe(inputs.material.text)
    expect(sources.signatureLine).toBe(inputs.signatureLine)
    expect(sources.research).toBe('- FACT ONE')
    const short = shortPieceSources({ practice: 'The Chiropractic Clinic', spelling: 'American' }, '- FACT TWO')
    expect([short.practiceFacts, short.practiceOffers, short.material, short.voiceCard]).toEqual(['', '', '', ''])
    expect(short.research).toBe('- FACT TWO')
  })

  it('cap the second piece at 400 to 500 words and keep the style note away from its structure', () => {
    const vars = { practice: 'The Chiropractic Clinic', industry: 'Chiropractor', specialization: 'Family care', who: 'W', writingStyle: 'End with a direct call to action.', spelling: 'American', topic: 'Better sleep', research: '- FACT', checkNotes: '' }
    const sys = fillPrompt(SHORT_SYSTEM_PROMPT, vars)
    const usr = fillPrompt(SHORT_USER_PROMPT, vars)
    expect(sys + usr).not.toMatch(/\{\{/)
    expect(sys).toContain('between 400 and 500 words, and never past 500')
    expect(sys).toContain('ignore whatever it says about structure, headers, lists, length, calls to action or how to end')
    expect(sys).toContain('No price and no cost of the practice, of its services or of any product, and none of them is called free. A remark that an everyday habit costs nothing is fine.')
  })
})

describe('the two lines in the inbox', () => {
  it('are written from the letter and promise no result', () => {
    const vars = { author: 'Dr. Elena Vargas', practice: 'The Chiropractic Clinic', spelling: 'American', title: 'Your Neck Flinches First', teaser: 'A mask, a dark hall.', body: 'The letter.', checkNotes: '' }
    const sys = fillPrompt(SUBJECT_SYSTEM_PROMPT, vars)
    const usr = fillPrompt(SUBJECT_USER_PROMPT, vars)
    expect(sys + usr).not.toMatch(/\{\{/)
    expect(sys).toContain('Both come from the letter, and from nothing else.')
    expect(sys).toContain('Promise or imply no health result')
    expect(usr).toContain('TITLE: Your Neck Flinches First')
    expect(SUBJECT_SYSTEM_PROMPT + SUBJECT_USER_PROMPT).not.toMatch(/[–—]/)
  })

  it('fall back on the letter\'s own title and first teaser sentence, which were checked with the letter', () => {
    expect(subjectFallback({ title: ' Your Neck Flinches First ', teaser: 'Somebody in a mask is about to jump out of the dark. Here is what that does.' })).toEqual({ subjectLine: 'Your Neck Flinches First', previewText: 'Somebody in a mask is about to jump out of the dark.' })
    expect(firstSentence('One very long sentence '.repeat(12), 60).length).toBeLessThanOrEqual(60)
    expect(firstSentence('')).toBe('')
  })
})

describe('the quick facts and the trivia', () => {
  it('are written from the research of the issue, each fact once', () => {
    expect(pooledFacts('- Sitting still stiffens the neck.\n- Walking helps.', '- Walking helps.\n- Sleep matters.', '', '(none)')).toBe('- Sitting still stiffens the neck.\n- Walking helps.\n- Sleep matters.')
    expect(pooledFacts('', null, undefined)).toBe('')
  })

  it('state nothing the research does not state', () => {
    const vars = { practice: 'P', industry: 'Chiropractor', who: 'W', spelling: 'American', topic: 'T', research: '- A fact.', alreadySaid: 'The letter.', restrictions: 'No outcome claims.', checkNotes: '' }
    const sys = fillPrompt(KNOWN_FACTS_SYSTEM_PROMPT, vars)
    const usr = fillPrompt(KNOWN_FACTS_USER_PROMPT, vars)
    expect(sys + usr).not.toMatch(/\{\{/)
    expect(sys).toContain('You add no fact, figure or finding from your own knowledge.')
    expect(sys).toContain('Write fewer only when RESEARCH holds fewer than four facts you can use under these rules.')
    expect(usr).toContain('ALREADY IN THIS ISSUE')
    expect(usr).toContain('ADVERTISING RULES (what this profession may not say in its marketing):\nNo outcome claims.')
  })

  it('lose only the item the check objected to, never a whole section for one bad fact', () => {
    // The hyperbaric issue of the proof run (2026-12-16): one fact promised a benefit, and all facts and the trivia went.
    const facts = ['Your ears may feel plugged as the pressure rises.', 'Your blood carries the extra oxygen around your body. That helps reduce swelling and inflammation throughout your body.', 'Swallowing helps your ears pop.']
    const errors = [{ check: 'claim' as const, quote: 'That helps reduce swelling and inflammation throughout your body.', why: 'This promises a health benefit.' }]
    const left = withoutObjected(facts, 'What helps your ears pop?', 'Swallowing.', errors)
    expect(left.facts).toEqual(['Your ears may feel plugged as the pressure rises.', 'Swallowing helps your ears pop.'])
    expect(left.question).toBe('What helps your ears pop?')
    // An objection to the trivia takes the trivia, and leaves the facts.
    const noTrivia = withoutObjected(facts.slice(0, 1), 'How much does the chamber heal?', 'A lot.', [{ check: 'claim', quote: 'How much does the chamber heal', why: 'w' }])
    expect(noTrivia).toEqual({ facts: ['Your ears may feel plugged as the pressure rises.'], question: '', answer: '' })
  })
})

describe('the quotation-mark rule of the small writers', () => {
  it('no longer reads as an instruction about the JSON itself', () => {
    expect(OLD_QUOTES_RULE).toBe('Single quotes only.')
    expect(QUOTES_RULE).toContain('the JSON itself keeps standard double quotes')
  })
})

describe('the closing line', () => {
  it('may bring in nothing the letter has not mentioned', () => {
    expect(LETTER_SYSTEM_PROMPT).toContain('It brings in nothing new: no place, object, plan or person the letter has not mentioned.')
  })
})

// "Free" is a price too (Veit, 2026-12-18: "strip free").
describe('"free" in what the practice says about itself', () => {
  it('goes from the description of the practice: the word before a service, the sentence where it is the statement', () => {
    expect(withoutPricesOrFree('We start every new patient with a free posture screen. The screen is free. A visit is $60. We listen first.')).toBe('We start every new patient with a posture screen. We listen first.')
  })
  it('stays in the owner\'s own stories, where it is rarely a price', () => {
    expect(withoutPrices('For the first time in years I felt free. I got a free ticket and went.')).toBe('For the first time in years I felt free. I got a free ticket and went.')
  })
  it('goes from the practice\'s own questions and answers', () => {
    const notes = practiceNotes(null, [{ q: 'What happens at a first visit?', a: 'We start with a free 10-minute posture screen. The screen is free for new patients. Then we talk about your week.' }], 'anything')
    expect(notes).toContain('We start with a 10-minute posture screen.')
    expect(notes).toContain('Then we talk about your week.')
    expect(notes).not.toMatch(/\bfree\b/i)
  })
})

// Nothing about how to reach or book the practice reaches a writer (Veit, 2026-12-18: "4. yes"). The demo clinic's
// own answer to "How can I schedule an appointment?" had handed every writer the phone number.
describe('how to reach or book the practice stays out of the notes', () => {
  const FAQ = [
    { q: 'What should I bring or wear to my appointment?', a: 'Photo ID and comfortable clothes you can move in. Bring a book if you like to read while you wait.' },
    { q: 'How can I schedule an appointment?', a: 'You can book an appointment by calling the office at 507-483-5331 or by using the online booking options.' },
    { q: 'Does the clinic offer virtual appointments?', a: 'Yes, patients have the option to schedule a virtual appointment through the clinic\'s website.' },
    { q: 'What happens at a first visit?', a: 'A first visit takes about 45 minutes. Call 507-483-5331 with questions. We listen first.' },
  ]
  it('leaves out the questions about scheduling and every sentence that says how to book or carries a number', () => {
    const notes = practiceNotes('- Stretch class: 30 minutes, mats provided. Reserve your spot at simonchiro.com.', FAQ, 'anything')
    expect(notes).toContain('- Stretch class: 30 minutes, mats provided.')
    expect(notes).toContain('Bring a book if you like to read while you wait.')
    expect(notes).toContain('A first visit takes about 45 minutes. We listen first.')
    expect(notes).not.toMatch(/507|simonchiro|schedule|booking|virtual/i)
  })
})

// A piece written again for the same issue rests on the research the issue already holds (Veit, 2026-12-18).
describe('the research an issue already holds', () => {
  it('is used again where it still holds a fact', () => {
    const full = 'FACT: Looking up for long strains the neck.\nSOURCE: https://example.org/a\nFACT: Short breaks help.'
    expect(storedResearch(full)).toEqual({ facts: '- Looking up for long strains the neck.\n- Short breaks help.', full })
  })
  it('is not used where there is none or it found nothing: then the topic is searched again', () => {
    expect(storedResearch(undefined)).toBeNull()
    expect(storedResearch('   ')).toBeNull()
    expect(storedResearch('NO FACTS')).toBeNull()
  })
})
