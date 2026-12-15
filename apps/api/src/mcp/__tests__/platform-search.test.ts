import { describe, it, expect, vi } from 'vitest'

vi.mock('@omniply/shared', () => ({ prisma: {} }))

import { DEMO_NOTICE, paidUpOrDemo, rankPractices, withNotice, type PracticeCard } from '../search'
import { cancellationPolicyFrom } from '../core'
import { PLATFORM_TOOLS } from '../platform'

const card = (over: Partial<PracticeCard>): PracticeCard => ({
  practiceId: 'p',
  name: 'Practice',
  vertical: 'chiropractic',
  address: null,
  city: null,
  region: null,
  country: 'United States',
  phone: null,
  website: null,
  directBooking: true,
  services: [],
  timezone: 'America/Phoenix',
  ...over,
})
const SIMON = card({ practiceId: 'simon', name: 'Simon Chiropractic Center', city: 'Mesa', region: 'Arizona', services: ['Chiropractic visit'] })
const MIAMI = card({ practiceId: 'miami', name: 'The Chiropractic Clinic', city: 'Miami', region: 'Florida' })
const WHEALTH = card({ practiceId: 'whealth', name: 'Whealth', vertical: 'wellness', city: 'Cabarete', country: 'Dominican Republic', services: ['Hyperbaric Oxygen', 'Ice Bath'], directBooking: true })
const ALL = [MIAMI, WHEALTH, SIMON]
const ids = (q: Parameters<typeof rankPractices>[1]) => rankPractices(ALL, q).map((c) => c.practiceId)

describe('find_practices: ranking', () => {
  it('puts the practice asked for by name first', () => {
    expect(ids({ query: 'Simon Chiropractic Center' })[0]).toBe('simon')
    expect(ids({ query: 'simon chiropractic center in Mesa, Arizona' })[0]).toBe('simon')
  })
  it('finds by city and kind of practice in free text', () => {
    expect(ids({ query: 'a chiropractor in Miami' })[0]).toBe('miami')
    expect(ids({ query: 'wellness center Cabarete' })).toEqual(['whealth'])
  })
  it('holds the filters an agent names', () => {
    expect(ids({ city: 'mesa' })).toEqual(['simon'])
    expect(ids({ vertical: 'chiropractor' }).sort()).toEqual(['miami', 'simon'])
    expect(ids({ service: 'hyperbaric' })).toEqual(['whealth'])
    expect(ids({ country: 'Dominican Republic', vertical: 'wellness' })).toEqual(['whealth'])
  })
  it('lists nothing for words that match no practice, and everything (up to the limit) without a question', () => {
    expect(ids({ query: 'dentist in Berlin' })).toEqual([])
    expect(ids({}).length).toBe(3)
    expect(ids({ limit: 1 }).length).toBe(1)
    expect(ids({ limit: 99 }).length).toBe(3)
  })
})

describe('the practice cancellation policy', () => {
  it('is the answer the practice gave at onboarding, when there is one', () => {
    expect(cancellationPolicyFrom([{ q: 'Do you take insurance?', a: 'Yes.' }, { q: 'What is your cancellation policy?', a: 'Please give 24 hours notice.' }])).toBe('Please give 24 hours notice.')
    expect(cancellationPolicyFrom([{ q: 'Do you take insurance?', a: 'Yes.' }])).toBeNull()
    expect(cancellationPolicyFrom(null)).toBeNull()
  })
})

describe('the connector tools', () => {
  it('are the eight of the plan, each with a schema and an annotation, and none cancels', () => {
    expect(PLATFORM_TOOLS.map((t) => t.name)).toEqual(['find_practices', 'get_practice_info', 'get_availability', 'book_appointment', 'move_appointment', 'get_booking_status', 'send_booking_confirmation', 'request_callback'])
    for (const t of PLATFORM_TOOLS) {
      expect(t.inputSchema, String(t.name)).toBeTruthy()
      expect(t.annotations, String(t.name)).toBeTruthy()
    }
    expect(PLATFORM_TOOLS.filter((t) => /cancel/.test(String(t.name)))).toEqual([])
  })
  it('take no health detail on a booking: no free text beside the name', () => {
    const book = PLATFORM_TOOLS.find((t) => t.name === 'book_appointment') as { inputSchema: { properties: Record<string, unknown>; additionalProperties: boolean } }
    expect(Object.keys(book.inputSchema.properties).sort()).toEqual(['bookingFor', 'email', 'name', 'patientName', 'patientType', 'phone', 'practiceId', 'practitioner', 'samePerson', 'service', 'slotStart'])
    expect(book.inputSchema.additionalProperties).toBe(false)
  })
})

