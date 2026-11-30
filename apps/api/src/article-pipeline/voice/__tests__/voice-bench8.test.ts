/**
 * Voice bench 8 (2026-11-30), after Veit's Gemini read: five rules the voice writer was missing.
 * The standard writer already capped a stage's completion check at one; the voice writer had no such rule and
 * four of six articles closed three or four stages on "you're done when". A heading named two swimming strokes
 * its section never mentioned. A general session length from research stood in for the practice's own. The
 * practice was spoken of from outside. Cost got a heading and a deflection.
 */
import { describe, it, expect } from 'vitest'
import path from 'path'
import { isCompletionCheck, overLimit, trimHabits } from '../habits'
import { DEFAULT_LIMITS } from '../../../lib/voice/render'

const DB_PRISMA = path.resolve(__dirname, '../../../../../../packages/db/prisma')
const prompts = async () => (await import(/* @vite-ignore */ `${DB_PRISMA}/author-voice-prompts.ts`)) as Record<string, string>

describe('the voice writer after bench 8', () => {
  it('caps the completion check at one and forbids a repeated sentence frame for consecutive stages', async () => {
    const { AV_WRITER_SYSTEM_PROMPT: p } = await prompts()
    expect(p).toMatch(/A check that tells the reader a step is finished[^.]*appears at most once in the whole article/)
    expect(p).toMatch(/no two consecutive ones are introduced, cautioned about or closed on the same sentence frame/)
    expect(p).toMatch(/a second check that tells the reader a step is done/)
  })
  it('makes a section deliver what its heading names', async () => {
    const { AV_WRITER_SYSTEM_PROMPT: p } = await prompts()
    expect(p).toMatch(/A heading names only what its section delivers/)
    expect(p).toMatch(/a heading that names something its section never deals with/)
  })
  it('keeps a general research figure from standing in for the practice\'s own service', async () => {
    const { AV_WRITER_SYSTEM_PROMPT: p } = await prompts()
    expect(p).toMatch(/is not a fact about your practice/)
    expect(p).toMatch(/the general figure stays out of the article/)
  })
  it('has the practice spoken of from inside, with its name written out', async () => {
    const { AV_WRITER_SYSTEM_PROMPT: p } = await prompts()
    expect(p).toMatch(/you speak of it from inside/)
    expect(p).toMatch(/never as initials the reader has not been given/)
  })
  it('answers cost once, never in a heading, never with a figure, and carries no stock phrase to copy', async () => {
    const { AV_WRITER_SYSTEM_PROMPT: p } = await prompts()
    expect(p).toMatch(/No prices in the article, ever/)
    expect(p).toMatch(/for your practice or for anyone else's/)
    expect(p).toMatch(/Cost is answered once in the article and never appears in a heading/)
    const { AV_WRITER_USER_PROMPT: u } = await prompts()
    expect(u).toMatch(/A question about what something costs gets no heading of its own and shares none/)
    // Bench 8 printed "Ask the practice directly." because the prompt said it.
    expect(p).not.toMatch(/ask the practice directly/i)
  })
})

describe('one completion check per article, enforced in code', () => {
  const CHECKS = [
    "You're done with this step when you could read those lines out loud to a friend.",
    "You're done when nothing is left unsaid that you'd be embarrassed to find out mattered.",
    "You know you're settled when your shoulders drop without being told to.",
    "You'll know it's working when you wake at roughly the same time each day, feeling steady before your first coffee.",
    "You're ready when you hold a single page with your health story, your current habits and your goals.",
    'Step 1 is done when you can name your three loudest signals.',
    "You're done with this pillar when the routine runs without a reminder.",
    'Waking without stiffness is your checkpoint.',
    'Your checkpoint is a deep breath that reaches your belly.',
    "You'll know it's right when you can reach across the desk without your lower back tugging.",
  ]
  it('recognizes the frames bench 8 and its replay closed stages on', () => {
    for (const c of CHECKS) expect(isCompletionCheck(c), c).toBe(true)
  })
  it('leaves ordinary instructions and observations alone', () => {
    for (const c of [
      'Drink a glass or two of water before you come in.',
      'When you sit down, your feet rest flat on the floor.',
      'You are ready for more load than you think.',
      'I know when a shoulder has had enough.',
      'Most people feel very little during a session.',
      'Stop when it hurts.',
    ])
      expect(isCompletionCheck(c), c).toBe(false)
  })
  const html = `<h2>How do you prepare?</h2><p>Start with water. ${CHECKS[0]}</p><h3>Tell the team</h3><p>Say what hurts. ${CHECKS[1]}</p><h3>On the mat</h3><p>Lie back. ${CHECKS[2]}</p>`
  it('keeps the first check and picks every later one', () => {
    const c = overLimit(html, DEFAULT_LIMITS).find((x) => x.habit === 'completion')!
    expect(c.found).toBe(3)
    expect(c.allowed).toBe(1)
    expect(c.surplus.map((x) => x.text)).toEqual([CHECKS[1], CHECKS[2]])
  })
  it('rewrites a later check as a plain line, drops one with nothing left, and refuses a rewrite that is still a check', async () => {
    const answers: Record<string, string> = { [CHECKS[1]]: 'Leave nothing unsaid that might matter.', [CHECKS[2]]: '[DELETE]' }
    const r = await trimHabits(html, DEFAULT_LIMITS, async (s) => ({ text: answers[s] ?? s, cost: 0 }))
    expect(r.html).toContain(CHECKS[0])
    expect(r.html).toContain('Leave nothing unsaid that might matter.')
    expect(r.html).not.toContain(CHECKS[1])
    expect(r.html).not.toContain(CHECKS[2])
    expect(r.counts.find((x) => x.habit === 'completion')).toMatchObject({ found: 3, allowed: 1, surplus: 2, fixed: 2 })
    const still = await trimHabits(html, DEFAULT_LIMITS, async () => ({ text: "You're finished when it feels right.", cost: 0 }))
    expect(still.html).toContain(CHECKS[1])
  })
  it('never touches a check that carries a link', () => {
    const linked = `<p>${CHECKS[0]}</p><p><a href="https://www.nhs.uk/x">${CHECKS[3]}</a></p>`
    expect(overLimit(linked, DEFAULT_LIMITS).find((x) => x.habit === 'completion')!.surplus).toHaveLength(0)
  })
})
