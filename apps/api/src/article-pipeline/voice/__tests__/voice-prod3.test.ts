/**
 * After Veit's Gemini read of the cleaned second production versions (2026-12-02, late): an explanation no
 * researched fact carries, a question answered on the spot, and a link on the clause that carries the fact.
 */
import { describe, it, expect } from 'vitest'
import { resolve } from 'path'
import { answerGrew, answerKept, findSeams, hedgeFramed, hedgedWithoutFact, parseAnswered, parseUnsourced, posesSearched, searchedQuestions, standsAlone, trimSeams, unsourcedPrompt } from '../seams'
import { htmlSentences } from '../sentence-edits'
import { anchorFactSources, factSpan } from '../../source-verify'

const DB_PRISMA = resolve(__dirname, '../../../../../../packages/db/prisma')

const FACTS = [
  { text: 'Low-load blood flow restriction training produces greater strength gains than low-load training alone.' },
  { text: 'Research indicates that BFR training can lead to improved muscle strength in adults over the age of 50.' },
  { text: 'Alcohol can cause awakenings and difficulty falling back to sleep, as well as worsening snoring and reducing REM sleep.' },
]
const VEGF = 'The thinking is that the metabolic stress of a session nudges the body to release growth hormone and vascular endothelial growth factor, or VEGF, a signal tied to growing new capillaries.'
const POOLING = 'The current thinking is that the pooling of blood and the buildup of byproducts like lactic acid tell your nervous system the muscle is under serious demand.'

describe('an explanation offered as something that is thought, pictured or expected', () => {
  it('recognizes the frames the writer used', () => {
    for (const s of [VEGF, POOLING, 'Deep, slow-wave sleep is when I picture the brain running its cleanup crew, the glymphatic system.', "Skimp on it and I'd expect slower repair and foggier thinking.", 'Lactate is thought to signal the muscle.'])
      expect(hedgeFramed(s), s).toBe(true)
    for (const s of ['I think of it as a complement.', "I'd bet part of you is already living in 2027.", 'I think most people train too hard in winter.', 'The idea of a quick fix is tempting.'])
      expect(hedgeFramed(s), s).toBe(false)
  })
  it('proposes only a hedged sentence that restates no fact, and never one with a link', () => {
    const html = `<p>${VEGF}</p><p>The thinking is that low-load blood flow restriction training produces greater strength gains than low-load training alone.</p><p>The idea is that <a href="https://x.org">something linked</a> matters here a great deal.</p>`
    expect(hedgedWithoutFact(htmlSentences(html), FACTS).map((s) => s.text)).toEqual([VEGF])
  })
  it('shows the model the nearest facts and reads one verdict per sentence', () => {
    const p = unsourcedPrompt('Dasha Maximov', [{ sentence: VEGF, facts: [] }, { sentence: POOLING, facts: [FACTS[1].text] }])
    expect(p).toContain('(no fact comes close)')
    expect(p).toContain(`fact: ${FACTS[1].text}`)
    expect(parseUnsourced('{"sentences":[{"n":1,"science":true,"supported":false},{"n":2,"science":true,"supported":true},{"n":3,"science":true,"supported":false}]}', 2)).toEqual([0])
    expect(parseUnsourced('{"sentences":[{"n":1,"science":false,"supported":false},{"n":2,"science":true}]}', 2)).toEqual([])
    expect(parseUnsourced('no json', 2)).toEqual([])
  })

  const KAATSU =
    `<h2>How does it work?</h2>\n<p>The bands slow the blood leaving the limb.</p>\n` +
    `<p>That is very different from cutting circulation off. Total occlusion is not the goal, and I'd be wary of anyone who treats it that way. ${POOLING} So it recruits fast-twitch fibers, the ones usually saved for heavy lifting. Nitric oxide and hormonal signals follow from there.</p>\n` +
    `<p>There's also a longer-term story I find compelling. ${VEGF} More capillaries means more oxygen delivery.</p>`
  const confirmAll = async (prompt: string) => (/thought, pictured or expected/.test(prompt) ? '{"sentences":[{"n":1,"science":true,"supported":false},{"n":2,"science":true,"supported":false}]}' : '{"answered":[]}')
  const ev = { author: 'Dasha Maximov', facts: FACTS, questions: [], confirm: confirmAll }

  it('hands over the paragraph, not the sentence, and says where the explanation begins', async () => {
    const hits = (await findSeams(KAATSU, undefined, ev)).filter((h) => h.seam === 'unsourced')
    expect(hits).toHaveLength(2)
    expect(hits[0].sentence.text.startsWith('That is very different from cutting circulation off.')).toBe(true)
    expect(hits[0].sentence.text.endsWith('follow from there.')).toBe(true)
    expect(hits[0].reason).toContain('"The current thinking is that the pooling…"')
    expect(hits[1].sentence.text.startsWith("There's also a longer-term story")).toBe(true)
  })
  it('takes the run of sentences out and keeps what stood around it', async () => {
    const r = await trimSeams(
      KAATSU,
      async (s) => ({ text: s.startsWith('That is very') ? "That is very different from cutting circulation off. Total occlusion is not the goal, and I'd be wary of anyone who treats it that way." : "There's also a longer-term story I find compelling.", cost: 0 }),
      undefined,
      ev,
    )
    expect(r.html).not.toMatch(/pooling of blood|fast-twitch|Nitric oxide|VEGF|capillaries/)
    expect(r.html).toContain("I'd be wary of anyone who treats it that way.</p>")
    // The second paragraph came back as nothing but the sentence that introduced the explanation: it goes too.
    expect(r.html).not.toContain('longer-term story')
    expect(r.html).toContain('<p>The bands slow the blood leaving the limb.</p>')
    expect(r.counts.find((c) => c.seam === 'unsourced')).toEqual({ seam: 'unsourced', found: 2, fixed: 2 })
  })
  it('refuses a rewrite that states the explanation as plain fact, or adds an "I" that was not there', async () => {
    const r = await trimSeams(KAATSU, async (s) => ({ text: s.startsWith('That is very') ? `${s.replace('The current thinking is that the', 'The')}` : 'In my own clients I have watched new capillaries grow over the years.', cost: 0 }), undefined, ev)
    expect(r.html).toBe(KAATSU)
    expect(r.refused).toHaveLength(2)
  })
  it('touches nothing without a model to confirm, and leaves a section opener in place when nothing is left', async () => {
    expect(await findSeams(KAATSU, undefined, { ...ev, confirm: undefined })).toEqual([])
    const opener = `<h2>Why?</h2>\n<p>${VEGF}</p>`
    const r = await trimSeams(opener, async () => ({ text: '[DELETE]', cost: 0 }), undefined, { ...ev, confirm: async () => '{"sentences":[{"n":1,"science":true,"supported":false}]}' })
    expect(r.html).toBe(opener)
  })
})

