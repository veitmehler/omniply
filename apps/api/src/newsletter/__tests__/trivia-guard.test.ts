import { describe, it, expect } from 'vitest'
import { researchNobodyTells, shareTold, tells, triviaFact, withoutSpoilers } from '../trivia-guard'

// From the second test issue of 2026-12-28: the first 'Did You Know?' item stated the fact the trivia asked for.
const RESEARCH = `- Healthy kidneys filter about half a cup of blood every minute to remove wastes and extra water.
- Drinking lots of liquids helps to prevent or relieve kidney infections.
- Mindful eating encourages you to pay attention to your food moment by moment without judging yourself.
- Children under five years of age must spend less time sitting watching screens and have more time for active play if they are to grow up healthy.`
const ANSWER = "Half a cup. Healthy kidneys filter about half a cup of blood every minute to remove wastes and extra water. It's a good reason to keep a glass of water handy after a big meal."
const KIDNEYS = 'Healthy kidneys filter about half a cup of blood every minute to remove wastes and extra water.'

describe('the fact a trivia rests on', () => {
  it('is the line of research its answer states', () => {
    expect(triviaFact(RESEARCH, ANSWER)).toBe(KIDNEYS)
    expect(triviaFact(RESEARCH, 'Under five years of age. Children under five must spend less time sitting watching screens and have more time for active play if they are to grow up healthy.')).toContain('Children under five years of age')
  })

  it('is the answer itself, without its closing remark, where no line of research is that close', () => {
    expect(triviaFact(RESEARCH, 'Seven. The human neck has seven bones, the same number a giraffe has. Worth remembering next time you look up.')).toBe('Seven. The human neck has seven bones, the same number a giraffe has.')
    expect(triviaFact(RESEARCH, null)).toBeNull()
    expect(triviaFact(RESEARCH, '  ')).toBeNull()
  })
})

describe('what gives a trivia away', () => {
  it('is an item that states its fact, in whatever words are added around it', () => {
    const facts = [
      'Healthy kidneys filter about half a cup of blood every minute to remove wastes and extra water. They are working quietly in the background all day, including today.',
      'Drinking lots of liquids helps to prevent or relieve kidney infections. A jug of water on the table is an easy habit to start.',
      'Mindful eating encourages you to pay attention to your food moment by moment without judging yourself.',
    ]
    const out = withoutSpoilers(facts, KIDNEYS)
    expect(out.out).toEqual([facts[0]])
    expect(out.kept).toEqual([facts[1], facts[2]])
    // The tip that named the answer of the first test issue.
    expect(tells('Plan a few gaps for your under-fives to run around with no rules, then cut one stretch of sitting in front of a screen to make room.', 'Children under five years of age must spend less time sitting watching screens and have more time for active play if they are to grow up healthy.')).toBe(false)
    expect(tells('Children under five should sit less in front of screens and have more time for active play to grow up healthy.', 'Children under five years of age must spend less time sitting watching screens and have more time for active play if they are to grow up healthy.')).toBe(true)
  })

  it('is not a text on the same subject that does not state the fact', () => {
    expect(tells('Put a full glass of water beside your first cup of tea or coffee today, and drink it as you go.', KIDNEYS)).toBe(false)
    expect(tells('Your kidneys work all day. Keep water close.', KIDNEYS)).toBe(false)
    expect(shareTold('anything', 'Too short.')).toBe(0)
    expect(withoutSpoilers(['a', 'b'], null)).toEqual({ kept: ['a', 'b'], out: [] })
  })
})

describe('the research a second trivia is written from', () => {
  it('holds only facts that no text of the issue states and that no item uses', () => {
    const letter = '<p>Here is something I tell families: mindful eating encourages you to pay attention to your food moment by moment without judging yourself.</p>'
    const free = researchNobodyTells(RESEARCH, [letter], ['Drinking lots of liquids helps to prevent or relieve kidney infections. A jug of water on the table is an easy habit to start.'])
    expect(free.split('\n')).toEqual(['- Healthy kidneys filter about half a cup of blood every minute to remove wastes and extra water.', '- Children under five years of age must spend less time sitting watching screens and have more time for active play if they are to grow up healthy.'])
    expect(researchNobodyTells("ON THIS WEEK'S TOPIC (build on these):\n- A fact with enough words to be judged properly here.", [], ['A fact with enough words to be judged properly here.'])).toBe("ON THIS WEEK'S TOPIC (build on these):")
  })
})
