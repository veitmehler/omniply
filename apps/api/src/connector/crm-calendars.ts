/**
 * Client AI connector: the practice's appointments
 * (.plans/client-ai-connector.implementation-plan.md, section 4; phase 3; Veit's rulings of 2026-12-28).
 *
 * Five tools: the appointments of a period, the free times, and booking, moving and cancelling one.
 *
 * The rulings they follow:
 *  - WHICH CALENDARS: only the calendars set up as services for the AI receptionist ("otherwise that doesn't make
 *    sense and it's inconsistent"). Free times are the ones the AI receptionist itself would offer, from the same
 *    function, so the two never disagree.
 *  - FOR WHOM: only for a contact that already exists in the CRM. No tool here creates a contact.
 *  - WITH WHOM: a practitioner can be asked for wherever the AI receptionist offers the choice: where practitioners
 *    have a calendar each, and where several share one team calendar (the appointment is then assigned to the team
 *    member asked for). A move keeps the practitioner when they are free at the new time, as the receptionist does.
 *  - MOVING: as the booking assistant does it (ruling of 2026-12-09): the new time is booked first, as a new
 *    appointment, so the practice's own confirmation goes out for it; then the old one is removed and a note on
 *    the contact records the move.
 *  - CANCELLING: the appointment is marked as cancelled, not deleted, so it stays in the calendar's history, and
 *    the practice's automations run.
 *
 * What is deliberately NOT done: nothing is written into the AI receptionist's own record of bookings
 * (agent_appointments). That record feeds the dashboard's AI figures, and on demo accounts a clean-up job removes
 * the bookings it lists; an appointment the practice manages through its own assistant is neither.
 *
 * Confirmations are sent by the practice's own CRM automations, not by us. Each tool says what it knows will go
 * out, and says so plainly where it knows nothing will.
 *
 * WORDING: every sentence an assistant is given here is a draft for Veit's review. Never names the CRM vendor.
 */
import { prisma } from '@omniply/shared'
import type { Caller } from './store'
import type { ConnectorTool, ToolResult } from './tools'
import { CRM_NOT_CONNECTED, conversationOf, crmOf, isRefusal, withCrm } from './crm-conversations'
import { logger } from '../lib/logger'
import { availability, looksLikePhone, type McpAccount } from '../mcp/core'
import { clearBookingCacheFor, labelForSlot, localDayIso, poolMemberForBooking } from '../agent/booking'
import { crmConnectionIsDown } from './messages'
import { bookingTimeLabel } from '../agent/booking-note'
import { practitionersFor, type Practitioner } from '../agent/practitioners'
import { normalizePhoneE164 } from '../agent/phone'
import { normalizeBookingMode } from '../lib/booking/providers'
import { parseBookingServices, servicePools, servicesForMode, type BookingService, type ServicePool } from '../lib/booking/services'
import {
  cancelGhlAppointment,
  createGhlAppointment,
  addGhlContactTags,
  createGhlContactNote,
  moveGhlAppointment,
  removeGhlContactTags,
  deleteGhlCalendarEvent,
  findGhlContactIdByPhone,
  getBookingTimeFieldId,
  getGhlAppointment,
  getGhlContactBasics,
  listGhlAppointments,
  listPublishedGhlWorkflowNames,
  updateGhlContact,
  type GhlAppointment,
} from '../lib/ghl/client'

const refuse = (message: string, more: Record<string, unknown> = {}): ToolResult => ({ structured: { error: message, ...more }, isError: true })

export const NOT_IN_CRM = 'Appointments for this practice are not booked in your Omniply CRM calendars, so they cannot be managed from here.'
export const BOOKING_OFF = 'Direct booking is not switched on for this practice, so there are no appointments to manage from here. It is switched on in the settings of the AI receptionist.'
export const NO_CALENDARS = 'No calendar is set up for bookings in this account yet. That is done in the settings of the AI receptionist.'
const NO_SUCH_APPOINTMENT = 'There is no appointment with this id in the calendars of this practice. Use list_appointments to see the ids.'

interface Setup {
  account: McpAccount
  crm: { apiKey: string; locationId: string }
  timezone: string | null
  countryCode: string | null
  /** The calendars set up as services, by calendar id. A practice with one calendar has one entry without a key. */
  calendars: Array<{ key: string; label: string; calendarId: string }>
  services: BookingService[] | null
  pools: ServicePool[]
  /** One shared calendar with several team members: the practitioners who can be asked for. Empty otherwise. */
  team: Practitioner[]
}