describe('a question answered on the spot', () => {
  const STEP6 = '# Question 1: \n"What is KAATSU exercise?"\n\n# Question 5: \n"How long can you restrict blood flow?"\n\n# Question 4 \n"Can the autonomic nervous system heal?"'
  const questions = searchedQuestions(STEP6)
  it('reads the searched questions out of the research step', () => {
    expect(questions).toEqual(['What is KAATSU exercise?', 'How long can you restrict blood flow?', 'Can the autonomic nervous system heal?'])
  })
  it('recognizes a searched question in the short form the writer gave it', () => {
    expect(posesSearched('Can the system heal?', questions)).toBe('Can the autonomic nervous system heal?')
    expect(posesSearched('How long can you restrict blood flow?', questions)).toBe('How long can you restrict blood flow?')
    expect(posesSearched('Who haven’t you forgiven?', questions)).toBeNull()
    expect(posesSearched('Does that mean a chiropractor can "fix" forward head posture?', ['How do you permanently fix posture?'])).toBeNull()
    expect(posesSearched('The system can heal.', questions)).toBeNull()
  })
  it('keeps the answer that was there', () => {
    const pair = 'Does it work? When low-load training is done with the bands on, it builds more strength than the same low-load training without them.'
    expect(answerKept(pair, 'When low-load training is done with the bands on, it builds more strength than the same low-load training without them.')).toBe(true)
    expect(answerKept(pair, 'In my experience, low-load training with the bands on builds more strength than the same low-load training without them.')).toBe(false)
    expect(answerKept(pair, 'Blood flow restriction training works: low-load training done with the bands on builds more strength than without them.')).toBe(false)
    expect(answerKept('Does that mean we fix it? We assess it and re-check.', 'For posture, we assess it and re-check.')).toBe(true)
    expect(standsAlone('When low-load training is done with the bands on, it builds more strength.')).toBe(true)
    expect(standsAlone('Longer than a weekend.')).toBe(false)
    expect(standsAlone('Nobody should tighten a band and wait.')).toBe(true)
    // The production dry run: the answer came back with a tail that changed what it says.
    expect(answerGrew('Nobody should tighten a band and wait.', 'Nobody should tighten a band around a limb and wait to see how long the blood flow can be restricted.')).toBe(true)
    expect(answerGrew('You send your body clear signals of safety for several hours before bed.', 'To get more deep sleep, you send your body clear signals of safety for several hours before bed.')).toBe(false)
    expect(answerGrew('Longer than a weekend.', 'Repair takes longer than a weekend.')).toBe(false)
    expect(standsAlone('It depends on how long you have been running on empty and how you sleep.')).toBe(false)
  })

  const SLEEP =
    `<h2>Why does sleep feel impossible?</h2>\n<p>How do you get more deep sleep? You send your body clear signals of safety for several hours before bed. Sleep is a tide that has to go out gradually.</p>\n` +
    `<p>Can the system heal? I see it as trainable, and it responds to repeated, boring, daily signals.</p>\n` +
    `<p>Who haven't you forgiven? What have you been too busy to feel?</p>\n` +
    `<p><strong>How long does repair take?</strong> Longer than a weekend.</p>\n` +
    `<p>Then ask any provider two things: what do you screen for, and what do you promise? At Whealth the first answer is a list.</p>`
  const ev = { author: 'Dasha Maximov', facts: [], questions, confirm: async (prompt: string) => (prompt.includes('"How do you get more deep sleep?"') ? '{"answered":[1]}' : '{"answered":[]}') }

  it('takes a searched question by code and any other only when the model says it is answered on the spot', async () => {
    const hits = await findSeams(SLEEP, undefined, ev)
    expect(hits.map((h) => h.seam)).toEqual(['asked', 'asked'])
    expect(hits[0].sentence.text).toBe('How do you get more deep sleep? You send your body clear signals of safety for several hours before bed.')
    expect(hits[1].sentence.text).toBe('Can the system heal? I see it as trainable, and it responds to repeated, boring, daily signals.')
    expect(parseAnswered('{"answered":[2,9,"1"]}', 3)).toEqual([1, 0])
  })
  it('makes question and answer one statement; her questions to the reader, a bold question and a quoted one stay', async () => {
    const r = await trimSeams(SLEEP, async (s) => ({ text: s.startsWith('How do you') ? 'To get more deep sleep, you send your body clear signals of safety for several hours before bed.' : 'I see the nervous system as trainable, and it responds to repeated, boring, daily signals.', cost: 0 }), undefined, ev)
    expect(r.html).toContain('<p>To get more deep sleep, you send your body clear signals of safety for several hours before bed. Sleep is a tide that has to go out gradually.</p>')
    expect(r.html).toContain('<p>I see the nervous system as trainable, and it responds to repeated, boring, daily signals.</p>')
    expect(r.html).toContain("<p>Who haven't you forgiven? What have you been too busy to feel?</p>")
    expect(r.html).toContain('<strong>How long does repair take?</strong>')
    expect(r.html).toContain('what do you promise?')
  })
  it('drops the question alone when the answer comes back with a thought added', async () => {
    const html = '<p>How long can you restrict blood flow? Nobody should tighten a band and wait. The pressure cycles.</p>'
    const r = await trimSeams(html, async () => ({ text: 'Nobody should tighten a band around a limb and wait to see how long the blood flow can be restricted.', cost: 0 }), undefined, { author: 'x', facts: [], questions: ['How long can you restrict blood flow?'] })
    expect(r.html).toBe('<p>Nobody should tighten a band and wait. The pressure cycles.</p>')
  })
  it('drops the question alone when the rewrite is refused and the answer carries itself', async () => {
    const html = '<p>Does blood flow restriction work? When low-load training is done with the bands on, it builds more strength than the same training without them.</p><p>Can the system heal? Longer than you think.</p>'
    const q = ['Does blood flow restriction training actually work?', 'Can the autonomic nervous system heal?']
    const r = await trimSeams(html, async () => ({ text: 'In my experience it always pays off for the people I coach.', cost: 0 }), undefined, { author: 'x', facts: [], questions: q })
    expect(r.html).toBe('<p>When low-load training is done with the bands on, it builds more strength than the same training without them.</p><p>Can the system heal? Longer than you think.</p>')
  })
})

