/**
 * Two repairs made in code when a finished article becomes a page (2026-12-01): the reader's own unit only, and
 * keyword phrases written with the hyphens the language needs.
 */
import { describe, it, expect } from 'vitest'
import { localUnitsOnly, withLocalUnits } from '../units'
import { keywordGrammar, keywordPhrases } from '../keyword-grammar'

describe('research converts a temperature whatever sign the source used', () => {
  it('reads the ordinal sign of the CDC page as a degree sign, across a range', () => {
    expect(withLocalUnits('A comfortable room temperature for sleeping is typically between 65º to 68º F.', 'metric')).toBe('A comfortable room temperature for sleeping is typically between 65° to 68° F (about 18 to 20 °C).')
  })
  it('still converts the ordinary forms', () => {
    expect(withLocalUnits('lifting 10 lb or more', 'metric')).toBe('lifting 10 lb (about 4.5 kg) or more')
    expect(withLocalUnits('walking 5 km a day', 'imperial')).toBe('walking 5 km (about 3.1 miles) a day')
  })
})

describe('the article keeps only the reader\'s own unit', () => {
  it('repairs the sentence that reached a production article', () => {
    expect(localUnitsOnly('<p>A comfortable sleeping temperature is typically 65º to 68º F (about 18 to 20°C).</p>', 'metric')).toBe('<p>A comfortable sleeping temperature is typically about 18 to 20°C.</p>')
  })
  it('handles single figures, ranges and both directions', () => {
    expect(localUnitsOnly('lifting 10 lb (about 4.5 kg) or more', 'metric')).toBe('lifting about 4.5 kg or more')
    expect(localUnitsOnly('around 65°F (about 18 °C) to 68° F (about 20 °C) at night', 'metric')).toBe('around about 18 °C to about 20 °C at night')
    expect(localUnitsOnly('a walk of 5 km (about 3.1 miles) a day', 'imperial')).toBe('a walk of about 3.1 miles a day')
    expect(localUnitsOnly('5 to 12 lb (about 2.3 to 5.4 kg) of load', 'metric')).toBe('about 2.3 to 5.4 kg of load')
  })
  it('leaves alone a measurement without a bracket, a bracket in the other system and other brackets', () => {
    for (const t of ['Keep the room at 65°F at night.', 'a walk of 5 km (about 3.1 miles) a day', 'It takes 30 minutes (about half an hour).', 'in 12 weeks (about three months)'])
      expect(localUnitsOnly(t, 'metric')).toBe(t)
  })
})

describe('keywords are written the way the language is written', () => {
  const kws = keywordPhrases('off season training, wind down routine; best wind down routine for adults', 'how to wind down\nkaatsu training')
  it('reads phrases of three words or more out of the stored lists', () => {
    expect(kws).toEqual(['off season training', 'wind down routine', 'best wind down routine for adults', 'how to wind down'])
  })
  it('gives a compound its hyphen inside an exact keyword occurrence, in text and in headings', () => {
    const html = '<h2>What Does Off Season Training Do?</h2><p>Your wind-down matters. A wind down routine helps, and off season training becomes easier.</p>'
    const r = keywordGrammar(html, kws)
    expect(r.html).toBe('<h2>What Does Off-Season Training Do?</h2><p>Your wind-down matters. A wind-down routine helps, and off-season training becomes easier.</p>')
    expect(r.fixed).toHaveLength(3)
  })
  it('never touches the same words outside a keyword phrase, or a keyword that ends on them', () => {
    const html = '<p>Give yourself time to wind down. In the off season you rest. Here is how to wind down.</p>'
    expect(keywordGrammar(html, kws).html).toBe(html)
  })
  it('uses a compound the article itself hyphenates, and leaves markup and addresses alone', () => {
    const html = '<p>Blood-flow restriction is one method. <a href="https://example.org/blood flow restriction training">blood flow restriction training</a> works.</p>'
    const r = keywordGrammar(html, ['blood flow restriction training'])
    expect(r.html).toBe('<p>Blood-flow restriction is one method. <a href="https://example.org/blood flow restriction training">blood-flow restriction training</a> works.</p>')
  })
  it('does nothing without keywords or without a compound', () => {
    expect(keywordGrammar('<p>off season training</p>', []).html).toBe('<p>off season training</p>')
    expect(keywordGrammar('<p>sports massage for runners</p>', ['sports massage for runners']).fixed).toHaveLength(0)
  })
})
