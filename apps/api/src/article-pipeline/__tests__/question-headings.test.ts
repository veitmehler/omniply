import { describe, it, expect, afterEach } from 'vitest'
import { answeredQuestions, outlineQuestions, withoutUnansweredQuestions } from '../question-headings'
import { researchUnitsFor } from '../research-units'
import { OUTLINE_STEPS, PLAIN_SEARCH_TEXT, SEARCH_TEXT_STEPS, soundsLikeAnAd, spellingNote, stepNote } from '../step-notes'
import { extractionPrompt } from '../research-retrieval'

// From the article a client's assistant reviewed on 2026-12-28: the outline closed with three questions, the fact
// steps had looked for none of them, and the writer wrote around "Is pediatric chiropractic care safe…?".
const OUTLINE = `# Setting Family Health Goals for the New Year

---

## What Should You Expect From a Family Chiropractic Visit?

### Gathering Your Family's Physical History Safely
- What to bring.

---

## Common Questions About Starting a Family Wellness Journey

### Is pediatric chiropractic care safe for infants and toddlers?
- Explaining the gentle, age-appropriate techniques.

### How soon should a mother schedule a post-natal evaluation?
- Guidelines for post-natal evaluations.

### When does joint stiffness require a professional evaluation?
- Clear indicators.
`
const QUESTIONS = ['Is pediatric chiropractic care safe for infants and toddlers?', 'How soon should a mother schedule a post-natal evaluation?', 'When does joint stiffness require a professional evaluation?']
const FACTS = `**What does a chiropractor do exactly?**
1. An initial trial of chiropractic care typically involves a series of sessions. [Source: x, https://example.org/a]

**When does joint stiffness require a professional evaluation?**
2. Stiffness that lasts longer than an hour in the morning should be assessed. [Source: y, https://example.org/b]

**How soon should a mother schedule a post-natal evaluation?**
`

afterEach(() => {
  delete process.env.QUESTION_HEADINGS
  delete process.env.STEP_NOTES
})

describe('the outline’s own question headings', () => {
  it('are found, each once, and only where a heading really asks', () => {
    expect(outlineQuestions(OUTLINE)).toEqual(QUESTIONS)
    expect(outlineQuestions('### A statement\n### **Is this bold question kept?**\n### Is this bold question kept?\n### Why?')).toEqual(['Is this bold question kept?'])
  })

  it('are researched together with the questions people ask', () => {
    const steps = new Map<number, string>([[6, '# Question 1: \n"What does a chiropractor do exactly?"\n# Question 2: \n"Is pediatric chiropractic care safe for infants and toddlers?"'], [4, OUTLINE]])
    expect(researchUnitsFor(7, steps)).toEqual(['What does a chiropractor do exactly?', ...QUESTIONS])
    // The main headings are researched as before.
    expect(researchUnitsFor(8, steps)).toEqual(['What Should You Expect From a Family Chiropractic Visit?', 'Common Questions About Starting a Family Wellness Journey'])
    process.env.QUESTION_HEADINGS = '0'
    expect(researchUnitsFor(7, steps)).toHaveLength(2)
  })

  it('stay in the outline only where a fact was found for them', () => {
    expect([...answeredQuestions(FACTS)!]).toEqual(['what does a chiropractor do exactly', 'when does joint stiffness require a professional evaluation'])
    const out = withoutUnansweredQuestions(OUTLINE, FACTS)
    expect(out.dropped).toEqual([QUESTIONS[0], QUESTIONS[1]])
    expect(out.outline).toContain('### When does joint stiffness require a professional evaluation?\n- Clear indicators.')
    expect(out.outline).not.toContain('infants')
    expect(out.outline).not.toContain('Guidelines for post-natal')
    // Everything that is not an unanswered question is untouched.
    expect(out.outline).toContain('## Common Questions About Starting a Family Wellness Journey')
    expect(out.outline).toContain("### Gathering Your Family's Physical History Safely\n- What to bring.")
  })

  it('take their section with them when it held nothing else, and leave a section that does', () => {
    const none = withoutUnansweredQuestions(OUTLINE, '**What does a chiropractor do exactly?**\n1. A fact. [Source: x]')
    expect(none.dropped).toEqual(QUESTIONS)
    expect(none.outline).not.toContain('Common Questions')
    expect(none.outline).toContain('## What Should You Expect From a Family Chiropractic Visit?')
    const mixed = withoutUnansweredQuestions('## A section\n- its own point\n### Is this answered anywhere?\n- no', '**Another question?**\n1. A fact.')
    expect(mixed.outline).toBe('## A section\n- its own point')
  })

  it('take nothing out where the fact step’s answer cannot be read, or where there are no question headings', () => {
    expect(withoutUnansweredQuestions(OUTLINE, 'No facts could be found for this step.')).toEqual({ outline: OUTLINE, dropped: [] })
    expect(withoutUnansweredQuestions(OUTLINE, '')).toEqual({ outline: OUTLINE, dropped: [] })
    expect(withoutUnansweredQuestions('## Only statements\n### A sub heading\n- x', FACTS).dropped).toEqual([])
  })
})

describe('the lines a few small steps get on top of their prompt', () => {
  it('tell the outline steps which English the readers use, and no other step', () => {
    expect([...OUTLINE_STEPS]).toEqual([1, 4])
    expect(stepNote(1, 'Australian English')).toBe(spellingNote('Australian English'))
    expect(stepNote(4, 'American English')).toContain('American English')
    expect(stepNote(9, 'Australian English')).toBeNull()
    expect(stepNote(1, '')).toBeNull()
    process.env.STEP_NOTES = '0'
    expect(stepNote(1, 'Australian English')).toBeNull()
  })

  it('tell the search description and the excerpt to stay plain', () => {
    expect([...SEARCH_TEXT_STEPS]).toEqual([13, 17])
    expect(stepNote(13, 'American English')).toBe(PLAIN_SEARCH_TEXT)
    expect(stepNote(17, '')).toBe(PLAIN_SEARCH_TEXT)
    expect(PLAIN_SEARCH_TEXT).toContain('No exclamation marks')
  })

  it('knows advertising copy when it sees it', () => {
    expect(soundsLikeAnAd('Transform your wellness routine! Learn how to set achievable family health goals. Read more!')).toEqual(['an exclamation mark', '"transform"', 'a "read more" call'])
    expect(soundsLikeAnAd("Transform your family's health goals this year with simple steps that stick. Discover the secrets to lasting wellness!")).toEqual(['an exclamation mark', '"transform"', '"discover"', '"secrets"'])
    expect(soundsLikeAnAd('How to set family health goals that last: what to watch for at home, what to fix first, and when to see a professional.')).toEqual([])
  })

  it('has the facts written in the readers’ spelling while the quote stays the source’s', () => {
    const told = extractionPrompt('A section', 'Chiropractor', 'SOURCE', 'A topic', null, 'Australian English')
    expect(told).toContain('Write each "fact" in Australian English spelling. The "quote" stays exactly as the source has it.')
    expect(extractionPrompt('A section', 'Chiropractor', 'SOURCE', 'A topic', null)).not.toContain('spelling')
  })
})