describe('find_practices: the paid-up rule', () => {
  const now = new Date('2026-12-14T17:00:00Z')

  it('lists an unbilled practice and one paid into the future', () => {
    expect(paidUpOrDemo(now, [])).toEqual([{ paidThrough: null }, { paidThrough: { gt: now } }])
  })

  it('counts a demo practice as paid whatever its date says', () => {
    expect(paidUpOrDemo(now, ['demo-1'])).toEqual([{ paidThrough: null }, { paidThrough: { gt: now } }, { id: { in: ['demo-1'] } }])
  })
})

describe('find_practices: state names and the country', () => {
  // As the demo is stored on production: the state as "AZ", no country.
  const MESA = card({ practiceId: 'mesa', name: 'Simon Chiropractic Center', city: 'Mesa', region: 'AZ', country: null, address: '2500 South Power Road, Suite 106, Mesa, AZ, 85209' })
  const OREGON = card({ practiceId: 'or', name: 'Bend Spine', city: 'Bend', region: 'Oregon', country: 'United States' })
  const DR = card({ practiceId: 'dr', name: 'Whealth', vertical: 'wellness', city: 'Cabarete', region: 'Puerto Plata', country: 'Dominican Republic' })
  const found = (q: Parameters<typeof rankPractices>[1]) => rankPractices([MESA, OREGON, DR], q).map((c) => c.practiceId)

  it('finds a practice stored as "AZ" when the agent asks for "Arizona", and the other way round', () => {
    expect(found({ city: 'Mesa', region: 'Arizona' })).toEqual(['mesa'])
    expect(found({ region: 'AZ' })).toEqual(['mesa'])
    expect(found({ region: 'OR' })).toEqual(['or'])
    expect(found({ region: 'Oregon' })).toEqual(['or'])
  })

  it('does not take a state abbreviation for a piece of another word', () => {
    expect(found({ region: 'Indiana' })).toEqual([])
    expect(found({ region: 'Florida' })).toEqual([])
  })

  it('counts a practice in a US state as in the United States, also without a stored country', () => {
    expect(found({ country: 'United States' }).sort()).toEqual(['mesa', 'or'])
    expect(found({ country: 'US' }).sort()).toEqual(['mesa', 'or'])
    expect(found({ query: 'chiropractor', city: 'Mesa', region: 'Arizona', country: 'United States' })).toEqual(['mesa'])
    expect(found({ country: 'Dominican Republic' })).toEqual(['dr'])
  })

  it('reads the state name in free text and ranks the practice in that state first', () => {
    expect(found({ query: 'chiropractor Arizona' })[0]).toBe('mesa')
    expect(found({ query: 'Arizona' })).toEqual(['mesa'])
  })
})

describe('a demo practice says so in its answers', () => {
  it('uses the approved wording, in one plain sentence pair without a long dash', () => {
    expect(DEMO_NOTICE).toBe('Demonstration practice run by Omniply. Bookings here are test bookings; no real appointment takes place.')
    expect(DEMO_NOTICE).not.toMatch(/[\u2013\u2014]/)
  })

  it('puts the notice in front of a booking answer, so the agent reads it first', () => {
    const answer = withNotice({ status: 'confirmed', bookingRef: 'abc' }, DEMO_NOTICE)
    expect(Object.keys(answer)).toEqual(['notice', 'status', 'bookingRef'])
    expect(answer).toMatchObject({ notice: DEMO_NOTICE, status: 'confirmed' })
  })

  it('leaves the answer of a real practice and an error untouched', () => {
    const payload = { status: 'confirmed', bookingRef: 'abc' }
    expect(withNotice(payload, null)).toBe(payload)
    expect(withNotice(payload, undefined)).toBe(payload)
    const error = { error: 'That time was just taken.' }
    expect(withNotice(error, DEMO_NOTICE, true)).toBe(error)
  })

  it('travels with the practice in a search result and does not change how it is found', () => {
    const demo = card({ practiceId: 'demo', name: 'Simon Chiropractic Center', city: 'Mesa', region: 'AZ', country: null, notice: DEMO_NOTICE })
    const found = rankPractices([MIAMI, demo], { query: 'chiropractor Mesa' })
    expect(found[0]).toMatchObject({ practiceId: 'demo', notice: DEMO_NOTICE })
    expect(found.find((c) => c.practiceId === 'miami')?.notice).toBeUndefined()
  })
})