/** The practice's booking set-up, as the AI receptionist has it. A refusal where there is nothing to manage here. */
async function setupOf(caller: Caller): Promise<Setup | ToolResult> {
  const row = await prisma.account.findUnique({
    where: { id: caller.accountId },
    select: { id: true, ownerUserId: true, name: true, vertical: true, agentBookingMode: true, agentBookingCalendarId: true, agentBookingConfig: true },
  })
  if (!row?.ownerUserId) return refuse(CRM_NOT_CONNECTED)
  const mode = normalizeBookingMode(row.agentBookingMode)
  if (mode === 'off') return refuse(BOOKING_OFF)
  if (mode !== 'direct-ghl') return refuse(NOT_IN_CRM)
  const services = servicesForMode(parseBookingServices(row.agentBookingConfig), mode)
  const calendars = services ? services.map((s) => ({ key: s.key, label: s.label, calendarId: s.calendarId })) : row.agentBookingCalendarId ? [{ key: '', label: 'Appointments', calendarId: row.agentBookingCalendarId }] : []
  if (!calendars.length) return refuse(NO_CALENDARS)
  const crm = await crmOf(caller)
  if (isRefusal(crm)) return crm
  const [settings, brand] = await Promise.all([
    prisma.settings.findUnique({ where: { userId: row.ownerUserId }, select: { socialTimezone: true } }),
    prisma.brandSettings.findFirst({ where: { userId: row.ownerUserId }, select: { organizationCountryCode: true } }),
  ])
  return {
    account: { id: row.id, ownerUserId: row.ownerUserId, name: row.name, vertical: row.vertical } as McpAccount,
    crm,
    timezone: settings?.socialTimezone ?? null,
    countryCode: brand?.organizationCountryCode ?? null,
    calendars,
    services,
    pools: servicePools(services),
    team: services ? [] : await practitionersFor(row.id, row.ownerUserId, calendars[0].calendarId),
  }
}

const STATUS_WORDS: Record<string, string> = { confirmed: 'booked', new: 'booked, not yet confirmed', cancelled: 'cancelled', showed: 'attended', noshow: 'did not attend', invalid: 'not valid', completed: 'attended', active: 'booked' }
const statusWords = (s: string | null): string => STATUS_WORDS[String(s ?? '').toLowerCase()] ?? 'booked'
const stillStands = (a: GhlAppointment, now: number): boolean => ['confirmed', 'new', 'active', ''].includes(String(a.status ?? '').toLowerCase()) && Date.parse(a.startTime) > now

const DAY = /^\d{4}-\d{2}-\d{2}$/
const MAX_DAYS = 31

/**
 * How an appointment's calendar reads in every tool: the service, and where practitioners have a calendar each,
 * whose calendar it is. The same two words as get_free_times and book_appointment use (2026-12-29: the list, a move
 * and a cancel called the practitioner the "service", a booking called the visit type the "service").
 */
function calledFor(setup: Setup, calendar: { key: string; label: string }): { service: string; practitioner: string | null } {
  const pool = setup.pools.find((p) => p.members.some((m) => m.key === calendar.key))
  return pool ? { service: pool.label, practitioner: calendar.label } : { service: calendar.label, practitioner: null }
}

