import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * The email a visitor writes in a chat, through the booking and the reply after it (Meta Muse on the demo clinic,
 * 2026-12-08). The CRM has two confirmation automations: one runs when an appointment is confirmed and sends
 * text + email when the contact has an address; one is started by the tag `booking-email-confirm` for an address
 * given afterwards. So the order of the calls is the behavior:
 *   - written with the request: on the contact BEFORE the appointment is made, and no tag;
 *   - written afterwards and not stored by the assistant: on the contact, then the tag.
 */
const h = vi.hoisted(() => {
  const calls: string[] = []
  const state = {
    conv: { id: 'c1', channel: 'web', ghlContactId: null as string | null },
    messages: [] as Array<{ id: string; conversationId: string; role: string; content: string; action: unknown; createdAt: Date }>,
    appts: [] as Array<{ id: string; conversationId: string }>,
    t: 0,
  }
  return { calls, state }
})

vi.mock('@omniply/shared', () => {
  const { state } = h
  const typeOf = (m: { action: unknown }) => (m.action as { type?: string } | null)?.type
  return {
    prisma: {
      agentConversation: {
        findUnique: async () => state.conv,
        update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(state.conv, data),
      },
      agentMessage: {
        findMany: async ({ where = {} }: { where?: { role?: string; action?: { equals?: string } } }) =>
          state.messages.filter((m) => (!where.role || m.role === where.role) && (!where.action?.equals || typeOf(m) === where.action.equals)),
        findUnique: async ({ where }: { where: { id: string } }) => state.messages.find((m) => m.id === where.id) ?? null,
        findFirst: async ({ where }: { where: { role?: string } }) => [...state.messages].reverse().find((m) => !where.role || m.role === where.role) ?? null,
        update: async ({ where, data }: { where: { id: string }; data: { action: unknown } }) => Object.assign(state.messages.find((m) => m.id === where.id)!, data),
      },
      agentAppointment: {
        create: async ({ data }: { data: { conversationId: string } }) => state.appts.push({ id: 'a1', conversationId: data.conversationId }),
        findFirst: async () => state.appts[0] ?? null,
      },
      account: { findUnique: async () => ({ agentBookingMode: 'direct-ghl', agentBookingCalendarId: 'cal', agentBookingConfig: null }) },
      settings: { findUnique: async () => ({ socialTimezone: 'America/Phoenix' }) },
      leadGenDocument: { findMany: async () => [] },
      leadCapture: { updateMany: async () => ({}) },
    },
  }
})
vi.mock('../../lib/ghl/settings', () => ({ getGhlCredentials: async () => ({ apiKey: 'k', locationId: 'loc', ghlUserId: 'u', accountIds: {} }) }))
vi.mock('../../lib/ghl/client', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  upsertGhlContact: async (_k: string, _l: string, input: { email?: string }) => {
    h.calls.push(`upsert contact email=${input.email ?? '-'}`)
    return { contactId: 'contact1', isNew: true }
  },
  updateGhlContact: async (_k: string, _id: string, f: { email?: string; customFields?: unknown[] }) => {
    h.calls.push(f.customFields ? 'update contact field' : `update contact email=${f.email ?? '-'}`)
  },
  addGhlContactTags: async (_k: string, _id: string, tags: string[]) => {
    h.calls.push(`tags ${tags.join('+')}`)
  },
  createGhlContactNote: async () => {},
  getBookingTimeFieldId: async () => null,
}))
vi.mock('../../lib/booking', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  providerFor: () => ({
    book: async (_ctx: unknown, args: { email: string | null }) => {
      h.calls.push(`BOOK email=${args.email ?? '-'}`)
      return { externalId: 'ev1' }
    },
  }),
}))
vi.mock('../../lib/alerts', () => ({ sendFailureAlert: async () => {} }))

import { executeBooking, settleTypedEmail } from '../actions'
import { knownDetailsFor, primaryEmailOf } from '../known'
import type { AgentContext } from '../context'

