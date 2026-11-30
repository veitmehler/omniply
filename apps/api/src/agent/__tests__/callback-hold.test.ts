/**
 * When a callback request reaches the front desk (2026-11-30, option C): the number is enough, the name is
 * waited for briefly, and the front desk gets one notification.
 */
import { describe, it, expect } from 'vitest'
import { CALLBACK_HOLD_SECONDS, callbackRowOf, decideCallback, missedCallbackPhone } from '../callback-hold'
import { validateAction } from '../tools'

const told = (phone: string, preferredTime: string | null = null) => ({ phone, preferredTime, notified: true })
const waiting = (phone: string) => ({ phone, preferredTime: null, notified: false })

describe('decideCallback', () => {
  it('a name is known: the front desk is told at once', () => {
    expect(decideCallback({ current: { phone: '809 555 0101', preferredTime: null }, priors: [], hasName: true })).toEqual({ kind: 'notify', updated: false })
  })
  it('a number and no name anywhere: the number is saved and the notification waits', () => {
    expect(decideCallback({ current: { phone: '809 555 0101', preferredTime: null }, priors: [], hasName: false })).toEqual({ kind: 'hold' })
    expect(CALLBACK_HOLD_SECONDS).toBe(120)
  })
  it('the name arrives during the hold: told now, once, and not as an update', () => {
    expect(decideCallback({ current: { phone: '809 555 0101', preferredTime: null }, priors: [waiting('8095550101')], hasName: true })).toEqual({ kind: 'notify', updated: false })
  })
  it('still no name on a second nameless request during the hold: keeps waiting', () => {
    expect(decideCallback({ current: { phone: '809 555 0101', preferredTime: null }, priors: [waiting('8095550101')], hasName: false })).toEqual({ kind: 'hold' })
  })
  it('the name arrives after the notification went out: added quietly', () => {
    expect(decideCallback({ current: { phone: '+1 809 555 0101', preferredTime: null }, priors: [told('8095550101')], hasName: true })).toEqual({ kind: 'quiet' })
  })
  it('the number changes after the notification: the front desk is told again', () => {
    expect(decideCallback({ current: { phone: '809 555 0199', preferredTime: null }, priors: [told('8095550101')], hasName: true })).toEqual({ kind: 'notify', updated: true })
  })
  it('the time to call changes after the notification: told again; the same time said again: quiet', () => {
    expect(decideCallback({ current: { phone: '8095550101', preferredTime: 'after 3 pm' }, priors: [told('8095550101', 'tomorrow morning')], hasName: true })).toEqual({ kind: 'notify', updated: true })
    expect(decideCallback({ current: { phone: '8095550101', preferredTime: 'Tomorrow morning' }, priors: [told('8095550101', 'tomorrow morning')], hasName: true })).toEqual({ kind: 'quiet' })
  })
})

describe('callbackRowOf', () => {
  it('a request stored before this rule existed counts as notified', () => {
    expect(callbackRowOf({ type: 'request_callback', name: 'Dana', phone: '0411 999 000' }).notified).toBe(true)
  })
  it('a held request is waiting until it is stamped', () => {
    expect(callbackRowOf({ type: 'request_callback', name: '', phone: '809 555 0101', held: true, notified: false }).notified).toBe(false)
    expect(callbackRowOf({ type: 'request_callback', name: '', phone: '809 555 0101', held: false, notified: true }).notified).toBe(true)
  })
})

describe('request_callback is valid on a number alone', () => {
  const ctx = { guideSlugs: [] } as never
  it('accepts an empty name', () => {
    expect(validateAction({ type: 'request_callback', name: '', phone: '809 555 0101', reason: 'wants a call tomorrow morning', preferredTime: 'tomorrow morning' }, ctx)).toEqual({
      type: 'request_callback', name: '', phone: '809 555 0101', reason: 'wants a call tomorrow morning', preferredTime: 'tomorrow morning',
    })
  })
  it('still refuses a request without a callable number', () => {
    expect(validateAction({ type: 'request_callback', name: 'Bricelis', phone: '12', reason: '' }, ctx)).toBeNull()
  })
})

describe('missedCallbackPhone: the chat agreed a callback and nothing was filed', () => {
  it('finds the number in the chat that lost a callback on 2026-11-23', () => {
    expect(
      missedCallbackPhone([
        { role: 'visitor', content: 'me pueden llamar mañana en la mañana?' },
        { role: 'assistant', content: 'Claro, el equipo te puede llamar mañana por la mañana. ¿A qué número te llamamos?' },
        { role: 'visitor', content: '809 555 0101' },
        { role: 'assistant', content: 'Perfecto, ya tengo tu número. ¿Me das tu nombre completo para que el equipo sepa a quién llamar?' },
      ]),
    ).toBe('809 555 0101')
  })
  it('nothing when a callback or a handoff was filed', () => {
    const base = [
      { role: 'visitor', content: 'call me on 0411 999 000' },
      { role: 'assistant', content: 'The team will call you back shortly.', action: { type: 'request_callback', name: '', phone: '0411 999 000' } },
    ]
    expect(missedCallbackPhone(base)).toBeNull()
    expect(missedCallbackPhone([{ role: 'visitor', content: '0411 999 000' }, { role: 'assistant', content: 'A team member will call you back.', action: { type: 'request_human' } }])).toBeNull()
  })
  it('nothing when the assistant never spoke of calling back, or no number was typed', () => {
    expect(missedCallbackPhone([{ role: 'visitor', content: 'my order number is 20261123 4455' }, { role: 'assistant', content: 'Thanks, here is the booking link.' }])).toBeNull()
    expect(missedCallbackPhone([{ role: 'visitor', content: 'can someone call me?' }, { role: 'assistant', content: 'Of course, the team can call you back. What is the best number?' }])).toBeNull()
  })
  it('a number the assistant printed is not the visitor\'s', () => {
    expect(missedCallbackPhone([{ role: 'visitor', content: 'ok thanks' }, { role: 'assistant', content: 'We can call you back, or reach us on 809 348 4444.' }])).toBeNull()
  })
})
