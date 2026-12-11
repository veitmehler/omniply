import { describe, it, expect, vi } from 'vitest'

vi.mock('@omniply/shared', () => ({ prisma: {} }))
vi.mock('../../agent/actions', () => ({
  executeBooking: vi.fn(),
  executeCallback: vi.fn(),
  executeAgentLinkCallback: vi.fn(),
  executeAddEmail: vi.fn(),
}))
vi.mock('../../agent/booking', () => ({ bookingInfoFor: vi.fn() }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { toolDefsFor, bookingAllowed } from '../routes'

describe('MCP tool surface honesty (mode gating)', () => {
  it('bookable clinics expose info, the booking tools and the callback', () => {
    const names = toolDefsFor(true).map((t) => t.name)
    expect(names).toEqual(['get_clinic_info', 'get_availability', 'book_appointment', 'move_appointment', 'get_booking_status', 'send_booking_confirmation', 'request_callback'])
  })
  it('a practitioner can be named only where the practice has practitioners to choose from', () => {
    const props = (practitioners: boolean) => (toolDefsFor(true, null, practitioners).find((t) => t.name === 'book_appointment') as { inputSchema: { properties: Record<string, unknown> } }).inputSchema.properties
    expect(Object.keys(props(true))).toContain('practitioner')
    expect(Object.keys(props(false))).not.toContain('practitioner')
  })
  it('there is no tool to cancel', () => {
    expect(toolDefsFor(true).map((t) => String(t.name)).filter((n) => /cancel/.test(n))).toEqual([])
  })
  it('phone-only clinics expose info + callback only', () => {
    const names = toolDefsFor(false).map((t) => t.name)
    expect(names).toEqual(['get_clinic_info', 'request_callback'])
  })
  it('book_appointment schema requires name/phone/slotStart', () => {
    const book = toolDefsFor(true).find((t) => t.name === 'book_appointment') as { inputSchema: { required: string[] } }
    expect(book.inputSchema.required).toEqual(['name', 'phone', 'slotStart'])
  })
  it('multi-service accounts additionally require service, as an enum of the configured keys', () => {
    const services = [
      { key: 'hbot', label: 'HBOT Session' },
      { key: 'massage', label: 'Sports Massage' },
    ]
    const defs = toolDefsFor(true, services)
    const book = defs.find((t) => t.name === 'book_appointment') as {
      inputSchema: { required: string[]; properties: Record<string, { enum?: string[] }> }
    }
    expect(book.inputSchema.required).toEqual(['name', 'phone', 'slotStart', 'service'])
    expect(book.inputSchema.properties.service.enum).toEqual(['hbot', 'massage'])
    const avail = defs.find((t) => t.name === 'get_availability') as {
      inputSchema: { properties: Record<string, { enum?: string[] }> }
    }
    expect(avail.inputSchema.properties.service.enum).toEqual(['hbot', 'massage'])
    // null services = classic single-calendar surface, byte-identical.
    expect(toolDefsFor(true, null)).toEqual(toolDefsFor(true))
  })
})

describe('booking throttle (3/hour per clinic+IP)', () => {
  it('allows three bookings then blocks within the hour', () => {
    const key = 'acct:1.2.3.4'
    const t0 = 1_000_000
    expect(bookingAllowed(key, t0)).toBe(true)
    expect(bookingAllowed(key, t0 + 1000)).toBe(true)
    expect(bookingAllowed(key, t0 + 2000)).toBe(true)
    expect(bookingAllowed(key, t0 + 3000)).toBe(false)
  })
  it('window slides: old hits expire after an hour', () => {
    const key = 'acct:5.6.7.8'
    const t0 = 2_000_000
    bookingAllowed(key, t0); bookingAllowed(key, t0); bookingAllowed(key, t0)
    expect(bookingAllowed(key, t0 + 61 * 60 * 1000)).toBe(true)
  })
})

import { looksLikeName, looksLikePhone } from '../core'

describe('what an agent may hand over as a name and as a phone number', () => {
  it('takes names of people, in any script', () => {
    for (const name of ['Jane Doe', "Siobhán O'Neil", 'Jean-Luc Picard', 'Nguyễn Thị Minh', 'Smith, John', 'Dr. José Ruiz Jr.', '王小明']) expect(looksLikeName(name), name).toBe(true)
  })
  it('refuses markup, addresses, numbers and a single letter', () => {
    for (const name of ['<script>alert(1)</script>', 'http://example.com', 'jane@example.com', '12345', 'J', '{{contact.first_name}}', "Jane'; DROP TABLE accounts; --", '']) expect(looksLikeName(name), name).toBe(false)
  })
  it('takes phone numbers as people write them and refuses what is no number', () => {
    for (const phone of ['480-555-0142', '(480) 555 0142', '+1 480 555 0142', '+49 30 1234567']) expect(looksLikePhone(phone), phone).toBe(true)
    for (const phone of ['call me maybe', '12345', '', '1234567890123456789']) expect(looksLikePhone(phone), phone).toBe(false)
  })
})