const ctx = { accountId: 'acc', ownerUserId: 'owner', countryCode: 'US', knowledge: 'PRACTICE FAQS: write to frontdesk@clinic.example' } as unknown as AgentContext
const say = (role: string, content: string, action: unknown = null) => {
  const row = { id: `m${h.state.messages.length + 1}`, conversationId: 'c1', role, content, action, createdAt: new Date(1_800_000_000_000 + h.state.t) }
  if (role === 'assistant') h.state.t += 1000
  h.state.messages.push(row)
  return row
}
const book = { type: 'book_appointment' as const, name: 'Jane Doe', phone: '555-010-0199', slotStart: '2026-12-10T09:00:00-07:00', service: null }

// Nothing in this file may reach the network.
vi.stubGlobal('fetch', async (url: unknown) => {
  throw new Error(`unexpected network call in a unit test: ${String(url)}`)
})

beforeEach(() => {
  h.calls.length = 0
  Object.assign(h.state, { conv: { id: 'c1', channel: 'web', ghlContactId: null }, messages: [], appts: [], t: 0 })
})

describe('an email written together with the booking request', () => {
  it('is on the contact before the appointment is made, and no tag is set', async () => {
    say('visitor', 'Jane Doe, Thursday 9:00 AM, mobile 555-010-0199, email jane@example.com')
    const reply = say('assistant', 'Booked.', book)
    await executeBooking(ctx, 'c1', book)
    expect(h.calls.indexOf('upsert contact email=jane@example.com')).toBeGreaterThanOrEqual(0)
    expect(h.calls.indexOf('upsert contact email=jane@example.com')).toBeLessThan(h.calls.indexOf('BOOK email=jane@example.com'))
    expect(h.calls.join(' | ')).not.toContain('booking-email-confirm')
    // The assistant is shown the address as on file, and the reply after the booking does not store it again.
    expect(primaryEmailOf(await knownDetailsFor('c1'))).toBe('jane@example.com')
    h.calls.length = 0
    expect(await settleTypedEmail(ctx, 'c1', reply.id, book)).toBeNull()
    say('visitor', 'Is that a confirmed appointment?')
    const next = say('assistant', 'Yes.')
    expect(await settleTypedEmail(ctx, 'c1', next.id, null)).toBeNull()
    // The visitor repeats every detail, the address included: nothing new, so no second confirmation email.
    say('visitor', 'Please recap: Jane Doe, Thursday 9:00 AM, mobile 555-010-0199, email jane@example.com')
    const recap = say('assistant', 'Here is your booking.')
    expect(await settleTypedEmail(ctx, 'c1', recap.id, null)).toBeNull()
    expect(h.calls).toEqual([])
  })

  it('books without an email when the visitor wrote none', async () => {
    say('visitor', 'Jane Doe, Thursday 9:00 AM, mobile 555-010-0199')
    say('assistant', 'Booked.', book)
    await executeBooking(ctx, 'c1', book)
    expect(h.calls).toContain('upsert contact email=-')
    expect(h.calls).toContain('BOOK email=-')
  })

  it('does not read an address out of a phone call', async () => {
    h.state.conv.channel = 'voice'
    say('visitor', 'my email is jane at example dot com, jane@example.com')
    say('assistant', 'Booked.', book)
    await executeBooking(ctx, 'c1', book)
    expect(h.calls).toContain('BOOK email=-')
  })
})

