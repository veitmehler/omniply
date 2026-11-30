/**
 * The writer is told what the practice offers, and never a price (Veit, 2026-11-30: "NEVER mention pricing!!").
 */
import { describe, it, expect } from 'vitest'
import { lineWithoutPrices, NO_SERVICE_NOTES, practiceServicesFor, withoutPrices } from '../practice-services'
import { serpGeoFor } from '../faq-oxylabs'

const MONEY = /[$€£]\s?\d|\b\d[\d.,]*\s?(?:dollars|pesos|euros|usd|dop|aud)\b/i

describe('lineWithoutPrices', () => {
  it('keeps the service and drops its price list', () => {
    expect(lineWithoutPrices('- Hyperbaric Oxygen (HBOT): $70 per session, members $50')).toBe('- Hyperbaric Oxygen (HBOT)')
  })
  it('keeps how a service runs, clock times included', () => {
    expect(lineWithoutPrices('- Acupuncture (60-minute session, Saturdays 10:00 to 15:00, with Dennis Ripoll): $95, members $80 or 4 W Points plus $40')).toBe(
      '- Acupuncture (60-minute session, Saturdays 10:00 to 15:00, with Dennis Ripoll)',
    )
  })
  it('keeps a line that has no money in it, durations and all', () => {
    const l = '- HBOT: a short intake is required before the first session. Allow about 90 minutes (10 min compression, about 60 min at pressure, 10 min decompression).'
    expect(lineWithoutPrices(l)).toBe(l)
  })
  it('drops a line that is only about what something costs or how it is sold', () => {
    expect(lineWithoutPrices('HBOT 10-Pack $500 (members get PEMF included)')).toBeNull()
    expect(lineWithoutPrices('Same rates for lymphatic drainage massage, physiotherapy and osteopathy sessions')).toBeNull()
    expect(lineWithoutPrices('Membership: 120 dollars a month, includes 6 W Points')).toBeNull()
    expect(lineWithoutPrices('First visit is free of charge')).toBeNull()
  })
  it('drops a line written for the chat assistant', () => {
    expect(lineWithoutPrices('- Specific peptide compounds, doses and protocols are consultation-only topics, never chat answers.')).toBeNull()
    expect(lineWithoutPrices('NOTES FOR ANSWERS:')).toBeNull()
  })
})

describe('withoutPrices: no money amount ever reaches the writer', () => {
  const sheet = [
    'SERVICES AND PRICES',
    '- Hyperbaric Oxygen (HBOT): $70 per session, members $50',
    '- PEMF therapy: US$40, RD$2,400 for residents',
    '- Day Pass (up to 4 hours in the center): $100',
    '- Sports Massage 60 min, 95 dollars',
    'HBOT 10-Pack $500 (members get PEMF included)',
    '- KAATSU (guided blood-flow-restriction training, 30 min): 60 USD',
    'PUBLISHED GUIDANCE',
    '- PEMF: tell the team before the session about pregnancy or an implanted electronic device.',
  ].join('\n')
  it('removes every amount and keeps the services', () => {
    const out = withoutPrices(sheet)
    expect(MONEY.test(out)).toBe(false)
    for (const kept of ['Hyperbaric Oxygen (HBOT)', 'PEMF therapy', 'Day Pass (up to 4 hours in the center)', 'Sports Massage 60 min', 'KAATSU (guided blood-flow-restriction training, 30 min)', 'tell the team before the session']) expect(out).toContain(kept)
    expect(out).not.toMatch(/10-Pack|members/)
  })
  it('gives the writer a plain line when there are no notes', () => {
    expect(practiceServicesFor('')).toBe(NO_SERVICE_NOTES)
    expect(practiceServicesFor(null)).toBe(NO_SERVICE_NOTES)
    expect(practiceServicesFor('Everything is $50')).toBe(NO_SERVICE_NOTES)
  })
})

describe('research searches where the practice\'s readers are', () => {
  it('an Australian practice searches Google Australia', () => {
    expect(serpGeoFor('Australia, Queensland')).toEqual({ geo: 'Australia', domain: 'com.au' })
  })
  it('a US practice, and one in a country where English is not the first language, search Google US', () => {
    expect(serpGeoFor('Miami, FL, United States')).toEqual({ geo: 'United States', domain: 'com' })
    expect(serpGeoFor('Plaza Mariposa, Kite Beach, Cabarete, Dominican Republic')).toEqual({ geo: 'United States', domain: 'com' })
  })
})