const listAppointments: ConnectorTool = {
  name: 'list_appointments',
  title: 'List appointments',
  description:
    'Lists the appointments in the practice’s booking calendars for a period: when, which service, with whom, and whether each still stands. Default is today and the next seven days; at most 31 days. Use it when the account holder asks what is booked, and to get the id that move_appointment and cancel_appointment need.',
  scope: 'calendars',
  kind: 'read',
  inputSchema: {
    type: 'object',
    properties: { from: { type: 'string', description: 'First day, YYYY-MM-DD. Default today.' }, to: { type: 'string', description: 'Last day, YYYY-MM-DD. Default seven days after "from".' } },
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const setup = await setupOf(caller)
    if (isRefusal(setup)) return setup
    const now = Date.now()
    const from = typeof args.from === 'string' && DAY.test(args.from) ? Date.parse(`${args.from}T00:00:00Z`) : now
    if (typeof args.from === 'string' && !DAY.test(args.from)) return refuse('"from" must be a date written YYYY-MM-DD.')
    if (typeof args.to === 'string' && !DAY.test(args.to)) return refuse('"to" must be a date written YYYY-MM-DD.')
    const to = typeof args.to === 'string' ? Date.parse(`${args.to}T23:59:59Z`) : from + 7 * 86_400_000
    if (!(to > from)) return refuse('"to" must be after "from".')
    if (to - from > MAX_DAYS * 86_400_000) return refuse(`A period of at most ${MAX_DAYS} days can be listed at once.`)

    const read = await withCrm(async () => {
      const perCalendar = await Promise.all(setup.calendars.map(async (c) => (await listGhlAppointments(setup.crm.apiKey, setup.crm.locationId, c.calendarId, from, to)).map((a) => ({ a, called: calledFor(setup, c) }))))
      const all = perCalendar.flat().sort((x, y) => Date.parse(x.a.startTime) - Date.parse(y.a.startTime))
      // Who each one is with: the contact's name, read once per contact.
      const ids = [...new Set(all.map((x) => x.a.contactId).filter((id): id is string => !!id))].slice(0, 60)
      const names = new Map<string, string | null>()
      await Promise.all(ids.map(async (id) => names.set(id, (await getGhlContactBasics(setup.crm.apiKey, id)).name)))
      return { all, names }
    })
    if (isRefusal(read)) return read
    return {
      structured: {
        timezone: setup.timezone,
        appointments: read.all.map(({ a, called }) => ({
          id: a.id,
          when: labelForSlot(a.startTime, setup.timezone),
          startIso: a.startTime,
          service: called.service,
          ...((setup.team.find((m) => m.userId === a.assignedUserId)?.name ?? called.practitioner) ? { practitioner: setup.team.find((m) => m.userId === a.assignedUserId)?.name ?? called.practitioner } : {}),
          with: (a.contactId ? read.names.get(a.contactId) : null) ?? a.title ?? 'Unknown contact',
          state: statusWords(a.status),
          canBeMovedOrCancelled: stillStands(a, now),
        })),
      },
    }
  },
}

const SHARED_TIMES = 'These times are free with at least one of the practitioners listed, not with each of them. Pass practitioner to see one person’s own free times.'
const noTimesOn = (who: string | null): string => `There are no free times${who ? ` with ${who}` : ''} on this day: the calendar is closed then, or fully booked. Leave out day to see the next days that have free times.`

const getFreeTimes: ConnectorTool = {
  name: 'get_free_times',
  title: 'See free times',
  description:
    'Returns the free appointment times of the practice’s booking calendars, exactly as the practice’s AI receptionist would offer them: per service, with the practitioners where a service has several. Without a day it returns a selection of the next days; pass a day (YYYY-MM-DD) for every free time of that day. book_appointment and move_appointment only take a time from this list.',
  scope: 'calendars',
  kind: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      service: { type: 'string', description: 'A service’s code from an earlier answer of this tool. Leave out to see every service.' },
      day: { type: 'string', description: 'One day, YYYY-MM-DD, for every free time of that day.' },
      practitioner: { type: 'string', description: 'A practitioner’s name, where the answer lists practitioners.' },
    },
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const setup = await setupOf(caller)
    if (isRefusal(setup)) return setup
    const out = await withCrm(() => availability(setup.account, { service: args.service, day: args.day, practitioner: args.practitioner }))
    if (isRefusal(out)) return out
    if (out.isError) return refuse(String(out.payload.error ?? 'The free times could not be read.'))
    if (out.payload.bookable === false) return { structured: { bookable: false, note: 'Direct booking is not switched on for this practice, so there are no free times to show.' } }
    // The answer was written for a patient's assistant: its two notes are replaced by ours.
    const { note: _note, hint: _hint, ...rest } = out.payload
    // Two things an assistant cannot see from a bare list: whose times these are where several practitioners share
    // a service, and that an empty day is a day without times (not a failure).
    const day = typeof args.day === 'string' ? args.day : null
    type Listed = { practitioners?: unknown; practitioner?: unknown; slots?: unknown }
    const said = (l: Listed): Record<string, string> => ({
      ...(Array.isArray(l.practitioners) && l.practitioners.length > 1 && !l.practitioner ? { whose: SHARED_TIMES } : {}),
      ...(day && Array.isArray(l.slots) && !l.slots.length ? { noTimes: noTimesOn(typeof l.practitioner === 'string' ? l.practitioner : null) } : {}),
    })
    const shown = Array.isArray(rest.services) ? { ...rest, services: (rest.services as Listed[]).map((sv) => ({ ...sv, ...said(sv) })) } : { ...rest, ...said(rest as Listed) }
    return { structured: { ...shown, note: 'To book or move, use one exact startIso from these lists, with its service. Pass day (YYYY-MM-DD) to see every free time of one day.' } }
  },
}

