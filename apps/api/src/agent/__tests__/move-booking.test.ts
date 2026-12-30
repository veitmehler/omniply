import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * Moving a booking of this conversation (agent/move.ts): the new time is booked FIRST, the booking's record then
 * points at the new appointment, and only then the old appointment is removed from the calendar. When the removal
 * fails the new booking stands, we are alerted, and the note for the practice says the old one is still there.
 * Also: a booking pinned to a team member of a shared calendar (agent/practitioner-choice.ts) is assigned to them.
 */
const h = vi.hoisted(() => ({
  steps: [] as string[],
  marks: [] as string[],
  bookFails: false,
  notes: [] as string[],
  alerts: [] as string[],
  appts: [] as Array<{ id: string; ghlEventId: string; startTime: Date }>,
  cancelFails: false,
  memberFree: [] as string[],
  oldAssignee: null as string | null,
  n: 0,
}))

vi.mock('@omniply/shared', () => ({
  prisma: {
    agentConversation: { findUnique: async () => ({ id: 'c1', channel: 'web', ghlContactId: 'contact1' }), update: async () => ({}) },
    agentMessage: { findMany: async () => [], findFirst: async () => null, findUnique: async () => null, update: async () => ({}) },
    agentAppointment: {
      findFirst: async ({ where }: { where: { startTime?: Date } }) => {
        const a = h.appts.find((x) => !where.startTime || x.startTime.getTime() === where.startTime.getTime())
        return a ? { ...a } : null
      },
      create: async ({ data }: { data: { ghlEventId: string; startTime: Date } }) => {
        h.appts.push({ id: `appt${h.appts.length + 1}`, ghlEventId: data.ghlEventId, startTime: data.startTime })
        return {}
      },
      update: async ({ where, data }: { where: { id: string }; data: { ghlEventId: string; startTime: Date } }) => Object.assign(h.appts.find((x) => x.id === where.id)!, { ghlEventId: data.ghlEventId, startTime: data.startTime }),
    },
    account: { findUnique: async () => ({ agentBookingMode: 'direct-ghl', agentBookingCalendarId: 'cal-main', agentBookingConfig: null }) },
    settings: { findUnique: async () => ({ socialTimezone: 'America/Phoenix' }) },
  },
}))
vi.mock('../../lib/ghl/settings', () => ({ getGhlCredentials: async () => ({ apiKey: 'k', locationId: 'loc', ghlUserId: 'u', accountIds: {} }) }))
vi.mock('../../lib/ghl/client', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  upsertGhlContact: async () => ({ contactId: 'contact1', isNew: true }),
  updateGhlContact: async () => {},
  // Only the mark for a moved appointment is followed here; the flow's other tags are not this file's subject.
  addGhlContactTags: async (_k: string, _id: string, tags: string[]) => {
    if (tags.includes('appointment-moved')) h.marks.push('mark')
  },
  removeGhlContactTags: async (_k: string, _id: string, tags: string[]) => {
    if (tags.includes('appointment-moved')) h.marks.push('take the mark off')
  },
  createGhlContactNote: async (_k: string, _id: string, body: string) => {
    h.notes.push(body)
  },
  getBookingTimeFieldId: async () => null,
  getGhlAppointmentAssignee: async () => h.oldAssignee,
}))
vi.mock('../../lib/booking', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  providerFor: () => ({
    book: async (_ctx: unknown, args: { slotStart: string; assignedUserId?: string | null }) => {
      if (h.bookFails) throw new Error('the calendar refused the booking')
      h.marks.push('book')
      const id = `ev${++h.n}`
      h.steps.push(`book ${args.slotStart}${args.assignedUserId ? ` for ${args.assignedUserId}` : ''} -> ${id}`)
      return { externalId: id }
    },
    cancel: async (_ctx: unknown, id: string) => {
      if (h.cancelFails) throw new Error('the calendar refused')
      h.steps.push(`remove ${id}`)
    },
  }),
}))
vi.mock('../../lib/alerts', () => ({
  sendFailureAlert: async (a: { errorType: string }) => {
    h.alerts.push(a.errorType)
  },
}))
vi.mock('../practitioners', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  practitionersFor: async () => [
    { userId: 'u-simon', name: 'Dr. Andrew Simon', firstName: 'Andrew', lastName: 'Simon' },
    { userId: 'u-ruiz', name: 'Dr. Elena Ruiz', firstName: 'Elena', lastName: 'Ruiz' },
  ],
}))
vi.mock('../booking', async (orig) => ({ ...(await orig<Record<string, unknown>>()), memberFreeTimes: async () => h.memberFree, clearBookingCacheFor: () => {} }))
vi.stubGlobal('fetch', async (url: unknown) => {
  throw new Error(`unexpected network call in a unit test: ${String(url)}`)
})

import { executeBooking } from '../actions'
import type { AgentContext } from '../context'

const ctx = { accountId: 'acc', ownerUserId: 'owner', countryCode: 'US', knowledge: '' } as unknown as AgentContext
const NINE = '2026-12-10T09:00:00-07:00'
const ELEVEN = '2026-12-10T11:00:00-07:00'
const book = (slotStart: string, extra: Record<string, unknown> = {}) => ({ type: 'book_appointment' as const, name: 'Jane Doe', phone: '480-555-0142', slotStart, service: null, ...extra })

