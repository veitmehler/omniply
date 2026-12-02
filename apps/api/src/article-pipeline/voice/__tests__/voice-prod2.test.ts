/**
 * After Veit's Gemini read of the second production versions (2026-12-02): five seams an editor would catch.
 */
import { describe, it, expect } from 'vitest'
import { resolve } from 'path'
import { isCompletionCheck } from '../habits'
import { announcesLabel, asideAboutThem, confirmPrompt, findSeams, parseConfirmed, refrains, trimSeams } from '../seams'
import { htmlSentences } from '../sentence-edits'
import { keywordGrammar } from '../../keyword-grammar'

const DB_PRISMA = resolve(__dirname, '../../../../../../packages/db/prisma')
const voice = async () => (await import(/* @vite-ignore */ `${DB_PRISMA}/author-voice-prompts.ts`)) as Record<string, string>

describe('a completion check is recognized in any wording', () => {
  it('catches the three that got past the limit in the sleep article', () => {
    for (const s of [
      "You'll know this stage is working when your eyes feel a bit heavy and the yawns start showing up without invitation.",
      "Your sign that it's working is that your breathing quiets, your jaw unclenches, and your shoulders drop.",
      "You'll feel it when your afternoon slump softens.",
      "That's how you know it's working.",
      'Your sign that it is working is a quiet jaw.',
    ])
      expect(isCompletionCheck(s), s).toBe(true)
  })
  it('leaves ordinary sentences with the same words alone', () => {
    for (const s of ["You'll feel it in your shoulders first.", 'A sign of a tear is night pain.', 'Your signal to stop is pain that sharpens.', "You'll notice the difference between the two bands.", 'The test is done in the clinic.'])
      expect(isCompletionCheck(s), s).toBe(false)
  })
})

describe('a label of the brief printed as text', () => {
  it('is recognized', () => {
    expect(announcesLabel('My myth to bust is that a session or two will fix you.')).toBe(true)
    expect(announcesLabel('The myth I want to correct is that more is better.')).toBe(true)
    expect(announcesLabel('My position on this topic is simple.')).toBe(true)
  })
  it('is not confused with talking about myths', () => {
    expect(announcesLabel('People believe the myth that one session fixes everything.')).toBe(false)
    expect(announcesLabel('A session or two will not fix you.')).toBe(false)
  })
})

describe('a line about "them" in a passage spoken to "you"', () => {
  const they = "They are, ultimately, the ones who got themselves into this mess, and they're the ones who get themselves out."
  it('is recognized where nobody stands before it for "they" to mean', () => {
    expect(asideAboutThem(they, 'The bands set up the conditions, and you do the work: the movements, the effort, and everything you do about sleep.')).toBe(true)
  })
  it('is left alone when the sentence before names the people, or is not spoken to the reader', () => {
    expect(asideAboutThem(they, 'I tell my clients the same thing I am telling you.')).toBe(false)
    expect(asideAboutThem(they, 'The bands set up the conditions and the muscle does the work.')).toBe(false)
    expect(asideAboutThem('They tighten in short cycles and release.', 'The bands go on your upper arms.')).toBe(false)
  })
})

describe('an image of the author\'s used a third time', () => {
  const html =
    '<p>I chased the carrot for nine years. It kept moving.</p><p>The supplement aisle sells the same carrot.</p><p>Anyone selling you a one-session transformation is selling you the carrot.</p><p>Sleep is where recovery happens, and recovery is what this plan is about.</p><p>Recovery again, and recovery once more.</p>'
  const ctx = { author: 'Dasha Maximov', ownWords: 'The carrot that kept moving. The promise was always one project away. I slept badly then.', topical: 'Winter base building recovery sleep plan' }
  it('code proposes only words from her stories that are not the subject of the article', () => {
    expect(refrains(htmlSentences(html), ctx).map((r) => r.word)).toEqual(['carrot'])
  })
  it('nothing is touched without a confirmation, and the third use is rewritten with one', async () => {
    expect((await findSeams(html, ctx)).filter((h) => h.seam === 'refrain')).toHaveLength(0)
    const confirmed = { ...ctx, confirm: async () => '{"images": ["carrot"]}' }
    const r = await trimSeams(html, async () => ({ text: 'Anyone selling you a one-session transformation is selling you a promise.', cost: 0 }), confirmed)
    expect(r.counts).toEqual([{ seam: 'refrain', found: 1, fixed: 1 }])
    expect(r.html).toContain('selling you a promise.')
    expect(r.html.match(/carrot/g)).toHaveLength(2)
  })
  it('a rewrite that keeps the image is refused, and a failed confirmation changes nothing', async () => {
    const kept = await trimSeams(html, async (s) => ({ text: s, cost: 0 }), { ...ctx, confirm: async () => '{"images": ["carrot"]}' })
    expect(kept.html).toBe(html)
    const failed = await trimSeams(html, async () => ({ text: 'x', cost: 0 }), { ...ctx, confirm: async () => { throw new Error('down') } })
    expect(failed.html).toBe(html)
    expect(parseConfirmed('{"images": ["Carrot", "invented"]}', ['carrot', 'conversation'])).toEqual(['carrot'])
    expect(confirmPrompt('Dasha Maximov', [{ word: 'carrot', example: 'x' }])).toContain('Answer no for an ordinary word')
  })
  it('the label and the aside are rewritten too, and a sentence with a link is never touched', async () => {
    const page = '<p>You do the work. They are, ultimately, the ones who got themselves into this mess.</p><p>My myth to bust is that a session or two will fix you.</p><p><a href="https://x.org">My myth to bust is linked.</a></p>'
    const answers: Record<string, string> = { 'They are, ultimately, the ones who got themselves into this mess.': 'You are, ultimately, the one who got yourself into this mess.', 'My myth to bust is that a session or two will fix you.': 'A session or two will not fix you.' }
    const r = await trimSeams(page, async (s) => ({ text: answers[s] ?? s, cost: 0 }))
    expect(r.html).toContain('You are, ultimately, the one who got yourself into this mess.')
    expect(r.html).toContain('<p>A session or two will not fix you.</p>')
    expect(r.html).toContain('My myth to bust is linked.')
    expect(r.counts.map((c) => [c.seam, c.fixed]).sort()).toEqual([['aside', 1], ['label', 1]])
  })
})

describe('a heading takes only two-word compounds', () => {
  it('keeps the three-part compound out of a heading and uses it in the text', () => {
    const html = '<h2>How Does Blood Flow Restriction Therapy Fit In?</h2><p>Guided blood-flow-restriction work is one tool. Blood flow restriction therapy uses cuffs.</p><h2>An Off Season Training Plan</h2>'
    const r = keywordGrammar(html, ['blood flow restriction therapy', 'off season training plan'])
    expect(r.html).toBe('<h2>How Does Blood Flow Restriction Therapy Fit In?</h2><p>Guided blood-flow-restriction work is one tool. Blood-flow-restriction therapy uses cuffs.</p><h2>An Off-Season Training Plan</h2>')
  })
})

describe('the voice writer after the second production read', () => {
  it('carries the four rules', async () => {
    const { AV_WRITER_SYSTEM_PROMPT: p } = await voice()
    expect(p).toMatch(/the sentence is turned to "you"/)
    expect(p).toMatch(/A third use turns it into a slogan/)
    expect(p).toMatch(/The brief's labels and the outline's planning words are instructions to you and never article language/)
    expect(p).toMatch(/A heading is written in the reader's everyday words/)
  })
})
