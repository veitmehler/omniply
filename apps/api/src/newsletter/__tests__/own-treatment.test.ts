import { describe, it, expect } from 'vitest'
import { ownTreatmentOf, withoutFactBehind, withoutOwnTreatment } from '../own-treatment'

// From the issue a client's assistant reviewed on 2026-12-28 ("Setting health goals for 2027").
const RESEARCH = `- In children and adolescents, regular physical activity promotes bone health and improves motor and cognitive development.
- Spinal manipulation is a nondrug approach that can lead to improvements in both pain and daily function for people with low-back pain.
- Children under five years of age must spend less time sitting watching screens and have more time for active play if they are to grow up healthy.
- Families can build movement into the day by replacing television time after dinner with taking walks or playing active games together.`

describe('a fact that speaks for the profession’s own treatment', () => {
  it('is kept from the small sections of an issue on another subject', () => {
    const out = withoutOwnTreatment(RESEARCH, 'Chiropractor', 'Setting health goals for 2027 Embracing a proactive approach to wellness')
    expect(out.left).toEqual(['Spinal manipulation is a nondrug approach that can lead to improvements in both pain and daily function for people with low-back pain.'])
    expect(out.research.split('\n')).toHaveLength(3)
    expect(out.research).not.toContain('manipulation')
  })

  it('stays where the issue is about that treatment', () => {
    expect(withoutOwnTreatment(RESEARCH, 'Chiropractor', 'What a chiropractic adjustment does').left).toEqual([])
    expect(withoutOwnTreatment(RESEARCH, 'Chiropractic', 'Spinal manipulation and low-back pain').research).toBe(RESEARCH)
  })

  it('is only looked for in professions we hold the words of, and not in ordinary words', () => {
    expect(ownTreatmentOf('Wellness and recovery center')).toBeNull()
    expect(withoutOwnTreatment(RESEARCH, 'Wellness and recovery center', 'Goals').research).toBe(RESEARCH)
    expect(withoutOwnTreatment(RESEARCH, null, 'Goals').research).toBe(RESEARCH)
    const plain = '- A small adjustment to your desk height eases the neck.\n- Massage of the calf after a run feels good.\n- A physical therapist may suggest exercises.'
    expect(withoutOwnTreatment(plain, 'Chiropractor', 'Goals').left).toEqual([])
    expect(withoutOwnTreatment(plain, 'Physiotherapy', 'Goals').left).toEqual(['A physical therapist may suggest exercises.'])
  })

  it('leaves headings and notes between the facts where they are', () => {
    const parts = "ON THIS WEEK'S TOPIC (build on these):\n- A chiropractic adjustment can ease low-back pain.\n- Walking helps.\n\n(a note)"
    expect(withoutOwnTreatment(parts, 'Chiropractor', 'Goals').research).toBe("ON THIS WEEK'S TOPIC (build on these):\n- Walking helps.\n\n(a note)")
  })
})

describe('the fact the trivia rests on', () => {
  const ANSWER = 'Under five years of age. Children under five must spend less time sitting watching screens and have more time for active play if they are to grow up healthy. Swapping some screen time for play is a simple place to start.'

  it('is kept from the tips, so that no tip gives the answer away', () => {
    const out = withoutFactBehind(RESEARCH, ANSWER)
    expect(out.left).toContain('Children under five years of age')
    expect(out.research.split('\n')).toHaveLength(3)
    expect(out.research).not.toContain('under five')
  })

  it('takes nothing out where no fact is that close, or where there is no trivia', () => {
    expect(withoutFactBehind(RESEARCH, 'Seven. The neck has seven bones.')).toEqual({ research: RESEARCH, left: null })
    expect(withoutFactBehind(RESEARCH, null)).toEqual({ research: RESEARCH, left: null })
    expect(withoutFactBehind(RESEARCH, '')).toEqual({ research: RESEARCH, left: null })
  })
})
