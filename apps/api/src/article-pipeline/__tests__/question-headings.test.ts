import { describe, it, expect, afterEach } from 'vitest'
import { answeredQuestions, outlineQuestions, questionLine, withoutUnansweredQuestions } from '../question-headings'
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

  // The outline's second step often rewrites the section as bolded lines under the heading (test article of
  // 2026-12-28, where the first version of this rule saw no question at all).
  const BULLETS = `## 5. What should you do when your family fitness routine breaks down?
### Building flexibility into your weekly physical routine
- a point

## 6. Real questions from parents about family health and chiropractic care

* **At what age can children start seeing a chiropractor for health and sports optimisation?**
  Explanation of paediatric chiropractic care for newborns, toddlers, and growing children.

* **How does chiropractic care help young athletes improve their performance?**
  Detailed breakdown of how optimal spinal alignment improves recovery speed.

1. **How often should a family undergo a physical health and posture assessment?**
   Guidance on frequency.`

  it('are found where they are written as bolded lines under the section, with a bullet or a number', () => {
    expect(outlineQuestions(BULLETS)).toEqual(['At what age can children start seeing a chiropractor for health and sports optimisation?', 'How does chiropractic care help young athletes improve their performance?', 'How often should a family undergo a physical health and posture assessment?'])
    expect(questionLine('* **A bold point that is no question**')).toBeNull()
    expect(questionLine('- a plain bullet ending in a question mark?')).toBeNull()
    expect(questionLine('**Q1: Is a bare bolded question found as well?**')).toBe('Is a bare bolded question found as well?')
    expect(researchUnitsFor(7, new Map([[6, ''], [4, BULLETS]]))).toHaveLength(3)
  })

  it('are taken out in that form too, each with the lines under it', () => {
    const out = withoutUnansweredQuestions(BULLETS, '**How does chiropractic care help young athletes improve their performance?**\n1. A fact. [Source: x]')
    expect(out.dropped).toEqual(['At what age can children start seeing a chiropractor for health and sports optimisation?', 'How often should a family undergo a physical health and posture assessment?'])
    expect(out.outline).toContain('* **How does chiropractic care help young athletes improve their performance?**\n  Detailed breakdown of how optimal spinal alignment improves recovery speed.')
    expect(out.outline).not.toContain('newborns')
    expect(out.outline).not.toContain('Guidance on frequency')
    expect(out.outline).toContain('### Building flexibility into your weekly physical routine\n- a point')
    // All of them gone: the section goes, the one before it stays whole.
    const none = withoutUnansweredQuestions(BULLETS, '**Something else entirely?**\n1. A fact.')
    expect(none.dropped).toHaveLength(3)
    expect(none.outline).not.toContain('Real questions from parents')
    expect(none.outline).toContain('## 5. What should you do when your family fitness routine breaks down?')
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
