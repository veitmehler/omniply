import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * The booking of a visitor who asked for a practitioner is assigned to that practitioner, when the booked time
 * is one of their own free times (agent/practitioners.ts). Otherwise the calendar assigns one, as before.
 */
const h = vi.hoisted(() => ({
  booked: [] as Array<{ slotStart: string; assignedUserId: string | null | undefined }>,
  notes: [] as string[],
  state: {
    channel: 'web',
    visitor: [] as Array<{ content: string; createdAt: Date }>,
    team: [] as Array<{ userId: string; name: string; firstName: string; lastName: string }>,
    ownTimes: [] as string[],
  },
}))

vi.mock('@omniply/shared', () => ({
  prisma: {
    agentConversation: { findUnique: async () => ({ id: 'c1', channel: h.state.channel, ghlContactId: 'contact1' }), update: async () => ({}) },
    agentMessage: {
      findMany: async ({ where = {} }: { where?: { role?: string } }) => (where.role === 'visitor' ? [...h.state.visitor].reverse() : []),
      findFirst: async () => null,
      findUnique: async () => null,
      update: async () => ({}),
    },
    agentAppointment: { create: async () => ({}), findFirst: async () => null },
    account: { findUnique: async () => ({ agentBookingMode: 'direct-ghl', agentBookingCalendarId: 'cal', agentBookingConfig: null }) },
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
    book: async (_ctx: unknown, args: { slotStart: string; assignedUserId?: string | null }) => {
      h.booked.push({ slotStart: args.slotStart, assignedUserId: args.assignedUserId })
      return { externalId: 'ev1' }
    },
  }),
}))
vi.mock('../../lib/alerts', () => ({ sendFailureAlert: async () => {} }))
vi.mock('../practitioners', async (orig) => ({ ...(await orig<Record<string, unknown>>()), practitionersFor: async () => h.state.team }))
vi.mock('../booking', async (orig) => ({ ...(await orig<Record<string, unknown>>()), memberFreeTimes: async () => h.state.ownTimes, clearBookingCacheFor: () => {} }))
vi.stubGlobal('fetch', async (url: unknown) => {
  throw new Error(`unexpected network call in a unit test: ${String(url)}`)
})

import { executeBooking } from '../actions'
import type { AgentContext } from '../context'

const ctx = { accountId: 'acc', ownerUserId: 'owner', countryCode: 'US', knowledge: '' } as unknown as AgentContext
const SLOT = '2026-12-10T09:00:00-07:00'
const book = { type: 'book_appointment' as const, name: 'Jane Doe', phone: '480-555-0142', slotStart: SLOT, service: null }
const TEAM = [
  { userId: 'u-simon', name: 'Andrew Simon DC', firstName: 'Andrew', lastName: 'Simon DC' },
  { userId: 'u-ruiz', name: 'Dr. Elena Ruiz', firstName: 'Elena', lastName: 'Ruiz' },
]
const said = (...texts: string[]) => texts.map((content, i) => ({ content, createdAt: new Date(1_800_000_000_000 + i * 60_000) }))

beforeEach(() => {
  h.booked.length = 0
  h.notes.length = 0
  Object.assign(h.state, { channel: 'web', visitor: [], team: TEAM, ownTimes: [SLOT] })
})

describe('a booking for a practitioner the visitor asked for', () => {
  it('is assigned to that practitioner, and the note for the front desk names them', async () => {
    h.state.visitor = said('Do you have Thursday at 9 with Dr. Ruiz?', 'Great. Jane Doe, 480-555-0142, please book it.')
    await executeBooking(ctx, 'c1', book)
    expect(h.booked).toEqual([{ slotStart: SLOT, assignedUserId: 'u-ruiz' }])
    expect(h.notes.join('\n')).toContain('Practitioner asked for: Dr. Elena Ruiz')
  })
  it('is left to the calendar when nobody was asked for', async () => {
    h.state.visitor = said('Do you have Thursday at 9?', 'Jane Doe, 480-555-0142')
    await executeBooking(ctx, 'c1', book)
    expect(h.booked).toEqual([{ slotStart: SLOT, assignedUserId: null }])
    expect(h.notes.join('\n')).not.toContain('Practitioner asked for')
  })
  it('is left to the calendar when the visitor then said somebody else is fine', async () => {
    h.state.visitor = said('Thursday at 9 with Dr. Ruiz?', 'ok, the other doctor is fine then. Jane Doe, 480-555-0142')
    await executeBooking(ctx, 'c1', book)
    expect(h.booked[0].assignedUserId).toBeNull()
  })
  it('is left to the calendar when the booked time is not one of that practitioner’s own', async () => {
    h.state.visitor = said('Thursday at 9 with Dr. Ruiz?', 'Jane Doe, 480-555-0142')
    h.state.ownTimes = ['2026-12-10T11:00:00-07:00']
    await executeBooking(ctx, 'c1', book)
    expect(h.booked[0].assignedUserId).toBeNull()
  })
  it('does nothing of the kind at a practice with one practitioner, or in a social DM (chat, phone and the agent links only)', async () => {
    h.state.visitor = said('Thursday at 9 with Dr. Ruiz?', 'Jane Doe, 480-555-0142')
    h.state.team = []
    await executeBooking(ctx, 'c1', book)
    h.state.team = TEAM
    h.state.channel = 'ghl-dm'
    await executeBooking(ctx, 'c1', book)
    expect(h.booked.map((b) => b.assignedUserId)).toEqual([null, null])
  })
})