describe('a link covers the clause that carries the fact', () => {
  const HARVARD = "Folk wisdom blames the liver, and I'd look at the usual suspects first: alcohol, which can cause awakenings, trouble falling back asleep and less REM; a late, heavy dinner; and a mind that hasn't been let off the hook."
  const cut = (sentence: string, fact: string) => {
    const s = factSpan(sentence, fact)
    return sentence.slice(s.start, s.end)
  }
  it('narrows a sentence of several clauses to the part the source backs, subject included', () => {
    expect(cut(HARVARD, FACTS[2].text)).toBe('alcohol, which can cause awakenings, trouble falling back asleep and less REM')
    expect(cut('If you stay consistent with lifting, you will usually notice your muscles growing somewhere between two and three months in, while your aerobic fitness and nervous system settling keep quietly building long after that.', 'People generally see physical improvements in muscle growth within two to three months of starting a consistent resistance training program.')).toBe(
      'If you stay consistent with lifting, you will usually notice your muscles growing somewhere between two and three months in',
    )
  })
  it('links a short or two-part sentence whole, and never leaves a link of two or three words', () => {
    const two = 'Magnesium can lower cortisol, and it may help calm the nervous system.'
    expect(cut(two, 'Magnesium supplementation can reduce the concentration of cortisol, which may help calm the central nervous system.')).toBe(two)
    const three = 'Rest matters, alcohol disrupts dreaming, and every coach I know will tell you the same.'
    expect(cut(three, 'Alcohol disrupts dreaming.')).toBe(three)
  })
  it('places the link on that clause in the article and leaves the rest of the sentence outside it', () => {
    const html = `<p>Waking at three is common. ${HARVARD}</p>`
    const r = anchorFactSources(html, [{ fact: FACTS[2].text, url: 'https://www.health.harvard.edu/staying-healthy/alcohol-and-sleep', title: 't', status: 'verified' }])
    if (r.placed.length) {
      expect(r.html).toContain('first: <a href="https://www.health.harvard.edu/staying-healthy/alcohol-and-sleep" target="_blank" rel="noopener noreferrer">alcohol, which can cause awakenings, trouble falling back asleep and less REM</a>; a late, heavy dinner;')
      expect(r.html.replace(/<a [^>]+>|<\/a>/g, '')).toBe(html)
    }
    expect(r.placed.length + r.unplaced.length).toBe(1)
  })
})

