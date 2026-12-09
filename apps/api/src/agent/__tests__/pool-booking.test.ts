import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * Practitioners with a calendar each: a booking made under the combined list's code has no practitioner yet. It
 * goes to one practitioner's calendar (the rule is tested in practitioner-pools.test.ts), the note for the front
 * desk says who and why, and the booking reply's row records who, so that the assistant can say it later.
 */
const h = vi.hoisted(() => ({
  booked: [] as Array<{ calendarId: string | null; slotStart: string }>,
  notes: [] as string[],
  rows: [] as Array<{ id: string; role: string; action: Record<string, unknown> | null }>,
  chosen: null as null | { key: string; label: string; calendarId: string; synonyms: string[]; appointmentType?: string },
}))
const SERVICES = [
  { key: 'dr_simon', label: 'Dr. Andrew Simon', calendarId: 'cal-simon', synonyms: [], appointmentType: 'Chiropractic visit' },
  { key: 'dr_ruiz', label: 'Dr. Elena Ruiz', calendarId: 'cal-ruiz', synonyms: [], appointmentType: 'Chiropractic visit' },
  { key: 'dr_chen', label: 'Dr. Maya Chen', calendarId: 'cal-chen', synonyms: [], appointmentType: 'Chiropractic visit' },
  { key: 'massage', label: 'Sports Massage', calendarId: 'cal-massage', synonyms: [] },
]

vi.mock('@omniply/shared', () => ({
  prisma: {
    agentConversation: { findUnique: async () => ({ id: 'c1', channel: 'web', ghlContactId: 'contact1' }), update: async () => ({}) },
    agentMessage: {
      findMany: async () => [],
      findFirst: async ({ where }: { where: { role?: string } }) => [...h.rows].reverse().find((r) => !where.role || r.role === where.role) ?? null,
      findUnique: async () => null,
      update: async ({ where, data }: { where: { id: string }; data: { action: Record<string, unknown> } }) => Object.assign(h.rows.find((r) => r.id === where.id)!, data),
    },
    agentAppointment: { create: async () => ({}), findFirst: async () => null },
    account: { findUnique: async () => ({ agentBookingMode: 'direct-ghl', agentBookingCalendarId: null, agentBookingConfig: { services: SERVICES } }) },
    settings: { findUnique: async () => ({ socialTimezone: 'America/Phoenix' }) },
  },
}))
vi.mock('../../lib/ghl/settings', () => ({ getGhlCredentials: async () => ({ apiKey: 'k', locationId: 'loc', ghlUserId: 'u', accountIds: {} }) }))
vi.mock('../../lib/ghl/client', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  upsertGhlContact: async () => ({ contactId: 'contact1', isNew: true }),
  updateGhlContact: async () => {},
  addGhlContactTags: async () => {},
  createGhlContactNote: async (_k: string, _id: string, body: string) => {
    h.notes.push(body)
  },
  getBookingTimeFieldId: async () => null,
}))
vi.mock('../../lib/booking', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  providerFor: () => ({
    book: async (ctx: { calendarId: string | null }, args: { slotStart: string }) => {
      h.booked.push({ calendarId: ctx.calendarId, slotStart: args.slotStart })
      return { externalId: 'ev1' }
    },
  }),
}))
vi.mock('../../lib/alerts', () => ({ sendFailureAlert: async () => {} }))
vi.mock('../booking', async (orig) => ({ ...(await orig<Record<string, unknown>>()), poolMemberForBooking: async () => h.chosen, memberFreeTimes: async () => [], clearBookingCacheFor: () => {} }))
vi.stubGlobal('fetch', async (url: unknown) => {
  throw new Error(`unexpected network call in a unit test: ${String(url)}`)
})

import { executeBooking } from '../actions'
import type { AgentContext } from '../context'

const ctx = { accountId: 'acc', ownerUserId: 'owner', countryCode: 'US', knowledge: '' } as unknown as AgentContext
const SLOT = '2026-12-10T14:00:00-07:00'
const book = (service: string | null) => ({ type: 'book_appointment' as const, name: 'Jane Doe', phone: '480-555-0142', slotStart: SLOT, service })
const reply = (service: string | null) => h.rows.push({ id: 'm1', role: 'assistant', action: book(service) })

beforeEach(() => {
  h.booked.length = 0
  h.notes.length = 0
  h.rows.length = 0
  h.chosen = SERVICES[2]
})

describe('a booking under the combined list of practitioners', () => {
  it('lands on the calendar of the practitioner who was chosen, and says who', async () => {
    reply('chiropractic-visit')
    await executeBooking(ctx, 'c1', book('chiropractic-visit'))
    expect(h.booked).toEqual([{ calendarId: 'cal-chen', slotStart: SLOT }])
    expect(h.notes.join('\n')).toContain('Practitioner: Dr. Maya Chen (the visitor had no preference; chosen by free time that day)')
    expect(h.rows[0].action).toMatchObject({ type: 'book_appointment', service: 'chiropractic-visit', bookedWith: 'Dr. Maya Chen' })
  })
  it('is refused when nobody is free at that time any more', async () => {
    h.chosen = null
    reply('chiropractic-visit')
    await expect(executeBooking(ctx, 'c1', book('chiropractic-visit'))).rejects.toThrow(/No practitioner of "Chiropractic visit" is free/)
    expect(h.booked).toEqual([])
  })
})

describe('a booking with a practitioner the visitor asked for (their own calendar)', () => {
  it('lands on that calendar and records who', async () => {
    reply('dr_ruiz')
    await executeBooking(ctx, 'c1', book('dr_ruiz'))
    expect(h.booked).toEqual([{ calendarId: 'cal-ruiz', slotStart: SLOT }])
    expect(h.notes.join('\n')).toContain('Practitioner asked for: Dr. Elena Ruiz')
    expect(h.rows[0].action).toMatchObject({ bookedWith: 'Dr. Elena Ruiz' })
  })
})

describe('a service that is no practitioner’s calendar', () => {
  it('books as before, with no practitioner recorded', async () => {
    reply('massage')
    await executeBooking(ctx, 'c1', book('massage'))
    expect(h.booked).toEqual([{ calendarId: 'cal-massage', slotStart: SLOT }])
    expect(h.notes.join('\n')).not.toContain('Practitioner')
    expect(h.rows[0].action).not.toHaveProperty('bookedWith')
  })
  it('still refuses a code that is neither a service nor a combined list', async () => {
    reply('unknown')
    await expect(executeBooking(ctx, 'c1', book('unknown'))).rejects.toThrow(/Unknown booking service/)
  })
})
