import { describe, it, expect, vi, beforeEach } from 'vitest'

// The calendar tools of the client AI connector (plan phase 3; Veit's rulings of 2026-12-28). The CRM and the AI
// receptionist's free-times function are stand-ins: what is tested is what the connector does around them. Only
// the calendars set up as services are touched, only a contact that exists is booked for, a move books the new
// time before it removes the old one, a cancellation marks and never deletes, and nothing is written into the AI
// receptionist's own record of bookings.
vi.mock('@omniply/shared', async () => ({ prisma: (await import('./memdb')).mem.prisma, brandSettingsForUser: vi.fn(async () => null), ghlSettingsForUser: vi.fn(async () => null) }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
const crm = vi.hoisted(() => ({ creds: vi.fn(), search: vi.fn(), list: vi.fn(), get: vi.fn(), create: vi.fn(), cancel: vi.fn(), remove: vi.fn(), note: vi.fn(), byPhone: vi.fn(), basics: vi.fn(), workflows: vi.fn(), free: vi.fn(), member: vi.fn(), timeField: vi.fn(), update: vi.fn(), team: vi.fn(), clear: vi.fn(), move: vi.fn(), tag: vi.fn(), untag: vi.fn() }))
vi.mock('../../lib/ghl/settings', () => ({ getGhlCredentials: (...a: unknown[]) => crm.creds(...a), getNewsletterEmailConfig: vi.fn(async () => null) }))
vi.mock('../../lib/ghl/client', async (orig) => ({
  ...(await orig<typeof import('../../lib/ghl/client')>()),
  searchGhlConversations: (...a: unknown[]) => crm.search(...a),
  listGhlAppointments: (...a: unknown[]) => crm.list(...a),
  getGhlAppointment: (...a: unknown[]) => crm.get(...a),
  createGhlAppointment: (...a: unknown[]) => crm.create(...a),
  cancelGhlAppointment: (...a: unknown[]) => crm.cancel(...a),
  deleteGhlCalendarEvent: (...a: unknown[]) => crm.remove(...a),
  createGhlContactNote: (...a: unknown[]) => crm.note(...a),
  findGhlContactIdByPhone: (...a: unknown[]) => crm.byPhone(...a),
  getGhlContactBasics: (...a: unknown[]) => crm.basics(...a),
  listPublishedGhlWorkflowNames: (...a: unknown[]) => crm.workflows(...a),
  getBookingTimeFieldId: (...a: unknown[]) => crm.timeField(...a),
  updateGhlContact: (...a: unknown[]) => crm.update(...a),
  moveGhlAppointment: (...a: unknown[]) => crm.move(...a),
  addGhlContactTags: (...a: unknown[]) => crm.tag(...a),
  removeGhlContactTags: (...a: unknown[]) => crm.untag(...a),
}))
vi.mock('../../mcp/core', () => ({ availability: (...a: unknown[]) => crm.free(...a), looksLikePhone: (p: string) => p.replace(/\D/g, '').length >= 7 }))
vi.mock('../../agent/practitioners', () => ({ practitionersFor: (...a: unknown[]) => crm.team(...a) }))
vi.mock('../../agent/booking', async (orig) => ({ ...(await orig<typeof import('../../agent/booking')>()), poolMemberForBooking: (...a: unknown[]) => crm.member(...a), clearBookingCacheFor: (...a: unknown[]) => crm.clear(...a) }))

import { mem } from './memdb'
import { answerMcp } from '../protocol'
import { TOOLS, describeTool, toolsFor } from '../tools'
import { SCOPES } from '../scopes'
import { VENDOR_NAMES } from '../messages'
import { BOOKING_OFF, MOVED_TAG, NOT_IN_CRM, NO_CALENDARS, laterIso } from '../crm-calendars'
import { CRM_NOT_CONNECTED } from '../crm-conversations'
import type { Caller } from '../store'

const one: Caller = { connectionId: 'con1', userId: 'u1', accountId: 'acc1', clientName: 'Chat Tool', scopes: [...SCOPES] }
type Answer = { isError: boolean; structuredContent: Record<string, unknown> }
async function call(name: string, args: Record<string, unknown>): Promise<Answer> {
  const res = await answerMcp({ headers: {}, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, caller: one })
  return (res.body as { result: Answer }).result
}

// A practice with two services: an initial visit on one calendar, and adjustments with a calendar per practitioner.
const SERVICES = { services: [{ key: 'initial', label: 'Initial visit', calendarId: 'cal-initial', synonyms: [] }, { key: 'dr-lee', label: 'Dr. Lee', calendarId: 'cal-lee', synonyms: [], appointmentType: 'Adjustment' }, { key: 'dr-kim', label: 'Dr. Kim', calendarId: 'cal-kim', synonyms: [], appointmentType: 'Adjustment' }] }
const FUTURE = new Date(Date.now() + 3 * 86_400_000)
FUTURE.setUTCHours(15, 0, 0, 0)
const SLOT = FUTURE.toISOString()
const LATER = new Date(FUTURE.getTime() + 3_600_000).toISOString()
const DAY = SLOT.slice(0, 10)
const APPT = { id: 'evtAAAA1111', calendarId: 'cal-initial', contactId: 'contact1', title: 'Jamie Rivers', startTime: SLOT, endTime: null, status: 'confirmed', assignedUserId: null }
const freeFor = (...keys: string[]) => ({ payload: { bookable: true, timezone: 'America/New_York', services: keys.map((k) => ({ service: k, label: k === 'initial' ? 'Initial visit' : 'Adjustment', ...(k === 'adjustment' ? { practitioners: ['Dr. Lee', 'Dr. Kim'] } : {}), slots: [{ startIso: SLOT, label: 'x' }, { startIso: LATER, label: 'y' }] })), note: 'for a patient’s agent', hint: 'also for an agent' }, outcome: 'ok' })

beforeEach(() => {
  mem.reset()
  vi.clearAllMocks()
  mem.tables.account.push({ id: 'acc1', name: 'Clinic One', status: 'active', aiConnectorEnabled: true, ownerUserId: 'u1', vertical: 'chiro', agentBookingMode: 'direct-ghl', agentBookingCalendarId: null, agentBookingConfig: SERVICES })
  mem.tables.user.push({ id: 'u1', email: 'owner@clinic-one.test', name: 'Dr. One', accountId: 'acc1' })
  mem.tables.settings.push({ userId: 'u1', socialTimezone: 'America/New_York' })
  mem.tables.brandSettings.push({ id: 'b1', userId: 'u1', organizationCountryCode: 'US' })
  crm.creds.mockResolvedValue({ apiKey: 'key1', locationId: 'loc1', ghlUserId: 'gu1', accountIds: {} })
  crm.free.mockImplementation(async (_acc: unknown, args: { service?: string }) => freeFor(...(args.service ? [args.service] : ['initial', 'adjustment'])))
  crm.list.mockImplementation(async (_k: string, _l: string, calendarId: string) => (calendarId === 'cal-initial' ? [APPT] : []))
  crm.get.mockImplementation(async (_k: string, id: string) => (id === APPT.id ? APPT : null))
  crm.create.mockResolvedValue({ id: 'evtNEW22222' })
  crm.cancel.mockResolvedValue(undefined)
  crm.remove.mockResolvedValue(undefined)
  crm.move.mockResolvedValue(undefined)
  crm.tag.mockResolvedValue(undefined)
  crm.untag.mockResolvedValue(undefined)
  crm.note.mockResolvedValue(undefined)
  crm.byPhone.mockResolvedValue('contact1')
  crm.basics.mockResolvedValue({ name: 'Jamie Rivers', phone: '+15550001111', email: 'jamie@example.test' })
  crm.workflows.mockResolvedValue(['Booking Confirmation', 'Booking Cancellation'])
  crm.member.mockResolvedValue(SERVICES.services[2])
  crm.search.mockResolvedValue([])
  crm.team.mockResolvedValue([])
  crm.timeField.mockResolvedValue('field-booking-time')
  crm.update.mockResolvedValue(undefined)
})

describe('the calendar tools a connection is shown', () => {
  it('are two reads and three changes that reach a person, and only with the calendars permission', () => {
    const shown = (toolsFor(['calendars']).map(describeTool) as Array<{ name: string; annotations: { readOnlyHint: boolean; openWorldHint: boolean } }>).filter((t) => t.name !== 'whoami')
    expect(shown.map((t) => [t.name, t.annotations.readOnlyHint, t.annotations.openWorldHint])).toEqual([['list_appointments', true, false], ['get_free_times', true, false], ['book_appointment', false, true], ['move_appointment', false, true], ['cancel_appointment', false, true]])
    expect(toolsFor(['content:read', 'content:write', 'conversations', 'social']).some((t) => t.scope === 'calendars')).toBe(false)
    expect(JSON.stringify(TOOLS.map(describeTool)).match(VENDOR_NAMES)).toBeNull()
    expect(TOOLS.map((t) => t.name).join(' ')).not.toMatch(/delete|create_contact/)
  })
})

describe('which calendars are managed', () => {
  it('reads only the calendars set up as services for the AI receptionist', async () => {
    const out = (await call('list_appointments', {})).structuredContent as { appointments: Array<Record<string, unknown>> }
    expect(crm.list.mock.calls.map((c) => c[2])).toEqual(['cal-initial', 'cal-lee', 'cal-kim'])
    expect(out.appointments).toHaveLength(1)
    expect(out.appointments[0]).toMatchObject({ id: APPT.id, service: 'Initial visit', with: 'Jamie Rivers', state: 'booked', canBeMovedOrCancelled: true })
  })

  it('refuses plainly where there is nothing to manage here', async () => {
    Object.assign(mem.tables.account[0], { agentBookingMode: 'direct-cliniko' })
    expect((await call('list_appointments', {})).structuredContent).toEqual({ error: NOT_IN_CRM })
    Object.assign(mem.tables.account[0], { agentBookingMode: 'off' })
    expect((await call('list_appointments', {})).structuredContent).toEqual({ error: BOOKING_OFF })
    Object.assign(mem.tables.account[0], { agentBookingMode: 'direct-ghl', agentBookingConfig: null })
    expect((await call('get_free_times', {})).structuredContent).toEqual({ error: NO_CALENDARS })
    Object.assign(mem.tables.account[0], { agentBookingConfig: SERVICES })
    crm.creds.mockResolvedValue(null)
    expect((await call('book_appointment', { start: SLOT, service: 'initial', phone: '+15550001111' })).structuredContent).toEqual({ error: CRM_NOT_CONNECTED })
    expect(crm.list).not.toHaveBeenCalled()
    expect(crm.create).not.toHaveBeenCalled()
  })

  it('treats an appointment on any other calendar, or with an unknown id, as not there', async () => {
    crm.get.mockResolvedValue({ ...APPT, id: 'evtOTHER9999', calendarId: 'cal-of-something-else' })
    for (const [tool, args] of [['move_appointment', { appointment_id: 'evtOTHER9999', new_start: LATER }], ['cancel_appointment', { appointment_id: 'evtOTHER9999' }], ['cancel_appointment', { appointment_id: '../x' }]] as const) {
      expect(String((await call(tool, args)).structuredContent.error), tool).toContain('no appointment with this id')
    }
    expect(crm.cancel).not.toHaveBeenCalled()
    expect(crm.create).not.toHaveBeenCalled()
    expect(crm.remove).not.toHaveBeenCalled()
  })

  it('limits a listing to 31 days and to dates it can read', async () => {
    expect((await call('list_appointments', { from: 'tomorrow' })).isError).toBe(true)
    expect(String((await call('list_appointments', { from: '2027-01-01', to: '2027-03-01' })).structuredContent.error)).toContain('31 days')
    expect((await call('list_appointments', { from: '2027-01-10', to: '2027-01-01' })).isError).toBe(true)
  })
})

describe('free times', () => {
  it('are the AI receptionist’s own, with our note in place of the one written for a patient’s agent', async () => {
    const out = (await call('get_free_times', { day: DAY })).structuredContent as { services: unknown[]; note: string; hint?: string }
    expect(crm.free).toHaveBeenCalledWith(expect.objectContaining({ id: 'acc1', ownerUserId: 'u1' }), { service: undefined, day: DAY, practitioner: undefined })
    expect(out.services).toHaveLength(2)
    expect(out.note).toContain('exact startIso')
    expect(out.hint).toBeUndefined()
    expect(JSON.stringify(out)).not.toContain('patient’s agent')
    crm.free.mockResolvedValueOnce({ payload: { bookable: false, note: 'Use request_callback' }, outcome: 'x' })
    expect((await call('get_free_times', {})).structuredContent).toMatchObject({ bookable: false })
    crm.free.mockResolvedValueOnce({ payload: { error: "Unknown or unavailable service 'x'." }, isError: true, outcome: 'refused' })
    expect((await call('get_free_times', { service: 'x' })).isError).toBe(true)
  })
})

describe('booking', () => {
  it('books a free time for a contact the CRM already has, on that service’s calendar, and says what confirmation goes out', async () => {
    mem.tables.voiceAgentConfig.push({ accountId: 'acc1', voiceSmsAvailable: true })
    const out = await call('book_appointment', { start: SLOT, service: 'initial', phone: '(555) 000-1111' })
    expect(out.isError).toBe(false)
    expect(crm.create).toHaveBeenCalledWith('key1', expect.objectContaining({ calendarId: 'cal-initial', locationId: 'loc1', contactId: 'contact1', startTime: SLOT }))
    expect(out.structuredContent).toMatchObject({ booked: true, appointmentId: 'evtNEW22222', service: 'Initial visit', for: 'Jamie Rivers' })
    expect(out.structuredContent.confirmation).toBe('The practice’s own confirmation goes out to the person: a text to the phone number on file and an email to the address on file.')
    // The appointment is called by the person's name alone; where it came from is a note on the contact.
    expect((crm.create.mock.calls[0][1] as { title: string }).title).toBe('Jamie Rivers')
    expect(crm.note).toHaveBeenCalledWith('key1', 'contact1', expect.stringMatching(/^📅 Appointment booked for .+ through the practice’s AI assistant connection\.$/))
    // The contact's Booking Time field is written as the AI receptionist writes it: the practice's confirmation email prints it.
    expect(crm.update).toHaveBeenCalledWith('key1', 'contact1', { customFields: [{ id: 'field-booking-time', value: expect.stringMatching(/^Initial visit - .+/) }] })
    // The record keeps what was booked and when, not for whom.
    expect(mem.tables.connectorAction[0]).toMatchObject({ tool: 'book_appointment', kind: 'change', ok: true, targetKind: 'appointment', targetId: 'evtNEW22222' })
    expect(JSON.stringify(mem.tables.connectorAction)).not.toContain('Jamie')
    // Nothing goes into the AI receptionist's own record of bookings.
    expect(mem.tables.agentAppointment).toHaveLength(0)
  })

  it('never creates a contact: an unknown phone number books nothing', async () => {
    crm.byPhone.mockResolvedValue(null)
    const out = await call('book_appointment', { start: SLOT, service: 'initial', phone: '+15559998888' })
    expect(String(out.structuredContent.error)).toContain('No contact with this phone number exists')
    expect((await call('book_appointment', { start: SLOT, service: 'initial' })).isError).toBe(true)
    expect((await call('book_appointment', { start: SLOT, service: 'initial', phone: '12' })).isError).toBe(true)
    expect(crm.create).not.toHaveBeenCalled()
  })

  it('books only a time that is on offer, and asks for the service where there are several', async () => {
    const taken = new Date(FUTURE.getTime() + 7_200_000).toISOString()
    expect(String((await call('book_appointment', { start: taken, service: 'initial', phone: '+15550001111' })).structuredContent.error)).toContain('That time is not free')
    expect(String((await call('book_appointment', { start: SLOT, phone: '+15550001111' })).structuredContent.error)).toContain('Say which service')
    expect(String((await call('book_appointment', { start: '2020-01-01T10:00:00Z', service: 'initial', phone: '+15550001111' })).structuredContent.error)).toContain('in the past')
    expect((await call('book_appointment', { start: 'next friday', service: 'initial', phone: '+15550001111' })).isError).toBe(true)
    expect(crm.create).not.toHaveBeenCalled()
  })

  it('puts a booking for a group of practitioners on the calendar of the one named, or of the one with the most room', async () => {
    await call('book_appointment', { start: SLOT, service: 'adjustment', practitioner: 'dr. lee', phone: '+15550001111' })
    expect(crm.create).toHaveBeenLastCalledWith('key1', expect.objectContaining({ calendarId: 'cal-lee' }))
    const out = await call('book_appointment', { start: SLOT, service: 'adjustment', phone: '+15550001111' })
    expect(crm.create).toHaveBeenLastCalledWith('key1', expect.objectContaining({ calendarId: 'cal-kim' }))
    expect(out.structuredContent).toMatchObject({ practitioner: 'Dr. Kim' })
    expect(String((await call('book_appointment', { start: SLOT, service: 'adjustment', practitioner: 'Dr. Nobody', phone: '+15550001111' })).structuredContent.error)).toContain('no practitioner of that name')
  })

  it('still books when the booking-time field cannot be written, and writes nothing where the practice has no such field', async () => {
    crm.update.mockRejectedValue(new Error('500'))
    expect((await call('book_appointment', { start: SLOT, service: 'initial', phone: '+15550001111' })).structuredContent).toMatchObject({ booked: true })
    crm.update.mockClear()
    crm.timeField.mockResolvedValue(null)
    expect((await call('book_appointment', { start: SLOT, service: 'initial', phone: '+15550001111' })).structuredContent).toMatchObject({ booked: true })
    expect(crm.update).not.toHaveBeenCalled()
  })

  it('says plainly when no written confirmation will go out', async () => {
    crm.basics.mockResolvedValue({ name: 'Jamie Rivers', phone: null, email: null })
    const out = await call('book_appointment', { start: SLOT, service: 'initial', phone: '+15550001111' })
    expect(String(out.structuredContent.confirmation)).toContain('No written confirmation goes out by itself')
  })
})

describe('what the 2026-12-29 test with a real assistant found', () => {
  const WITH_LEE = { ...APPT, id: 'evtLEE33333', calendarId: 'cal-lee', title: 'Jamie Rivers' }

  it('uses the same two words everywhere: the service, and whose calendar it is', async () => {
    crm.list.mockImplementation(async (_k: string, _l: string, calendarId: string) => (calendarId === 'cal-lee' ? [WITH_LEE] : calendarId === 'cal-initial' ? [APPT] : []))
    crm.get.mockImplementation(async (_k: string, id: string) => (id === WITH_LEE.id ? WITH_LEE : null))
    const listed = ((await call('list_appointments', {})).structuredContent as { appointments: Array<Record<string, unknown>> }).appointments
    expect(listed.map((a) => [a.service, a.practitioner])).toEqual(expect.arrayContaining([['Adjustment', 'Dr. Lee'], ['Initial visit', undefined]]))
    const booked = await call('book_appointment', { start: SLOT, service: 'adjustment', practitioner: 'Dr. Lee', phone: '+15550001111' })
    expect(booked.structuredContent).toMatchObject({ service: 'Adjustment', practitioner: 'Dr. Lee' })
    const moved = await call('move_appointment', { appointment_id: WITH_LEE.id, new_start: LATER })
    expect(moved.structuredContent).toMatchObject({ moved: true, service: 'Adjustment', practitioner: 'Dr. Lee' })
    const cancelled = await call('cancel_appointment', { appointment_id: WITH_LEE.id })
    expect(cancelled.structuredContent).toMatchObject({ cancelled: true, service: 'Adjustment', practitioner: 'Dr. Lee' })
  })

  it('forgets the remembered free times after a booking, a move and a cancellation, so a taken time is not offered again', async () => {
    await call('get_free_times', {})
    expect(crm.clear).not.toHaveBeenCalled()
    await call('book_appointment', { start: SLOT, service: 'initial', phone: '+15550001111' })
    expect(crm.clear).toHaveBeenCalledTimes(1)
    expect(crm.clear).toHaveBeenCalledWith('acc1')
    await call('move_appointment', { appointment_id: APPT.id, new_start: LATER })
    expect(crm.clear).toHaveBeenCalledTimes(2)
    await call('cancel_appointment', { appointment_id: APPT.id })
    expect(crm.clear).toHaveBeenCalledTimes(3)
    // A refusal changes nothing, so nothing is forgotten.
    crm.clear.mockClear()
    await call('book_appointment', { start: '2099-01-01T10:00:00Z', service: 'initial', phone: '+15550001111' })
    expect(crm.clear).not.toHaveBeenCalled()
  })

  it('says whose times a shared list holds, and that an empty day has no times', async () => {
    const all = (await call('get_free_times', {})).structuredContent as { services: Array<Record<string, unknown>> }
    expect(all.services.find((x) => x.service === 'adjustment')?.whose).toContain('at least one of the practitioners')
    expect(all.services.find((x) => x.service === 'initial')?.whose).toBeUndefined()
    expect(all.services.every((x) => x.noTimes === undefined)).toBe(true)
    // One practitioner asked for, on a day their calendar is closed.
    crm.free.mockResolvedValue({ payload: { bookable: true, timezone: 'America/New_York', services: [{ service: 'adjustment', label: 'Adjustment', practitioners: ['Dr. Lee', 'Dr. Kim'], practitioner: 'Dr. Lee', slots: [] }] }, outcome: 'ok' })
    const none = (await call('get_free_times', { day: DAY, practitioner: 'Dr. Lee' })).structuredContent as { services: Array<Record<string, unknown>> }
    expect(none.services[0].whose).toBeUndefined()
    expect(String(none.services[0].noTimes)).toMatch(/^There are no free times with Dr\. Lee on this day/)
    // One shared team calendar: the same two notes on the list itself.
    crm.free.mockResolvedValue({ payload: { bookable: true, timezone: 'America/New_York', practitioners: ['Dr. Lee', 'Dr. Kim'], slots: [] }, outcome: 'ok' })
    const team = (await call('get_free_times', { day: DAY })).structuredContent as Record<string, unknown>
    expect(String(team.whose)).toContain('at least one of the practitioners')
    expect(String(team.noTimes)).toMatch(/^There are no free times on this day/)
  })
})

describe('moving', () => {
  it('marks the contact as moved, then changes the time of the one appointment in place: nothing is booked anew or removed', async () => {
    const order: string[] = []
    crm.tag.mockImplementation(async () => void order.push('mark'))
    crm.update.mockImplementation(async () => void order.push('write the time the email prints'))
    crm.move.mockImplementation(async () => void order.push('change the time'))
    const out = await call('move_appointment', { appointment_id: APPT.id, new_start: LATER })
    expect(out.isError).toBe(false)
    expect(order).toEqual(['mark', 'write the time the email prints', 'change the time'])
    expect(crm.tag).toHaveBeenCalledWith('key1', 'contact1', [MOVED_TAG])
    expect(MOVED_TAG).toBe('appointment-moved')
    // The same length as before; the fixture has no end, so half an hour.
    expect(crm.move).toHaveBeenCalledWith('key1', APPT.id, { startTime: LATER, endTime: new Date(Date.parse(LATER) + 30 * 60_000).toISOString() })
    expect(crm.update).toHaveBeenCalledWith('key1', 'contact1', { customFields: [{ id: 'field-booking-time', value: expect.stringMatching(/^Initial visit - .+/) }] })
    expect(crm.note).toHaveBeenCalledWith('key1', 'contact1', expect.stringContaining('Appointment moved from'))
    expect(crm.create).not.toHaveBeenCalled()
    expect(crm.remove).not.toHaveBeenCalled()
    expect(crm.cancel).not.toHaveBeenCalled()
    // It is the same appointment: its id does not change.
    expect(out.structuredContent).toMatchObject({ moved: true, appointmentId: APPT.id, service: 'Initial visit' })
    expect(String(out.structuredContent.confirmation)).toContain('goes out for the new time')
    expect(mem.tables.connectorAction[0]).toMatchObject({ tool: 'move_appointment', kind: 'change', ok: true, targetId: APPT.id })
  })

  it('keeps the appointment’s own length, and writes the end with the same offset as the start', async () => {
    crm.get.mockResolvedValue({ ...APPT, endTime: new Date(Date.parse(SLOT) + 45 * 60_000).toISOString() })
    await call('move_appointment', { appointment_id: APPT.id, new_start: LATER })
    expect((crm.move.mock.calls[0][2] as { endTime: string }).endTime).toBe(new Date(Date.parse(LATER) + 45 * 60_000).toISOString())
    expect(laterIso('2027-01-12T14:00:00-07:00', 30 * 60_000)).toBe('2027-01-12T14:30:00-07:00')
    expect(laterIso('2027-01-12T23:45:00+05:30', 30 * 60_000)).toBe('2027-01-13T00:15:00+05:30')
    expect(laterIso('2027-01-12T21:00:00.000Z', 30 * 60_000)).toBe('2027-01-12T21:30:00.000Z')
  })

  it('keeps the practitioner where practitioners have a calendar each', async () => {
    crm.get.mockResolvedValue({ ...APPT, calendarId: 'cal-lee' })
    await call('move_appointment', { appointment_id: APPT.id, new_start: LATER })
    expect(crm.free).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ service: 'adjustment', practitioner: 'Dr. Lee' }))
    expect(crm.move).toHaveBeenCalledWith('key1', APPT.id, expect.objectContaining({ startTime: LATER }))
    expect(crm.create).not.toHaveBeenCalled()
  })

  it('changes nothing where the new time is not free, is the same, or the appointment no longer stands', async () => {
    const taken = new Date(FUTURE.getTime() + 7_200_000).toISOString()
    expect(String((await call('move_appointment', { appointment_id: APPT.id, new_start: taken })).structuredContent.error)).toContain('That time is not free')
    expect(String((await call('move_appointment', { appointment_id: APPT.id, new_start: SLOT })).structuredContent.error)).toContain('already at that time')
    crm.get.mockResolvedValue({ ...APPT, status: 'cancelled' })
    expect(String((await call('move_appointment', { appointment_id: APPT.id, new_start: LATER })).structuredContent.error)).toContain('cancelled or in the past')
    expect(crm.move).not.toHaveBeenCalled()
    expect(crm.tag).not.toHaveBeenCalled()
    expect(crm.create).not.toHaveBeenCalled()
    expect(crm.remove).not.toHaveBeenCalled()
  })

  it('takes the mark off again and writes the old time back when the calendar does not take the new time', async () => {
    crm.move.mockRejectedValue(new Error('GHL API error (400): slot is no longer available'))
    const out = await call('move_appointment', { appointment_id: APPT.id, new_start: LATER })
    expect(out.isError).toBe(true)
    expect(String(out.structuredContent.error)).toContain('did not take the new time')
    expect(String(out.structuredContent.error)).toContain('Nothing was changed')
    expect(JSON.stringify(out.structuredContent).match(VENDOR_NAMES)).toBeNull()
    expect(crm.untag).toHaveBeenCalledWith('key1', 'contact1', [MOVED_TAG])
    // The time the email prints: first the new one, then the old one again.
    expect(crm.update).toHaveBeenCalledTimes(2)
    expect(crm.note).not.toHaveBeenCalled()
    expect(crm.clear).not.toHaveBeenCalled()
  })

  it('never tells a new booking as a move: a mark left over is taken off before the booking', async () => {
    const order: string[] = []
    crm.untag.mockImplementation(async () => void order.push('take the mark off'))
    crm.create.mockImplementation(async () => (order.push('book'), { id: 'evtNEW22222' }))
    await call('book_appointment', { start: SLOT, service: 'initial', phone: '+15550001111' })
    expect(order).toEqual(['take the mark off', 'book'])
    expect(crm.untag).toHaveBeenCalledWith('key1', 'contact1', [MOVED_TAG])
    expect(crm.tag).not.toHaveBeenCalled()
  })
})