interface Offered {
  startIso: string
  serviceKey: string | null
  label: string | null
  /** The team member the time was asked for, by the name the free-times list knows them (one shared calendar). */
  teamMember: string | null
}

/** The time asked for, as the free-times list offers it for that service on that day. Null where it is not on offer. */
async function offeredTime(setup: Setup, service: string | null, start: string, practitioner: string | null): Promise<Offered | { error: string }> {
  const at = Date.parse(start)
  if (Number.isNaN(at)) return { error: 'The start time must be an exact startIso from get_free_times.' }
  if (at <= Date.now()) return { error: 'That time is in the past.' }
  const day = localDayIso(start, setup.timezone)
  const out = await availability(setup.account, { service: service ?? undefined, day: day ?? undefined, practitioner: practitioner ?? undefined })
  if (out.isError) return { error: String(out.payload.error ?? 'The free times could not be read.') }
  if (out.payload.bookable === false) return { error: 'Direct booking is not switched on for this practice.' }
  type Slot = { startIso: string }
  const lists = Array.isArray(out.payload.services)
    ? (out.payload.services as Array<{ service: string; label: string; slots: Slot[] }>).map((s) => ({ key: s.service as string | null, label: s.label as string | null, slots: s.slots }))
    : [{ key: null as string | null, label: null as string | null, slots: (out.payload.slots as Slot[] | undefined) ?? [] }]
  if (lists.length > 1 && !service) return { error: `Say which service: ${lists.map((l) => l.key).join(', ')}.` }
  const list = service ? lists.find((l) => l.key === service) : lists[0]
  const hit = list?.slots.find((s) => Date.parse(s.startIso) === at)
  if (!list || !hit) return { error: 'That time is not free. Call get_free_times with the day and use an exact startIso from its list.' }
  return { startIso: hit.startIso, serviceKey: list.key, label: list.label, teamMember: !Array.isArray(out.payload.services) && typeof out.payload.practitioner === 'string' ? out.payload.practitioner : null }
}

/** The calendar an offered time is booked on: the service's own, or within a group of practitioners the one named or the one with the most room. */
async function calendarFor(setup: Setup, offered: Offered, practitioner: string | null): Promise<{ calendarId: string; with: string | null; assignedUserId?: string } | { error: string }> {
  if (!setup.services) {
    // One shared calendar: the appointment is assigned to the team member asked for; without one the calendar assigns.
    const member = offered.teamMember ? setup.team.find((m) => m.name === offered.teamMember) : null
    if (offered.teamMember && !member) return { error: 'That practitioner could not be found on the calendar any more. Call get_free_times again.' }
    return { calendarId: setup.calendars[0].calendarId, with: member?.name ?? null, ...(member ? { assignedUserId: member.userId } : {}) }
  }
  const direct = setup.services.find((s) => s.key === offered.serviceKey)
  if (direct) return { calendarId: direct.calendarId, with: setup.pools.some((p) => p.members.some((m) => m.key === direct.key)) ? direct.label : null }
  const pool = setup.pools.find((p) => p.key === offered.serviceKey)
  if (!pool) return { error: 'That service is not set up for booking here.' }
  const named = practitioner ? pool.members.find((m) => m.label.toLowerCase() === practitioner.trim().toLowerCase()) : null
  if (practitioner && !named) return { error: `There is no practitioner of that name for this service. Practitioners: ${pool.members.map((m) => m.label).join(', ')}.` }
  const member = named ?? (await poolMemberForBooking(setup.account.id, setup.account.ownerUserId!, pool, offered.startIso))
  if (!member) return { error: 'No practitioner is free at that time any more. Call get_free_times again.' }
  return { calendarId: member.calendarId, with: member.label }
}

/** What the practice's own automations send after a booking, said as what we know (as the booking connector does). */
async function confirmationNote(setup: Setup, contactId: string, moved = false): Promise<string> {
  const [voice, basics] = await Promise.all([
    prisma.voiceAgentConfig.findUnique({ where: { accountId: setup.account.id }, select: { voiceSmsAvailable: true } }).catch(() => null),
    getGhlContactBasics(setup.crm.apiKey, contactId),
  ])
  const parts = [voice?.voiceSmsAvailable && basics.phone ? 'a text to the phone number on file' : null, basics.email ? 'an email to the address on file' : null].filter(Boolean)
  return parts.length
    ? `The practice’s own confirmation goes out ${moved ? 'for the new time' : 'to the person'}: ${parts.join(' and ')}.`
    : 'No written confirmation goes out by itself for this contact: there is no working text line or no email address on file. Tell the account holder, so that they can let the person know.'
}

