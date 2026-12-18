import { describe, expect, it } from 'vitest'
import { JOKE_AGAIN, JOKE_SYSTEM_PROMPT, JOKE_USER_PROMPT, speaksAsClinician } from '../joke'

// The joke is told by nobody in particular (Veit, 2026-12-18: "'I tell my patients' shouldn't be in a joke. The
// joke should be neutral."). Eight of 24 production jokes were told by a clinician.
describe('the joke prompt', () => {
  it('says who tells the joke, and no longer asks for the practitioner\'s voice', () => {
    expect(JOKE_SYSTEM_PROMPT).toContain('An ordinary person tells it, about everyday life')
    expect(JOKE_SYSTEM_PROMPT).toContain('The teller is never a doctor, chiropractor, therapist, coach, trainer or practice owner')
    expect(JOKE_SYSTEM_PROMPT).toContain('No patient, client, doctor or other practitioner appears in the joke.')
    expect(JOKE_SYSTEM_PROMPT).not.toContain('{{writingStyle}}')
    expect(JOKE_SYSTEM_PROMPT).not.toContain('Match this voice')
  })
  it('can be asked for a different joke', () => {
    expect(JOKE_USER_PROMPT).toContain('{{again}}')
    expect(JOKE_USER_PROMPT).toContain('{{topic}}')
    expect(JOKE_AGAIN).toContain('told by an ordinary person')
  })
})

describe('a joke told in a practitioner\'s voice is recognized', () => {
  it('finds the ones production printed', () => {
    for (const joke of [
      "<p>My patient Dana told me she's 'only' 140 cards into her holiday list.</p>",
      '<p>A Miami patient told me he is skipping our winter tips.</p>',
      "<p>I've seen patients create 47-tab spreadsheets comparing coffee brands.</p>",
      '<p>My fifty-year-old client asked about the bands.</p><p>I told my client to do the reps.</p>',
      '<p>Here is what I tell my patients every December.</p>',
      '<p>As a chiropractor, I have opinions about your couch.</p>',
      '<p>One patient asked whether the couch counts as a chair.</p>',
    ]) expect(speaksAsClinician(joke)).toBe(true)
  })
  it('leaves an everyday joke alone, also one with the word patient in its other meaning', () => {
    for (const joke of [
      '<p>My kid asked why I keep moving the chair. I said my back sent a strongly worded letter.</p>',
      '<p>My wife is very patient. She has watched me untangle the same string of lights since 2019.</p>',
      "<p>I told my family we'd walk after dinner. We walked to the couch.</p>",
      '<p>Be patient with the suitcase. It has seen things.</p>',
      '<p>My very patient wife watched me assemble my office chair backwards.</p>',
    ]) expect(speaksAsClinician(joke)).toBe(false)
  })
})