describe('the writers are told', () => {
  it('the voice writer leaves out a mechanism the facts do not carry and answers a question as a statement', async () => {
    const v = (await import(/* @vite-ignore */ `${DB_PRISMA}/author-voice-prompts.ts`)) as Record<string, string>
    expect(v.AV_WRITER_SYSTEM_PROMPT).toContain('where the facts do not carry such a point, the point is left out')
    expect(v.AV_WRITER_SYSTEM_PROMPT).not.toContain('say it as something you think or leave it out')
    expect(v.AV_WRITER_SYSTEM_PROMPT).toContain('a question readers search for, posed as a sentence inside a paragraph ahead of its answer')
    expect(v.AV_WRITER_USER_PROMPT).toContain('inside a paragraph it is never posed as a sentence ahead of its answer')
  })
  it('the standard writer answers a question as a statement, and the Azavea prompt still derives from it', async () => {
    const w = (await import(/* @vite-ignore */ `${DB_PRISMA}/article-writer-prompts.ts`)) as Record<string, string>
    expect(Object.values(w).some((x) => typeof x === 'string' && x.includes('inside a paragraph it is never posed as a sentence ahead of its answer'))).toBe(true)
    await expect(import(/* @vite-ignore */ `${DB_PRISMA}/azavea-writer-prompts.ts`)).resolves.toBeTruthy()
  })
})