/**
 * The contact's "Booking Time" field, as the AI receptionist writes it after every booking and move: the practice's
 * confirmation email prints this field. Left unwritten, the email for a booking made here would show the time of an
 * earlier booking, or none. A failure here does not undo the booking.
 */
async function writeBookingTime(setup: Setup, contactId: string, calendarId: string, startIso: string): Promise<void> {
  try {
    const service = setup.services ? setup.calendars.find((c) => c.calendarId === calendarId) : null
    const fieldId = await getBookingTimeFieldId(setup.crm.apiKey, setup.crm.locationId)
    if (fieldId) await updateGhlContact(setup.crm.apiKey, contactId, { customFields: [{ id: fieldId, value: bookingTimeLabel(service?.label, labelForSlot(startIso, setup.timezone)) }] })
  } catch (err) {
    logger.warn({ err, accountId: setup.account.id }, '[connector] the booking-time field could not be written (the appointment is booked)')
  }
}

const START = { type: 'string', description: 'An exact startIso from get_free_times.' }

const bookAppointment: ConnectorTool = {
  name: 'book_appointment',
  title: 'Book an appointment',
  description:
    'Books an appointment in one of the practice’s booking calendars for a contact that already exists in the practice’s Omniply CRM. Say who by the phone number on file, or by the id of a conversation with them (from list_conversations). It cannot create a new contact. The time must be an exact startIso from get_free_times. The practice’s own confirmation is then sent to the person. Before you call this, tell the account holder the service, the time and the person, and book only after they say yes.',
  scope: 'calendars',
  kind: 'change',
  reachesOutside: true,
  inputSchema: {
    type: 'object',
    properties: {
      start: START,
      service: { type: 'string', description: 'The service’s code from get_free_times. Needed where the practice has more than one service.' },
      practitioner: { type: 'string', description: 'A practitioner’s name from get_free_times, where it lists practitioners. Optional: without it the practice’s calendar assigns one.' },
      phone: { type: 'string', description: 'The phone number the contact has on file.' },
      conversation_id: { type: 'string', description: 'Instead of a phone number: the id of a conversation with the contact.' },
    },
    required: ['start'],
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const setup = await setupOf(caller)
    if (isRefusal(setup)) return setup
    const service = typeof args.service === 'string' && args.service.trim() ? args.service.trim().toLowerCase() : null
    const practitioner = typeof args.practitioner === 'string' && args.practitioner.trim() ? args.practitioner.trim().slice(0, 80) : null

    const done = await withCrm(async () => {
      // Who: a contact the CRM already has. Nothing here creates one.
      let contactId: string | null = null
      if (typeof args.conversation_id === 'string' && args.conversation_id) {
        contactId = (await conversationOf(setup.crm, args.conversation_id))?.contactId ?? null
        if (!contactId) return refuse('There is no conversation with this id in your Omniply CRM. Nothing was booked.')
      } else if (typeof args.phone === 'string' && args.phone.trim()) {
        if (!looksLikePhone(args.phone)) return refuse('That is not a valid phone number. Nothing was booked.')
        contactId = await findGhlContactIdByPhone(setup.crm.apiKey, setup.crm.locationId, normalizePhoneE164(args.phone, setup.countryCode))
        if (!contactId) return refuse('No contact with this phone number exists in your Omniply CRM. A new contact is added in the CRM itself; it cannot be created from here. Nothing was booked.')
      } else {
        return refuse('Say who the appointment is for: the phone number on file, or the id of a conversation with them. Nothing was booked.')
      }
      const offered = await offeredTime(setup, service, String(args.start ?? ''), practitioner)
      if ('error' in offered) return refuse(`${offered.error} Nothing was booked.`)
      const where = await calendarFor(setup, offered, practitioner)
      if ('error' in where) return refuse(`${where.error} Nothing was booked.`)
      const basics = await getGhlContactBasics(setup.crm.apiKey, contactId)
      // A new booking is never told as a move: a mark left over from an earlier move is taken off first.
      await removeGhlContactTags(setup.crm.apiKey, contactId, [MOVED_TAG]).catch(() => {})
      const event = await createGhlAppointment(setup.crm.apiKey, { calendarId: where.calendarId, locationId: setup.crm.locationId, contactId, startTime: offered.startIso, title: basics.name ?? 'Appointment', ...(where.assignedUserId ? { assignedUserId: where.assignedUserId } : {}) })
      if (!event.id) throw new Error('the calendar returned no id for the new appointment')
      // The time just taken must not be offered again: the free times are kept for a minute (as the receptionist does).
      clearBookingCacheFor(setup.account.id)
      await writeBookingTime(setup, contactId, where.calendarId, offered.startIso)
      // Where a booking came from is a note on the contact (Veit, 2026-12-30), not part of the appointment's name,
      // which the calendar and every message about the appointment would repeat.
      await createGhlContactNote(setup.crm.apiKey, contactId, `📅 Appointment booked for ${labelForSlot(offered.startIso, setup.timezone)} through the practice’s AI assistant connection.`).catch(() => {})
      return { event, offered, where, name: basics.name, contactId }
    })
    if (isRefusal(done)) return done
    const when = labelForSlot(done.offered.startIso, setup.timezone)
    return {
      structured: {
        booked: true,
        appointmentId: done.event.id,
        when,
        ...(done.offered.label ? { service: done.offered.label } : {}),
        ...(done.where.with ? { practitioner: done.where.with } : {}),
        for: done.name ?? 'the contact',
        confirmation: await confirmationNote(setup, done.contactId),
      },
      // What was booked and when is kept; for whom is not.
      note: { summary: `Booked an appointment${done.offered.label ? ` (${done.offered.label})` : ''} for ${when}`, targetKind: 'appointment', targetId: done.event.id ?? undefined },
    }
  },
}