describe('cancelling', () => {
  it('marks the appointment as cancelled, never deletes it, and says whether the practice’s message goes out', async () => {
    const out = await call('cancel_appointment', { appointment_id: APPT.id })
    expect(out.isError).toBe(false)
    expect(crm.cancel).toHaveBeenCalledWith('key1', APPT.id)
    expect(crm.remove).not.toHaveBeenCalled()
    expect(crm.note).toHaveBeenCalledWith('key1', 'contact1', expect.stringContaining('cancelled through'))
    expect(String(out.structuredContent.messageToThePerson)).toContain('its message goes out to the person')
    expect(mem.tables.connectorAction[0]).toMatchObject({ tool: 'cancel_appointment', kind: 'change', ok: true, targetId: APPT.id })
    expect(JSON.stringify(mem.tables.connectorAction)).not.toContain('Jamie')
  })

  it('tells the account holder when the practice has no automation for cancelled appointments', async () => {
    // An automation that merely has "cancel" in its name is not the one.
    crm.workflows.mockResolvedValue(['Booking Confirmation', 'Membership cancelled'])
    const out = await call('cancel_appointment', { appointment_id: APPT.id })
    expect(String(out.structuredContent.messageToThePerson)).toContain('NO message goes out to the person')
  })

  it('does not cancel what is already cancelled or in the past', async () => {
    crm.get.mockResolvedValue({ ...APPT, status: 'cancelled' })
    expect(String((await call('cancel_appointment', { appointment_id: APPT.id })).structuredContent.error)).toContain('already cancelled')
    crm.get.mockResolvedValue({ ...APPT, startTime: '2020-01-01T10:00:00Z' })
    expect(String((await call('cancel_appointment', { appointment_id: APPT.id })).structuredContent.error)).toContain('in the past')
    expect(crm.cancel).not.toHaveBeenCalled()
  })
})

