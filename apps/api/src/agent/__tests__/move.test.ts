import { describe, it, expect } from 'vitest'
import { resolveMove } from '../move'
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