/** An appointment of one of the practice's booking calendars, or null. Another practice's id, or another calendar's, finds nothing. */
async function appointmentOf(setup: Setup, id: unknown): Promise<{ a: GhlAppointment; calendar: Setup['calendars'][number] } | null> {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{6,80}$/.test(id)) return null
  const a = await getGhlAppointment(setup.crm.apiKey, id)
  const calendar = a ? setup.calendars.find((c) => c.calendarId === a.calendarId) : undefined
  return a && calendar ? { a, calendar } : null
}

/**
 * The mark on a contact whose appointment is being moved. The practice's "Booking Confirmation" automation reads it:
 * with the mark it tells the person the appointment has moved and takes the mark off; without it, it confirms a
 * booking. The CRM itself has no signal for a move (asked 2026-12-30: an appointment's states are new, confirmed,
 * cancelled, showed, noshow and invalid, and a changed time runs the confirmation again).
 */
export const MOVED_TAG = 'appointment-moved'

/** A time some milliseconds after another, written with the same offset as that one. Pure. */
export function laterIso(startIso: string, addMs: number): string {
  const at = Date.parse(startIso) + addMs
  const m = /([+-])(\d{2}):?(\d{2})$/.exec(startIso)
  if (!m) return new Date(at).toISOString()
  const offsetMin = (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]))
  return `${new Date(at + offsetMin * 60_000).toISOString().slice(0, 19)}${m[1]}${m[2]}:${m[3]}`
}

const APPOINTMENT_ID = { type: 'string', description: 'The appointment’s id from list_appointments.' }

