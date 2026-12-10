import { describe, it, expect } from 'vitest'
import { keepPractitioner, resolveMove } from '../move'
import type { PractitionerChoice } from '../practitioner-choice'
import type { AgentAction } from '../tools'

type Book = Extract<AgentAction, { type: 'book_appointment' }>
const OLD = new Date('2026-12-10T16:00:00.000Z')
const OTHER = new Date('2026-12-11T17:00:00.000Z')
const book = (over: Partial<Book> = {}): Book => ({ type: 'book_appointment', name: 'Jane Doe', phone: '480-555-0142', slotStart: '2026-12-10T11:00:00-07:00', service: null, ...over })

describe('resolveMove', () => {
  it('pins a booking that states the booking it replaces', () => {
    const r = resolveMove(book({ replaces: '2026-12-10T09:00:00-07:00' }), { reply: 'Moved.', visitorSince: ['move it to 11'], movable: [OLD, OTHER] })
    expect(r.action?.replaces).toBe(OLD.toISOString())
  })
  it('accepts a start written in another form when there is one booking only', () => {
    const r = resolveMove(book({ replaces: 'Thursday 9:00 AM' }), { reply: 'Moved.', visitorSince: [], movable: [OLD] })
    expect(r.action?.replaces).toBe(OLD.toISOString())
  })
  it('does not make a stated move when the booking cannot be told apart or does not exist', () => {
    expect(resolveMove(book({ replaces: 'Thursday 9:00 AM' }), { reply: 'Moved.', visitorSince: [], movable: [OLD, OTHER] }).action).toBeNull()
    expect(resolveMove(book({ replaces: '2026-12-10T09:00:00-07:00' }), { reply: 'Moved.', visitorSince: [], movable: [] }).action).toBeNull()
  })
  it('reads a move from the reply when the field is missing', () => {
    const r = resolveMove(book(), { reply: "Of course, Jane. I'll move your appointment to 11:00 AM.", visitorSince: ['Yes'], movable: [OLD] })
    expect(r.action?.replaces).toBe(OLD.toISOString())
  })
  it('reads a move from what the visitor asked since the booking', () => {
    const r = resolveMove(book(), { reply: "You're booked for Thursday at 11:00 AM.", visitorSince: ['Actually, can you move it to 11:00 AM the same day?', 'Yes please'], movable: [OLD] })
    expect(r.action?.replaces).toBe(OLD.toISOString())
  })
  it('leaves a second appointment beside the first alone', () => {
    const r = resolveMove(book({ slotStart: '2026-12-11T10:00:00-07:00' }), { reply: "You're booked for Friday at 10:00 AM as well.", visitorSince: ['Please also book me a second visit on Friday at 10:00 AM.'], movable: [OLD] })
    expect(r.action).toBeTruthy()
    expect(r.action?.replaces).toBeUndefined()
  })
  it('leaves a first booking alone', () => {
    const r = resolveMove(book(), { reply: "You're booked.", visitorSince: ['Can we change the time to 11?'], movable: [] })
    expect(r.action?.replaces).toBeUndefined()
  })
  it('does not make a move when it is not said which of two bookings moves', () => {
    expect(resolveMove(book(), { reply: "I've moved your appointment to 11:00 AM.", visitorSince: ['move it to 11'], movable: [OLD, OTHER] }).action).toBeNull()
  })
  it('reads Spanish', () => {
    const r = resolveMove(book(), { reply: 'Queda reservado para las 11:00.', visitorSince: ['¿Puede cambiarla a las 11?'], movable: [OLD] })
    expect(r.action?.replaces).toBe(OLD.toISOString())
  })
})

describe('keepPractitioner: a moved booking stays with its practitioner', () => {
  const ELEVEN = '2026-12-10T11:00:00-07:00'
  const who: PractitionerChoice = {
    members: [
      { key: 'dr_simon', name: 'Dr. Andrew Simon', aliases: [], pool: 'chiropractic-visit' },
      { key: 'dr_ruiz', name: 'Dr. Elena Ruiz', aliases: [], pool: 'chiropractic-visit' },
    ],
    free: { dr_simon: [Date.parse(ELEVEN)], dr_ruiz: [Date.parse(ELEVEN), Date.parse('2026-12-10T12:00:00-07:00')] },
    timezone: 'America/Phoenix',
  }
  const move = (over: Partial<Book> = {}) => book({ slotStart: ELEVEN, service: 'chiropractic-visit', replaces: OLD.toISOString(), ...over })
  it('goes to the calendar of the practitioner who had the old booking, when free at the new time', () => {
    expect(keepPractitioner(move(), 'Dr. Andrew Simon', who)).toMatchObject({ service: 'dr_simon', practitioner: 'Dr. Andrew Simon', keptPractitioner: true })
  })
  it('is left to the practice rule when that practitioner is not free then', () => {
    expect(keepPractitioner(move({ slotStart: '2026-12-10T12:00:00-07:00' }), 'Dr. Andrew Simon', who)).toMatchObject({ service: 'chiropractic-visit' })
  })
  it('does not touch a booking that is not a move, one with a practitioner chosen for the new time, or one whose old practitioner is unknown', () => {
    expect(keepPractitioner(move({ replaces: undefined }), 'Dr. Andrew Simon', who).service).toBe('chiropractic-visit')
    expect(keepPractitioner(move({ service: 'dr_ruiz' }), 'Dr. Andrew Simon', who).service).toBe('dr_ruiz')
    expect(keepPractitioner(move(), null, who).service).toBe('chiropractic-visit')
  })
})

describe('a second booking nobody asked for', () => {
  const NINE_THIRTY = book({ slotStart: '2026-12-10T09:30:00-07:00' })
  it('is not made when the visitor has only confirmed something since the booking', () => {
    const r = resolveMove(NINE_THIRTY, { reply: 'Wonderful, Jane. Let me get that booking locked in.', visitorSince: ['Yes, that is right.'], movable: [OLD], namesTimeOrDay: false })
    expect(r).toMatchObject({ action: null, repeat: true })
  })
  it('is made when the visitor named a time or a day, or asked for another appointment', () => {
    expect(resolveMove(NINE_THIRTY, { reply: 'Booked.', visitorSince: ['And Friday at 10:00 AM please.'], movable: [OLD], namesTimeOrDay: true }).action).toBeTruthy()
    expect(resolveMove(NINE_THIRTY, { reply: 'Booked.', visitorSince: ['I need a follow-up as well.', 'Yes.'], movable: [OLD], namesTimeOrDay: false }).action).toBeTruthy()
  })
  it('does not concern a first booking, or a move', () => {
    expect(resolveMove(NINE_THIRTY, { reply: 'Booked.', visitorSince: ['Yes.'], movable: [], namesTimeOrDay: false }).action).toBeTruthy()
    expect(resolveMove(NINE_THIRTY, { reply: "I've moved your appointment to 9:30 AM.", visitorSince: ['Yes.'], movable: [OLD], namesTimeOrDay: false }).action?.replaces).toBe(OLD.toISOString())
  })
})