describe('an email written after the booking, which the assistant did not store', () => {
  it('goes on the contact and the tag starts the email confirmation', async () => {
    say('visitor', 'Jane Doe, Thursday 9:00 AM, mobile 555-010-0199')
    say('assistant', 'Booked.', book)
    await executeBooking(ctx, 'c1', book)
    h.calls.length = 0
    say('visitor', 'Please send the confirmation to jane@example.com')
    const reply = say('assistant', 'Your email is noted.')
    expect(await settleTypedEmail(ctx, 'c1', reply.id, null)).toBe('jane@example.com')
    expect(h.calls).toEqual(['update contact email=jane@example.com', 'tags booking-email-confirm'])
    // Once, not on every later reply.
    h.calls.length = 0
    say('visitor', 'Thanks')
    const last = say('assistant', 'You are welcome.')
    expect(await settleTypedEmail(ctx, 'c1', last.id, null)).toBeNull()
    expect(h.calls).toEqual([])
  })

  it('is stored at once when the step the assistant used for it was rejected', async () => {
    say('visitor', 'Jane Doe, Thursday 9:00 AM, mobile 555-010-0199')
    say('assistant', 'Booked.', book)
    await executeBooking(ctx, 'c1', book)
    h.calls.length = 0
    say('visitor', 'Please send the confirmation to jane@example.com')
    const reply = say('assistant', 'I have noted jane@example.com, the confirmation goes to that address.', { type: '_dropped', attempted: 'update_contact_details' })
    expect(await settleTypedEmail(ctx, 'c1', reply.id, null)).toBe('jane@example.com')
    expect(h.calls).toEqual(['update contact email=jane@example.com', 'tags booking-email-confirm'])
    // The row now says the address is stored, so the next turn is not told that nothing was saved.
    expect(reply.action).toMatchObject({ type: 'add_contact_email', email: 'jane@example.com', byCode: true, insteadOf: 'update_contact_details' })
    h.calls.length = 0
    say('visitor', 'Thanks')
    const last = say('assistant', 'You are welcome.')
    expect(await settleTypedEmail(ctx, 'c1', last.id, null)).toBeNull()
    expect(h.calls).toEqual([])
  })

  it('waits for the next reply when another kind of step was rejected', async () => {
    say('visitor', 'Jane Doe, Thursday 9:00 AM, mobile 555-010-0199')
    say('assistant', 'Booked.', book)
    await executeBooking(ctx, 'c1', book)
    h.calls.length = 0
    say('visitor', 'Please send the confirmation to jane@example.com and have my husband called back')
    const reply = say('assistant', 'One moment.', { type: '_dropped', attempted: 'request_callback' })
    expect(await settleTypedEmail(ctx, 'c1', reply.id, null)).toBeNull()
    expect(h.calls).toEqual([])
    expect(reply.action).toEqual({ type: '_dropped', attempted: 'request_callback' })
  })

  it('is left to the assistant when it attaches the email itself', async () => {
    say('visitor', 'Jane Doe, Thursday 9:00 AM, mobile 555-010-0199')
    say('assistant', 'Booked.', book)
    await executeBooking(ctx, 'c1', book)
    h.calls.length = 0
    const own = { type: 'add_contact_email' as const, email: 'jane@example.com' }
    say('visitor', 'Please send the confirmation to jane@example.com')
    const reply = say('assistant', 'Done.', own)
    expect(await settleTypedEmail(ctx, 'c1', reply.id, own)).toBeNull()
    expect(h.calls).toEqual([])
  })
})

describe('where nothing was arranged', () => {
  it('an address in a chat without a booking or a callback is not stored', async () => {
    h.state.conv.ghlContactId = 'contact1'
    say('visitor', 'my email is jane@example.com, what are your hours?')
    const reply = say('assistant', 'We are open 8 to 6.')
    expect(await settleTypedEmail(ctx, 'c1', reply.id, null)).toBeNull()
    expect(h.calls).toEqual([])
  })

  it('after a callback the address goes on the contact, without the booking tag', async () => {
    h.state.conv.ghlContactId = 'contact1'
    const cb = { type: 'request_callback' as const, name: 'Jane Doe', phone: '555-010-0199', reason: 'first visit', preferredTime: null }
    say('visitor', 'Please call me back: Jane Doe, 555-010-0199, jane@example.com')
    const reply = say('assistant', 'The team will call you.', cb)
    expect(await settleTypedEmail(ctx, 'c1', reply.id, cb)).toBe('jane@example.com')
    expect(h.calls).toEqual(['update contact email=jane@example.com'])
  })

  it('a callback for somebody else leaves the visitor’s contact alone', async () => {
    h.state.conv.ghlContactId = 'contact1'
    say('visitor', 'I am Jane Doe, 555-010-0199')
    say('assistant', 'Thanks.', { type: 'request_callback', name: 'Jane Doe', phone: '555-010-0199', reason: 'x', preferredTime: null })
    const cb = { type: 'request_callback' as const, name: 'Tom Doe', phone: '555-010-0142', reason: 'my husband', preferredTime: null }
    say('visitor', 'Also call my husband Tom Doe on 555-010-0142, his email is tom@example.com')
    const reply = say('assistant', 'Will do.', cb)
    expect(await settleTypedEmail(ctx, 'c1', reply.id, cb)).toBeNull()
    expect(h.calls).toEqual([])
  })
})