const moveAppointment: ConnectorTool = {
  name: 'move_appointment',
  title: 'Move an appointment',
  description:
    'Moves one appointment of the practice’s booking calendars to another free time of the same service. It stays the same appointment; only its time changes. The practice’s own message about the new time then goes out to the person. The new time must be an exact startIso from get_free_times. Before you call this, tell the account holder which appointment moves from when to when, and that the person is sent a message about it, and move it only after they say yes.',
  scope: 'calendars',
  kind: 'change',
  reachesOutside: true,
  inputSchema: { type: 'object', properties: { appointment_id: APPOINTMENT_ID, new_start: START }, required: ['appointment_id', 'new_start'], additionalProperties: false },
  run: async (caller, args) => {
    const setup = await setupOf(caller)
    if (isRefusal(setup)) return setup
    const done = await withCrm(async () => {
      const found = await appointmentOf(setup, args.appointment_id)
      if (!found) return refuse(NO_SUCH_APPOINTMENT)
      const { a, calendar } = found
      if (!stillStands(a, Date.now())) return refuse('That appointment is cancelled or in the past, so it cannot be moved. Nothing was changed.')
      if (!a.contactId) return refuse('That appointment has no contact, so it cannot be moved from here. Nothing was changed.')
      // The same service, and where practitioners have a calendar each, the same practitioner.
      const pool = setup.pools.find((p) => p.members.some((m) => m.key === calendar.key))
      // On one shared calendar the team member who has the appointment keeps it when free at the new time; when
      // not, the time is taken as the calendar offers it and the calendar assigns somebody (as the receptionist does).
      const holder = setup.team.find((m) => m.userId === a.assignedUserId) ?? null
      let offered = await offeredTime(setup, pool ? pool.key : calendar.key || null, String(args.new_start ?? ''), pool ? calendar.label : (holder?.name ?? null))
      if ('error' in offered && holder) offered = await offeredTime(setup, null, String(args.new_start ?? ''), null)
      if ('error' in offered) return refuse(`${offered.error} Nothing was changed.`)
      const keeps = holder && offered.teamMember === holder.name ? holder : null
      if (Date.parse(offered.startIso) === Date.parse(a.startTime)) return refuse('The appointment is already at that time.')
      const from = labelForSlot(a.startTime, setup.timezone)
      const to = labelForSlot(offered.startIso, setup.timezone)
      const called = calledFor(setup, calendar)
      // The mark by which the practice's automation tells a move from a first booking (Veit, 2026-12-30): with it
      // the person is told "moved", not "you're booked" a second time. The automation takes the mark off again.
      await addGhlContactTags(setup.crm.apiKey, a.contactId, [MOVED_TAG]).catch((err) => logger.warn({ err, accountId: setup.account.id }, '[connector] the mark for a moved appointment could not be set'))
      const unmark = () => removeGhlContactTags(setup.crm.apiKey, a.contactId!, [MOVED_TAG]).catch(() => {})

      if (holder && !keeps) {
        // One shared calendar, and the practitioner is not free then: only a new booking lets the calendar assign
        // somebody else. New first: a move that fails half-way leaves an appointment too many, never none.
        let event: { id: string | null }
        try {
          event = await createGhlAppointment(setup.crm.apiKey, { calendarId: calendar.calendarId, locationId: setup.crm.locationId, contactId: a.contactId, startTime: offered.startIso, title: a.title ?? undefined })
        } catch (err) {
          await unmark()
          throw err
        }
        if (!event.id) throw new Error('the calendar returned no id for the new appointment')
        clearBookingCacheFor(setup.account.id)
        await writeBookingTime(setup, a.contactId, calendar.calendarId, offered.startIso)
        let oldRemoved = true
        try {
          await deleteGhlCalendarEvent(setup.crm.apiKey, a.id)
        } catch (err) {
          oldRemoved = false
          logger.error({ err, accountId: setup.account.id, appointmentId: a.id }, '[connector] the old appointment of a move could not be removed')
        }
        clearBookingCacheFor(setup.account.id)
        await createGhlContactNote(setup.crm.apiKey, a.contactId, `🔁 Appointment moved from ${from} to ${to} through the practice’s AI assistant connection.`).catch(() => {})
        return { id: event.id, from, to, oldRemoved, contactId: a.contactId, called, practitioner: null as string | null, practitionerMayChange: holder.name as string | null }
      }

      // The usual way: the one appointment keeps its place in the calendar, only its time changes. The time the
      // practice's email prints is written first, so that the message about the move carries the new time.
      const length = a.endTime && Date.parse(a.endTime) > Date.parse(a.startTime) ? Date.parse(a.endTime) - Date.parse(a.startTime) : 30 * 60_000
      await writeBookingTime(setup, a.contactId, calendar.calendarId, offered.startIso)
      try {
        await moveGhlAppointment(setup.crm.apiKey, a.id, { startTime: offered.startIso, endTime: laterIso(offered.startIso, length), ...(keeps ? { assignedUserId: keeps.userId } : {}) })
      } catch (err) {
        // Nothing moved: the mark comes off and the old time is written back, so that nothing later reads as a move.
        await unmark()
        await writeBookingTime(setup, a.contactId, calendar.calendarId, a.startTime)
        if (crmConnectionIsDown(err instanceof Error ? err.message : String(err))) throw err
        logger.warn({ err, accountId: setup.account.id, appointmentId: a.id }, '[connector] the calendar did not take a new time for an appointment')
        return refuse('The calendar did not take the new time: it may have been taken a moment ago. Nothing was changed. Call get_free_times again.')
      }
      // The old time is free again, the new one is taken.
      clearBookingCacheFor(setup.account.id)
      await createGhlContactNote(setup.crm.apiKey, a.contactId, `🔁 Appointment moved from ${from} to ${to} through the practice’s AI assistant connection.`).catch(() => {})
      return { id: a.id, from, to, oldRemoved: true, contactId: a.contactId, called, practitioner: keeps?.name ?? null, practitionerMayChange: null as string | null }
    })
    if (isRefusal(done)) return done
    const note = { summary: `Moved an appointment from ${done.from} to ${done.to}`, targetKind: 'appointment' as const, targetId: done.id }
    if (!done.oldRemoved) {
      return {
        structured: { error: `The new time (${done.to}) is booked, but the old appointment (${done.from}) could not be removed and still stands. Tell the account holder to remove it in the calendar.`, newAppointmentId: done.id },
        isError: true,
        note,
      }
    }
    return {
      structured: {
        moved: true,
        appointmentId: done.id,
        from: done.from,
        to: done.to,
        service: done.called.service,
        ...((done.practitioner ?? done.called.practitioner) ? { practitioner: done.practitioner ?? done.called.practitioner } : {}),
        ...(done.practitionerMayChange ? { practitionerNote: `${done.practitionerMayChange} is not free at the new time, so the calendar assigns another practitioner. Tell the account holder.` } : {}),
        confirmation: await confirmationNote(setup, done.contactId, true),
      },
      note,
    }
  },
}

