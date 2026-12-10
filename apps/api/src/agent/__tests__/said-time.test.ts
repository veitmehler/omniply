import { describe, it, expect } from 'vitest'
import { bookedTimeAsSaid } from '../said-time'
import type { AgentAction } from '../tools'

type Book = Extract<AgentAction, { type: 'book_appointment' }>
const TZ = 'America/Phoenix'
const at = (hm: string, day = '2026-12-11') => `${day}T${hm}:00-07:00`
const OFFERED = [at('09:00'), at('14:00'), at('16:00'), at('17:30'), at('16:00', '2026-12-14')]
const book = (hm: string): Book => ({ type: 'book_appointment', name: 'Jane Doe', phone: '480-555-0142', slotStart: at(hm), service: null })
const run = (hm: string, reply: string) => bookedTimeAsSaid(book(hm), reply, OFFERED, TZ)

describe('the time booked is the time the reply names', () => {
  it('leaves a booking alone when the reply names its time', () => {
    expect(run('16:00', "You're booked for Friday, December 11 at 4:00 PM.")).toMatchObject({ corrected: false, action: { slotStart: at('16:00') } })
    expect(run('16:00', 'I have moved your appointment from 9:00 AM to 4:00 PM.')).toMatchObject({ corrected: false })
    expect(run('16:00', 'You are booked for Friday, December eleventh at four P M.')).toMatchObject({ corrected: false })
    expect(run('16:00', 'Booking your visit for tomorrow at 4 now.')).toMatchObject({ corrected: false })
  })
  it('books the time the reply names when another listed time was attached', () => {
    // The suite's case: said 4:00 PM, attached 2:00 PM.
    const r = run('14:00', 'Thanks, Jane. Booking your chiropractic visit with us for tomorrow, Friday, December 11 at 4:00 PM now.')
    expect(r).toMatchObject({ corrected: true, action: { slotStart: at('16:00') } })
  })
  it('does not make a booking for a time the reply names when that time is not on offer that day', () => {
    expect(run('14:00', "You're booked for Friday at 3:00 PM.").action).toBeNull()
  })
  it('leaves a reply alone that names no time, or a time that is not about the booking', () => {
    expect(run('14:00', "You're all set, Jane. The team will see you on Friday.")).toMatchObject({ corrected: false, action: { slotStart: at('14:00') } })
    expect(run('14:00', "You're all set for Friday, Jane. We close at 5:30 PM on Fridays.")).toMatchObject({ corrected: false, action: { slotStart: at('14:00') } })
  })
  it('reads a time after "Dr." in the same sentence', () => {
    expect(run('14:00', "You're booked with Dr. Elena Ruiz on Friday at 4:00 PM.")).toMatchObject({ corrected: true, action: { slotStart: at('16:00') } })
  })
  it('keeps to the day of the attached time', () => {
    // 4:00 PM is on offer on Friday and on Monday: the attached time was Friday's.
    expect(run('09:00', "You're booked for 4:00 PM.")).toMatchObject({ corrected: true, action: { slotStart: at('16:00') } })
  })
})