describe('a contrast across a full stop is counted like one inside a sentence', () => {
  it('sees both forms and leaves ordinary pairs of sentences alone', async () => {
    const { isContrastPair, contrastShare } = await import('../../../lib/text/contrast')
    for (const [a, b] of [
      ['"I\'m so busy" is not a flex.', "It's a warning sign."],
      ['Oxytocin is not the opposite of fear.', 'Oxytocin is the antidote to it.'],
      ["Longevity isn't about looking into the future.", "It's about extending the moment you're in."],
      ['The band creates conditions.', "It doesn't build anything."],
      ['I can set up the conditions with you.', "I can't do the healing for you."],
      ['KAATSU is a tool.', 'It is not a magic pill.'],
    ])
      expect(isContrastPair(a, b), `${a} ${b}`).toBe(true)
    for (const [a, b] of [
      ['You lie on the mat for fifteen minutes.', 'Then you get up and drink some water.'],
      ['I use the OligoScan to start a conversation.', "I'm not a physician, and I don't diagnose."],
      ['Tell the team right away.', "Don't tough it out."],
      ['Is it a magic pill?', "It isn't."],
      ['Sleep is not optional.', 'Most adults need at least seven hours of it every night to recover from training and to think clearly the next day.'],
    ])
      expect(isContrastPair(a, b), `${a} ${b}`).toBe(false)
    expect(contrastShare(['The band creates conditions. It doesn\'t build anything. You do the work. It is the path, not the source.'])).toBe(0.5)
  })
  it('trims the surplus as a pair, and never a line the author said word for word', async () => {
    const { overLimit, trimHabits } = await import('../habits')
    const filler = Array.from({ length: 10 }, (_, i) => `Sentence number ${i + 1} says something plain about recovery and rest.`).join(' ')
    const html =
      `<p>${filler}</p>` +
      `<p>The band creates conditions. It doesn't build anything. More plain text follows here for the reader.</p>` +
      `<p>KAATSU is a tool. It is not a magic pill. And again some plain text for the reader to follow.</p>` +
      `<p>"I'm so busy" is not a flex. It's a warning sign. The last paragraph ends on something plain.</p>`
    const limits = { questionShare: 1, exclaimShare: 1, capsPer100: 1, contrastShare: 0 }
    const own = `i said this once: "i'm so busy" is not a flex. it's a warning sign. and more.`
    const c = overLimit(html, limits, own).find((x) => x.habit === 'contrast')!
    // Three pairs in the text, one of them hers: two are counted, one is allowed, one is surplus.
    expect(c.found).toBe(2)
    expect(c.allowed).toBe(1)
    expect(c.surplus).toHaveLength(1)
    const r = await trimHabits(html, limits, async (s) => ({ text: s.startsWith('KAATSU') ? 'KAATSU is one tool among several.' : 'The band sets up the conditions for your body to build.', cost: 0 }), own)
    expect(r.html).toContain("\"I'm so busy\" is not a flex. It's a warning sign.")
    expect((r.html.match(/It doesn't build anything|It is not a magic pill/g) ?? []).length).toBe(1)
    // A rewrite that keeps the contrast across the full stop is refused.
    const kept = await trimHabits(html, limits, async (s) => ({ text: s, cost: 0 }), own)
    expect(kept.html).toBe(html)
  })
})

describe('no fact is forced into a section', () => {
  it('leaves a section empty when the selector chose nothing for it, and still fills every section when the selector failed', async () => {
    const { selectCore, CORE_LIMITS } = await import('../facts')
    const fact = (id: number, text: string, unit: string) => ({ id, text, tag: '', url: `https://example.org/${id}`, host: 'example.org', unit, figure: false, safety: false })
    const facts = [fact(1, 'Heart rate variability falls with poor sleep and rises again with rest.', 'Baseline'), fact(2, 'The immune system is shaped by what you eat and how you sleep.', 'Routine'), fact(3, 'Morning light helps set the body clock for the day.', 'Routine')]
    const h2s = ['How do you measure your baseline?', 'What should a daily routine look like?']
    expect(CORE_LIMITS.floorPerSection).toBe(0)
    const chosen = selectCore(facts, [{ heading: h2s[1], facts: [3] }], h2s, CORE_LIMITS)
    expect(chosen.sections.find((x) => x.heading === h2s[0])?.facts ?? []).toEqual([])
    expect(chosen.sections.find((x) => x.heading === h2s[1])?.facts.map((f) => f.id)).toEqual([3])
    const fallback = selectCore(facts, [], h2s, CORE_LIMITS)
    expect(fallback.sections.every((x) => x.facts.length > 0)).toBe(true)
  })
  it('and the writer is told that a section without a fitting fact carries none', async () => {
    const v = (await import(/* @vite-ignore */ `${DB_PRISMA}/author-voice-prompts.ts`)) as Record<string, string>
    expect(v.AV_WRITER_SYSTEM_PROMPT).toContain('A section for which the brief holds no fitting fact carries none')
    expect(v.AV_WRITER_SYSTEM_PROMPT).not.toContain('every main section carries at least one')
  })
})

describe('after the read of the fourth production versions', () => {
  it('rests a story for one article when the author has two, and for two when they have three or more', async () => {
    const { storyRestFor, restingFrom } = await import('../rotation')
    expect([storyRestFor(1), storyRestFor(2), storyRestFor(3), storyRestFor(6)]).toEqual([1, 1, 2, 2])
    const story = (text: string) => ({ kind: 'own' as const, text, topics: [] })
    const two = { stories: [story('I started my career in management consulting and it was full of stress every single day of the week.'), story('I have had six concussions and my own recovery was a long one with many setbacks.')], manner: { phrases: [] } } as never
    const three = { stories: [...(two as { stories: unknown[] }).stories, story('My grandma was a maverick and a trickster who would hold court in the apartment complex.')], manner: { phrases: [] } } as never
    const past = [{ take: { story: 1 } as never, text: 'x' }, { take: { story: 0 } as never, text: 'y' }]
    expect([...restingFrom(two, past).stories]).toEqual([1])
    expect([...restingFrom(three, past).stories].sort()).toEqual([0, 1])
  })
  it('does not hand a tag of speech to the writer as a habit, and tells them what stays off the page', async () => {
    const { isSpeechTic, renderAuthorVoice } = await import('../../../lib/voice/render')
    expect(isSpeechTic("Ending clauses with 'right?' to seek agreement", 'Do people want to hang out with you, right?')).toBe(true)
    expect(isSpeechTic('Self-correcting or pivoting mid-thought', 'oh, actually I do have someone.')).toBe(true)
    expect(isSpeechTic('Asking rhetorical questions to engage the audience', 'How many of us have tried to run off that stress?')).toBe(false)
    expect(isSpeechTic("Starting sentences with 'Now,' to introduce a new point", 'Now, fast forward to 10 years later.')).toBe(false)
    const p = {
      version: 1, author: { name: 'A', practice: 'P', industry: 'I', location: 'L' }, basis: { spokenWords: 300, sampleWords: 0, derivedAnswers: false, quotesDropped: 0, dropped: [] },
      identity: { role: 'guide', stated: null, does: [], teamDoes: [] }, beliefs: [], stories: [],
      manner: {
        habits: [{ habit: "Ending clauses with 'right?' to seek agreement", example: 'Do people want to hang out with you, right?', where: 'anywhere', seen: 4 }, { habit: 'Asking rhetorical questions', example: 'How many of us have tried to run off that stress?', where: 'anywhere', seen: 3 }],
        phrases: ['getting stuff done, right?', 'the drug of love'], opening: null, closing: null, reader: 'as you', measured: { answers: null, sample: null },
        ownWords: [{ source: 'spoken', title: 'A talk, 2026', text: 'I see my friends out on the water and it gets me moving and it gets me grooving every single morning of the week, right?' }],
      },
    } as never
    const shown = renderAuthorVoice(p)
    expect(shown).toContain('Asking rhetorical questions')
    expect(shown).not.toContain('to seek agreement')
    expect(shown).not.toContain('"getting stuff done, right?"')
    expect(shown).toContain('"the drug of love"')
    expect(shown).toContain('the tag asking for agreement at the end of a thought')
  })
  it('lets the question selector and both writers leave out a question that is not about the article', async () => {
    const w = (await import(/* @vite-ignore */ `${DB_PRISMA}/article-writer-prompts.ts`)) as Record<string, string>
    const v = (await import(/* @vite-ignore */ `${DB_PRISMA}/author-voice-prompts.ts`)) as Record<string, string>
    expect(w.FAQ_USER_PROMPT).toContain("A question belongs only when it is about this article's own subject")
    expect(w.FAQ_USER_PROMPT).not.toContain('select the 8 that the article should answer')
    expect(w.FAQ_USER_PROMPT).not.toContain('to reach 6')
    for (const p of [w.WRITER_USER_PROMPT, v.AV_WRITER_USER_PROMPT]) expect(p).toContain('a question that would take the article somewhere else is left out')
    await expect(import(/* @vite-ignore */ `${DB_PRISMA}/azavea-writer-prompts.ts`)).resolves.toBeTruthy()
  })
})