/**
 * The name by which a practice's automation for a cancelled appointment is found (Veit, 2026-12-29: it is called
 * "Booking Cancellation" in the snapshot). Any name that merely contains "cancel" is not enough: a practice may
 * have an automation for a cancelled subscription, and the tool would then promise a message that never goes out.
 */
export const CANCEL_AUTOMATION = /booking cancell?ation/i

const cancelAppointment: ConnectorTool = {
  name: 'cancel_appointment',
  title: 'Cancel an appointment',
  description:
    'Cancels one appointment of the practice’s booking calendars. It is marked as cancelled and stays in the calendar’s history; it is not deleted. The answer says whether the practice’s own cancellation message goes out to the person. Before you call this, tell the account holder which appointment is cancelled, and cancel it only after they say yes.',
  scope: 'calendars',
  kind: 'change',
  reachesOutside: true,
  inputSchema: { type: 'object', properties: { appointment_id: APPOINTMENT_ID }, required: ['appointment_id'], additionalProperties: false },
  run: async (caller, args) => {
    const setup = await setupOf(caller)
    if (isRefusal(setup)) return setup
    const done = await withCrm(async () => {
      const found = await appointmentOf(setup, args.appointment_id)
      if (!found) return refuse(NO_SUCH_APPOINTMENT)
      const { a, calendar } = found
      if (String(a.status ?? '').toLowerCase() === 'cancelled') return refuse('That appointment is already cancelled.')
      if (!stillStands(a, Date.now())) return refuse('That appointment is in the past, so it cannot be cancelled from here. Nothing was changed.')
      await cancelGhlAppointment(setup.crm.apiKey, a.id)
      // The time is free again.
      clearBookingCacheFor(setup.account.id)
      const when = labelForSlot(a.startTime, setup.timezone)
      if (a.contactId) await createGhlContactNote(setup.crm.apiKey, a.contactId, `❌ Appointment of ${when} cancelled through the practice’s AI assistant connection.`).catch(() => {})
      const automations = await listPublishedGhlWorkflowNames(setup.crm.apiKey, setup.crm.locationId)
      return { a, when, called: calledFor(setup, calendar), tellsThePerson: automations.some((n) => CANCEL_AUTOMATION.test(n)) }
    })
    if (isRefusal(done)) return done
    return {
      structured: {
        cancelled: true,
        appointmentId: done.a.id,
        when: done.when,
        service: done.called.service,
        ...(done.called.practitioner ? { practitioner: done.called.practitioner } : {}),
        messageToThePerson: done.tellsThePerson
          ? 'The practice has an automation for cancelled appointments, so its message goes out to the person.'
          : 'This practice has no automation for cancelled appointments, so NO message goes out to the person. Tell the account holder, so that they can let the person know.',
      },
      note: { summary: `Cancelled the appointment of ${done.when}`, targetKind: 'appointment', targetId: done.a.id },
    }
  },
}

export const CALENDAR_TOOLS: ConnectorTool[] = [listAppointments, getFreeTimes, bookAppointment, moveAppointment, cancelAppointment]