describe('several practitioners on one shared calendar', () => {
  const TEAM = [{ userId: 'user-lee', name: 'Dr. Ana Lee', firstName: 'Ana', lastName: 'Lee' }, { userId: 'user-kim', name: 'Dr. Jo Kim', firstName: 'Jo', lastName: 'Kim' }]
  // The free-times list of a practice with one calendar: no services, the practitioners by name, and the times of the one asked for.
  const flat = (practitioner?: string, slots = [SLOT, LATER]) => ({ payload: { bookable: true, timezone: 'America/New_York', practitioners: TEAM.map((m) => m.name), ...(practitioner ? { practitioner } : {}), slots: slots.map((s) => ({ startIso: s, label: 'x' })) }, outcome: 'ok' })
  beforeEach(() => {
    Object.assign(mem.tables.account[0], { agentBookingConfig: null, agentBookingCalendarId: 'cal-team' })
    crm.team.mockResolvedValue(TEAM)
    crm.free.mockImplementation(async (_acc: unknown, args: { practitioner?: string }) => flat(args.practitioner ? TEAM.find((m) => m.name.toLowerCase().includes(String(args.practitioner).toLowerCase().replace('dr. ', '')))?.name : undefined))
    crm.get.mockImplementation(async (_k: string, id: string) => (id === APPT.id ? { ...APPT, calendarId: 'cal-team', assignedUserId: 'user-kim' } : null))
    crm.list.mockResolvedValue([{ ...APPT, calendarId: 'cal-team', assignedUserId: 'user-kim' }])
  })

  it('assigns a booking to the practitioner asked for, and leaves it to the calendar when nobody is asked for', async () => {
    const out = await call('book_appointment', { start: SLOT, practitioner: 'Dr. Ana Lee', phone: '+15550001111' })
    expect(out.isError).toBe(false)
    expect(crm.free).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ practitioner: 'Dr. Ana Lee' }))
    expect(crm.create).toHaveBeenLastCalledWith('key1', expect.objectContaining({ calendarId: 'cal-team', assignedUserId: 'user-lee', startTime: SLOT }))
    expect(out.structuredContent).toMatchObject({ booked: true, practitioner: 'Dr. Ana Lee' })
    await call('book_appointment', { start: SLOT, phone: '+15550001111' })
    expect(crm.create.mock.calls.at(-1)![1]).not.toHaveProperty('assignedUserId')
  })

  it('shows who each appointment is with', async () => {
    const out = (await call('list_appointments', {})).structuredContent as { appointments: Array<Record<string, unknown>> }
    expect(out.appointments[0]).toMatchObject({ practitioner: 'Dr. Jo Kim' })
  })

  it('keeps the practitioner on a move when they are free at the new time', async () => {
    const out = await call('move_appointment', { appointment_id: APPT.id, new_start: LATER })
    expect(out.isError).toBe(false)
    expect(crm.free).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ practitioner: 'Dr. Jo Kim' }))
    // In place, and still with the same practitioner.
    expect(crm.move).toHaveBeenCalledWith('key1', APPT.id, expect.objectContaining({ startTime: LATER, assignedUserId: 'user-kim' }))
    expect(crm.create).not.toHaveBeenCalled()
    expect(out.structuredContent).toMatchObject({ moved: true, appointmentId: APPT.id, practitioner: 'Dr. Jo Kim' })
    expect(out.structuredContent).not.toHaveProperty('practitionerNote')
  })

  it('lets the calendar assign somebody when the practitioner is not free at the new time, and says so', async () => {
    // Dr. Kim has no free time then; the calendar as a whole has.
    crm.free.mockImplementation(async (_acc: unknown, args: { practitioner?: string }) => (args.practitioner ? flat('Dr. Jo Kim', []) : flat()))
    const out = await call('move_appointment', { appointment_id: APPT.id, new_start: LATER })
    expect(out.isError).toBe(false)
    // Only a new booking lets the calendar pick somebody else: new first, then the old one is removed. The contact
    // is marked all the same, so the person is told of a move.
    expect(crm.tag).toHaveBeenCalledWith('key1', 'contact1', [MOVED_TAG])
    expect(crm.move).not.toHaveBeenCalled()
    expect(crm.create.mock.calls.at(-1)![1]).not.toHaveProperty('assignedUserId')
    expect(crm.remove).toHaveBeenCalledWith('key1', APPT.id)
    expect(out.structuredContent).toMatchObject({ moved: true, appointmentId: 'evtNEW22222' })
    expect(String(out.structuredContent.practitionerNote)).toContain('Dr. Jo Kim is not free at the new time')
  })

  it('says so when, on that way, the new time is booked but the old appointment could not be removed', async () => {
    crm.free.mockImplementation(async (_acc: unknown, args: { practitioner?: string }) => (args.practitioner ? flat('Dr. Jo Kim', []) : flat()))
    crm.remove.mockRejectedValue(new Error('500'))
    const out = await call('move_appointment', { appointment_id: APPT.id, new_start: LATER })
    expect(out.isError).toBe(true)
    expect(String(out.structuredContent.error)).toContain('could not be removed and still stands')
    expect(out.structuredContent.newAppointmentId).toBe('evtNEW22222')
  })
})
