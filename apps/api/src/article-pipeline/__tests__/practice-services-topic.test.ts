/**
 * A service the article is not about reaches the writer without its screening list, house rules and hours
 * (2026-12-03, after the read of the third production versions).
 */
import { describe, it, expect } from 'vitest'
import { forThisArticle, isAbout, practiceServicesFor, SCREENING_NOTE } from '../practice-services'

const SHEET = [
  'SERVICES:',
  '- Hyperbaric Oxygen (HBOT): $90, members $75',
  '- PEMF therapy (15-minute session): $30',
  '- Acupuncture (60-minute session, Saturdays 10:00 to 15:00, with Dennis Ripoll): $95',
  'PUBLISHED GUIDANCE:',
  '- HBOT: a short intake and screening is required before the first session. Allow about 90 minutes; sessions run 10:00 to 17:30. HBOT is not appropriate for everyone; an untreated pneumothorax is a major contraindication. No prohibited electronics, lighters, oils or petroleum products in the chamber; follow staff instructions. It is a screened recovery session, not hospital-grade hyperbaric medical treatment.',
  '- PEMF: tell the team before the session about pregnancy, epilepsy, implanted electronic devices (pacemaker, insulin pump) or a known blood clot.',
  '- OligoScan results and what they might mean: consultation-only.',
].join('\n')

describe('service notes for one article', () => {
  it('knows a service by the head of its line and by its name in the list', () => {
    expect(isAbout(['HBOT', 'Hyperbaric Oxygen'], 'What to expect in a hyperbaric oxygen session')).toBe(true)
    expect(isAbout(['PEMF'], 'Winter base building for the off-season')).toBe(false)
    expect(isAbout(['PEMF'], 'What a PEMF session feels like')).toBe(true)
  })
  it('gives an article on another subject the short form: no list, no house rules, no hours, no price', () => {
    const t = practiceServicesFor(SHEET, 'Winter Base Building: Supporting Your Off-Season Training')
    expect(t).not.toMatch(/pneumothorax|lighters|petroleum|follow staff|10:00|17:30|Saturdays|pacemaker|blood clot|\$\d/)
    expect(t).toContain('- HBOT: a short intake and screening is required before the first session. Allow about 90 minutes. It is a screened recovery session, not hospital-grade hyperbaric medical treatment.')
    expect(t).toContain(`- PEMF: ${SCREENING_NOTE}`)
    expect(t).toContain('- Acupuncture (60-minute session, with Dennis Ripoll)')
    expect(t).toContain('- OligoScan results and what they might mean: consultation-only.')
    // The note is not added where the kept text already speaks of the screening.
    expect(t.match(new RegExp(SCREENING_NOTE.slice(0, 30), 'g'))).toHaveLength(1)
  })
  it('gives the article about a service every line of that service, and only of that one', () => {
    const hbot = practiceServicesFor(SHEET, 'Your first hyperbaric oxygen session')
    expect(hbot).toContain('an untreated pneumothorax is a major contraindication')
    expect(hbot).toContain('lighters')
    expect(hbot).toContain(`- PEMF: ${SCREENING_NOTE}`)
    const pemf = practiceServicesFor(SHEET, 'What a PEMF Session Actually Feels Like')
    expect(pemf).toContain('pacemaker')
    expect(pemf).not.toContain('pneumothorax')
  })
  it('changes nothing when no topic is given, and never touches a line without a colon or a flagged sentence', () => {
    expect(practiceServicesFor(SHEET)).toContain('pneumothorax')
    expect(forThisArticle('- Day Pass (up to 4 hours in the center)\nLOCATION: Kite Beach, Cabarete.\n- Ice Bath: cold water, three minutes at most.', 'sleep')).toBe('- Day Pass (up to 4 hours in the center)\nLOCATION: Kite Beach, Cabarete.\n- Ice Bath: cold water, three minutes at most.')
  })
})