beforeEach(() => {
  h.steps.length = 0
  h.marks.length = 0
  h.bookFails = false
  h.notes.length = 0
  h.alerts.length = 0
  h.appts.length = 0
  h.cancelFails = false
  h.memberFree = []
  h.oldAssignee = null
  h.n = 0
})

describe('moving a booking of this conversation', () => {
  it('books the new time first, then removes the old appointment, and keeps one record', async () => {
    await executeBooking(ctx, 'c1', book(NINE))
    await executeBooking(ctx, 'c1', book(ELEVEN, { replaces: new Date(NINE).toISOString() }))
    expect(h.steps).toEqual([`book ${NINE} -> ev1`, `book ${ELEVEN} -> ev2`, 'remove ev1'])
    expect(h.appts).toHaveLength(1)
    expect(h.appts[0]).toMatchObject({ ghlEventId: 'ev2', startTime: new Date(ELEVEN) })
    expect(h.notes[1]).toContain('Appointment moved by the AI assistant')
    expect(h.notes[1]).toContain('Moved from: Thursday, December 10 at 9:00 AM')
    expect(h.notes[1]).toContain('The old appointment was removed from the calendar.')
    expect(h.alerts).toEqual([])
  })
  it('marks the contact before the new time is booked, so the practice tells a move and not a second booking', async () => {
    await executeBooking(ctx, 'c1', book(NINE))
    // A first booking is never told as a move: a mark left over is taken off before it.
    expect(h.marks).toEqual(['take the mark off', 'book'])
    h.marks.length = 0
    await executeBooking(ctx, 'c1', book(ELEVEN, { replaces: new Date(NINE).toISOString() }))
    expect(h.marks).toEqual(['mark', 'book'])
  })
  it('takes the mark off again when the new time cannot be booked', async () => {
    await executeBooking(ctx, 'c1', book(NINE))
    h.marks.length = 0
    h.bookFails = true
    await expect(executeBooking(ctx, 'c1', book(ELEVEN, { replaces: new Date(NINE).toISOString() }))).rejects.toThrow(/refused the booking/)
    expect(h.marks).toEqual(['mark', 'take the mark off'])
    // The old appointment still stands.
    expect(h.steps).toEqual([`book ${NINE} -> ev1`])
  })
  it('keeps the new booking, alerts us and tells the practice when the old appointment cannot be removed', async () => {
    await executeBooking(ctx, 'c1', book(NINE))
    h.cancelFails = true
    await executeBooking(ctx, 'c1', book(ELEVEN, { replaces: new Date(NINE).toISOString() }))
    expect(h.appts[0]).toMatchObject({ ghlEventId: 'ev2' })
    expect(h.alerts).toEqual(['agent-move-old-appointment-left'])
    expect(h.notes[1]).toContain('could NOT be removed')
  })
  it('books nothing when the booking to move is not one of this conversation', async () => {
    await expect(executeBooking(ctx, 'c1', book(ELEVEN, { replaces: new Date(NINE).toISOString() }))).rejects.toThrow(/not a booking of this conversation/)
    expect(h.steps).toEqual([])
  })
})

describe('a booking pinned to a team member of a shared calendar', () => {
  it('is assigned to that team member', async () => {
    h.memberFree = [NINE]
    await executeBooking(ctx, 'c1', book(NINE, { practitioner: 'Dr. Elena Ruiz', assignee: { userId: 'u-ruiz', name: 'Dr. Elena Ruiz' } }))
    expect(h.steps).toEqual([`book ${NINE} for u-ruiz -> ev1`])
    expect(h.notes[0]).toContain('Practitioner asked for: Dr. Elena Ruiz')
  })
  it('is not made when that team member is not free any more', async () => {
    h.memberFree = [ELEVEN]
    await expect(executeBooking(ctx, 'c1', book(NINE, { practitioner: 'Dr. Elena Ruiz', assignee: { userId: 'u-ruiz', name: 'Dr. Elena Ruiz' } }))).rejects.toThrow(/not free/)
    expect(h.steps).toEqual([])
  })
})

describe('a moved booking on a shared calendar keeps its team member', () => {
  it('is assigned to the team member who has the old appointment, when free at the new time', async () => {
    await executeBooking(ctx, 'c1', book(NINE))
    h.oldAssignee = 'u-ruiz'
    h.memberFree = [ELEVEN]
    await executeBooking(ctx, 'c1', book(ELEVEN, { replaces: new Date(NINE).toISOString() }))
    expect(h.steps).toEqual([`book ${NINE} -> ev1`, `book ${ELEVEN} for u-ruiz -> ev2`, 'remove ev1'])
    expect(h.notes[1]).toContain('Practitioner: Dr. Elena Ruiz (the same as before the move)')
  })
  it('leaves it to the calendar when that team member is not free at the new time', async () => {
    await executeBooking(ctx, 'c1', book(NINE))
    h.oldAssignee = 'u-ruiz'
    h.memberFree = []
    await executeBooking(ctx, 'c1', book(ELEVEN, { replaces: new Date(NINE).toISOString() }))
    expect(h.steps).toEqual([`book ${NINE} -> ev1`, `book ${ELEVEN} -> ev2`, 'remove ev1'])
    expect(h.notes[1]).not.toContain('the same as before the move')
  })
})
