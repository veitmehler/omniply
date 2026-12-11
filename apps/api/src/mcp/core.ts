/**
 * What an AI agent can do at ONE practice, whichever door it came through: the practice's own agent link
 * (POST /mcp/:token, mcp/routes.ts) or the platform connector that reaches every practice (POST /mcp,
 * mcp/platform.ts; plan muse-connector). Every function here is a thin layer over the chat assistant's own code:
 * the same list of times, the same booking step, the same rules.
 *
 * Veit's rulings of 2026-12-10 for the connector:
 *   - a booking gets a reference (our booking record's id) for AGENTS; chat and phone stay without a number;
 *   - an agent may MOVE a booking with the reference and the phone number it was made under, by the rules of the
 *     chat (the new time is booked first, the old appointment is removed, the practitioner stays when free);
 *     cancelling stays with the practice;
 *   - practitioners with a calendar each are ONE appointment with an optional practitioner, as in the chat.
 */
import { prisma } from '@omniply/shared'
import { logger } from '../lib/logger'
import { bookingInfoFor, labelForSlot, localDayIso, type BookingInfo, type OfferedSlot } from '../agent/booking'
import { executeAgentLinkCallback, executeBooking, type BookingOutcome } from '../agent/actions'
import type { AgentContext } from '../agent/context'
import type { AgentAction } from '../agent/tools'
import { normalizePhoneE164 } from '../agent/phone'
import { resolveMember, type ChoiceMember } from '../agent/practitioner-choice'
import { keepPractitioner } from '../agent/move'
import { PhoneOnFileUnderAnotherName, sameNameAsWritten } from '../agent/identity'
import { isDirectMode, normalizeBookingMode, providerFor, type AppointmentStatus } from '../lib/booking'
import { parseBookingServices, servicePools, servicesForMode, serviceProviderTarget } from '../lib/booking/services'
import { getGhlCredentials } from '../lib/ghl/settings'
import { addGhlContactTags, fetchGhlThreadForContact, getGhlContactBasics, listPublishedGhlWorkflowNames, updateGhlContact } from '../lib/ghl/client'
import { sendFailureAlert } from '../lib/alerts'

export type McpAccount = {
  id: string
  ownerUserId: string | null
  name: string | null
  vertical: string | null
}

/** One tool's answer: what the agent is given, whether it is an error, and a word for our own log. */
export interface ToolAnswer {
  payload: Record<string, unknown>
  isError?: boolean
  outcome: string
}
const fail = (error: string, outcome = 'refused', extra: Record<string, unknown> = {}): ToolAnswer => ({ payload: { error, ...extra }, isError: true, outcome })

export interface CallCtx {
  account: McpAccount
  conversationId: string
  /** 'mcp' for a practice's own link, else the platform key's name ('muse'). */
  source: string
}

type BookAction = Extract<AgentAction, { type: 'book_appointment' }>
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
/**
 * A person's name as an agent may hand it over: letters of any script, spaces, apostrophes, hyphens, periods and
 * commas, with at least two letters. In the attack tests of 2026-12-11 "<script>alert(1)</script>" was accepted
 * as a name and written onto the practice's contact.
 */
const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M}\s.,'’‘-]*$/u
export const looksLikeName = (name: string): boolean => NAME_RE.test(name) && (name.match(/\p{L}/gu) ?? []).length >= 2
/** What a phone number needs at the least: seven digits, and no more than a number can have. */
export const looksLikePhone = (phone: string): boolean => {
  const digits = phone.replace(/\D/g, '').length
  return digits >= 7 && digits <= 15
}
const NAME_REFUSED = "name must be the person's name, written in letters."
const str = (v: unknown, max = 200): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')

export async function agentCtxFor(account: McpAccount): Promise<AgentContext> {
  const [brand, settings] = await Promise.all([
    prisma.brandSettings.findFirst({
      where: { userId: account.ownerUserId! },
      select: { organizationName: true, organizationPhone: true, organizationCountryCode: true, bookingUrl: true },
    }),
    prisma.settings.findUnique({ where: { userId: account.ownerUserId! }, select: { socialTimezone: true } }),
  ])
  // Minimal context: the executors read accountId, ownerUserId, the country (phone numbers) and the time zone.
  return {
    accountId: account.id,
    ownerUserId: account.ownerUserId!,
    vertical: account.vertical ?? 'chiro',
    practiceName: brand?.organizationName ?? account.name ?? 'the practice',
    bookingUrl: brand?.bookingUrl ?? null,
    phone: brand?.organizationPhone ?? null,
    countryCode: brand?.organizationCountryCode ?? 'US',
    timezone: settings?.socialTimezone ?? null,
    knowledge: '',
    guides: [],
    weekdayText: null,
    availabilityPatterns: null,
    theme: {} as AgentContext['theme'],
  } as AgentContext
}

/** The practice's own answer to "What is your cancellation policy?" (onboarding writes it as a FAQ), or null. */
export function cancellationPolicyFrom(clinicFaqs: unknown): string | null {
  if (!Array.isArray(clinicFaqs)) return null
  const hit = (clinicFaqs as Array<{ q?: unknown; a?: unknown }>).find((f) => typeof f?.q === 'string' && /cancel/i.test(f.q) && typeof f.a === 'string' && f.a.trim())
  return hit ? String(hit.a).trim().slice(0, 600) : null
}

/** What every booking answer says about money and changes (Meta's rules: terms before commitment, a support route). */
function policyBlock(phone: string | null, cancellationPolicy: string | null): Record<string, unknown> {
  return {
    paymentAtBooking: false,
    fees: 'Fees are paid at the practice; no charge is made now.',
    cancellationPolicy: cancellationPolicy ?? `Cancellation terms are set by the practice.${phone ? ` To cancel, call ${phone}.` : ''}`,
    changes: `A booking made here can be moved with move_appointment (its bookingRef and the phone number it was made under). To cancel, call the practice${phone ? ` at ${phone}` : ''}.`,
  }
}

interface Brand {
  organizationName: string | null
  organizationPhone: string | null
  organizationAddress: string | null
  organizationWebsite: string | null
  openingHours: string | null
  bookingUrl: string | null
  availabilityPatterns: string | null
  clinicFaqs: unknown
}
async function brandOf(account: McpAccount): Promise<Brand | null> {
  return prisma.brandSettings.findFirst({
    where: { userId: account.ownerUserId! },
    select: { organizationName: true, organizationPhone: true, organizationAddress: true, organizationWebsite: true, openingHours: true, bookingUrl: true, availabilityPatterns: true, clinicFaqs: true },
  }) as Promise<Brand | null>
}

/** The services as an agent sees them: practitioners with a calendar each are one appointment with practitioners. */
function servicesForAgents(booking: BookingInfo): Array<{ service: string; label: string; practitioners?: string[] }> | null {
  if (!booking.services) return null
  return booking.services.map((s) => {
    const pool = booking.pools?.find((p) => p.key === s.key)
    return { service: s.key, label: s.label, ...(pool ? { practitioners: pool.practitioners } : {}) }
  })
}

export async function practiceInfo(account: McpAccount): Promise<Record<string, unknown>> {
  const [brand, booking, ctx] = await Promise.all([brandOf(account), bookingInfoFor(account.id, account.ownerUserId!, 'availability'), agentCtxFor(account)])
  const services = servicesForAgents(booking)
  const team = !booking.services && booking.practitioners?.length ? booking.practitioners : null
  return {
    name: brand?.organizationName ?? account.name,
    phone: brand?.organizationPhone ?? null,
    address: brand?.organizationAddress ?? null,
    website: brand?.organizationWebsite ?? null,
    openingHours: brand?.openingHours ?? null,
    bookingPage: brand?.bookingUrl ?? null,
    timezone: ctx.timezone ?? null,
    bookable: booking.bookable,
    directBooking: booking.bookable
      ? services
        ? `This assistant can book directly: call get_availability, then book_appointment with a service. Services: ${services.map((s) => `${s.service} (${s.label}${s.practitioners ? `; practitioners: ${s.practitioners.join(', ')}` : ''})`).join(', ')}.`
        : `This assistant can book directly: call get_availability, then book_appointment.${team ? ` Practitioners: ${team.join(', ')}.` : ''}`
      : 'No direct slot booking here: use request_callback and the team will arrange the appointment.',
    ...(services ? { services } : {}),
    ...(team ? { practitioners: team } : {}),
    ...(brand?.availabilityPatterns ? { typicalAvailability: brand.availabilityPatterns } : {}),
    bookingPolicy: policyBlock(brand?.organizationPhone ?? null, cancellationPolicyFrom(brand?.clinicFaqs)),
    healthData: 'No health details are collected: a booking takes a name, a phone number, a time and, where offered, a service.',
  }
}

/** The list of times an agent is shown, for a service, a day, a time of that day and a practitioner. */
interface View {
  booking: BookingInfo
  /** The practitioner asked for, when there is one. */
  member: ChoiceMember | null
  /** The service entry of the list the request is about (the practitioner's own list when one was asked for). */
  entry: { key: string; label: string; slots: OfferedSlot[] } | null
  /** The service as the agent names it (the combined list's code where practitioners have a calendar each). */
  serviceForAgent: string | null
  timezone: string | null
}
type ViewResult = View | { error: string }

async function viewFor(account: McpAccount, q: { service?: string | null; day?: string | null; slotStart?: string | null; practitioner?: string | null }): Promise<ViewResult> {
  const owner = account.ownerUserId!
  const timezone = (await prisma.settings.findUnique({ where: { userId: owner }, select: { socialTimezone: true } }))?.socialTimezone ?? null
  const base = await bookingInfoFor(account.id, owner, 'availability')
  if (!base.bookable) return { booking: base, member: null, entry: null, serviceForAgent: null, timezone }

  const wantedService = str(q.service, 60).toLowerCase() || null
  let serviceForAgent: string | null = null
  if (base.services) {
    const visible = base.services
    const hit = wantedService ? visible.find((s) => s.key === wantedService) : visible.length === 1 ? visible[0] : null
    if (wantedService && !hit) return { error: `Unknown or unavailable service '${wantedService}'. Available: ${visible.map((s) => s.key).join(', ')}.` }
    serviceForAgent = hit?.key ?? null
  }
  let member: ChoiceMember | null = null
  const practitioner = str(q.practitioner, 80)
  if (practitioner) {
    const members = (base.who?.members ?? []).filter((m) => !serviceForAgent || m.pool === null || m.pool === serviceForAgent)
    member = resolveMember(practitioner, members)
    if (!member) return { error: members.length ? `Unknown practitioner '${practitioner}'. Practitioners here: ${members.map((m) => m.name).join(', ')}.` : 'This practice has no practitioners to choose from; leave practitioner out.' }
    if (member.pool && !serviceForAgent) serviceForAgent = member.pool
  }

  // The request in the words the chat's own list builder reads: the service by its label, the day, the time.
  const label = serviceForAgent ? (base.services?.find((s) => s.key === serviceForAgent)?.label ?? '') : ''
  const day = q.slotStart ? localDayIso(q.slotStart, timezone) : q.day && DAY_RE.test(q.day) ? q.day : null
  const time = q.slotStart ? labelForSlot(q.slotStart, timezone).split(' at ').pop() : null
  const message = [label, day, time ? `at ${time}` : ''].filter(Boolean).join(' ') || 'availability'
  const booking = await bookingInfoFor(account.id, owner, message, [], member ? { key: member.key, unlessLatestSays: false } : null)
  const entryKey = member?.pool ? member.key : serviceForAgent
  const entry = booking.services ? (entryKey ? (booking.services.find((s) => s.key === entryKey) ?? null) : null) : { key: '', label: '', slots: booking.slots }
  return { booking, member, entry, serviceForAgent, timezone }
}

const slotsOut = (slots: OfferedSlot[]) => slots.map((x) => ({ startIso: x.startIso, label: x.label }))

export async function availability(account: McpAccount, args: Record<string, unknown>): Promise<ToolAnswer> {
  const day = str(args.day, 10)
  if (day && !DAY_RE.test(day)) return fail('day must be a date written YYYY-MM-DD.')
  const view = await viewFor(account, { service: str(args.service, 60), day: day || null, practitioner: str(args.practitioner, 80) })
  if ('error' in view) return fail(view.error)
  const { booking, member, timezone } = view
  if (!booking.bookable) return { payload: { bookable: false, note: 'Use request_callback: the team arranges appointments.' }, outcome: 'not bookable' }
  const horizon = booking.horizon ? { bookableUntil: booking.horizon.lastDayLabel } : {}
  // One day asked for: only that day's times (the list otherwise also carries a selection of the days around it).
  const onDay = (slots: OfferedSlot[]) => (day ? slots.filter((x) => localDayIso(x.startIso, timezone) === day) : slots)
  const dayNote = day ? {} : { hint: 'Lists are a selection of the next days. Pass day (YYYY-MM-DD) for every free time of one day.' }
  if (booking.services) {
    // One service asked for (or one practitioner): that list. Otherwise every service, practitioners as one entry.
    const entries = view.entry && (view.serviceForAgent || member) ? [view.entry] : booking.services
    return {
      payload: {
        bookable: true,
        timezone,
        ...horizon,
        services: entries.map((s) => {
          const pool = booking.pools?.find((p) => p.key === s.key || p.asked?.key === s.key)
          return {
            service: pool ? pool.key : s.key,
            label: pool ? pool.label : s.label,
            ...(pool ? { practitioners: pool.practitioners } : {}),
            ...(pool?.asked ? { practitioner: pool.asked.name } : {}),
            slots: slotsOut(onDay(s.slots)),
          }
        }),
        note: "book_appointment requires service and an exact startIso from THAT service's list. Where a service lists practitioners, practitioner is optional: without it the practice assigns one.",
        ...dayNote,
      },
      outcome: `ok (${entries.reduce((n, s) => n + onDay(s.slots).length, 0)} slots)`,
    }
  }
  return {
    payload: {
      bookable: true,
      timezone,
      ...horizon,
      ...(booking.practitioners?.length ? { practitioners: booking.practitioners } : {}),
      ...(member ? { practitioner: member.name } : {}),
      slots: slotsOut(onDay(booking.slots)),
      note: `book_appointment accepts ONLY these exact startIso values.${booking.practitioners?.length ? ' practitioner is optional: without it the practice assigns one.' : ''}`,
      ...dayNote,
    },
    outcome: `ok (${onDay(booking.slots).length} slots)`,
  }
}

/** The offered start that is the same instant as the one the agent sent, in the form in which it was offered. */
function offeredStart(slots: OfferedSlot[], slotStart: string): string | null {
  const at = Date.parse(slotStart)
  if (Number.isNaN(at)) return null
  return slots.find((s) => s.startIso === slotStart)?.startIso ?? slots.find((s) => Date.parse(s.startIso) === at)?.startIso ?? null
}

/** In-memory booking limits. A practice's own link: 3 an hour per caller. A platform key: 60 an hour, 20 per phone. */
const hits = new Map<string, number[]>()
export function underLimit(key: string, max: number, now = Date.now()): boolean {
  const recent = (hits.get(key) ?? []).filter((t) => now - t < 60 * 60 * 1000)
  if (recent.length >= max) {
    hits.set(key, recent)
    return false
  }
  recent.push(now)
  hits.set(key, recent)
  if (hits.size > 20000) for (const k of [...hits.keys()].slice(0, 5000)) hits.delete(k)
  return true
}

/**
 * What the practice sends after a booking, said as what the system knows (plan muse-connector, "confirmations
 * state what the system knows"): a text only where the practice's texting has proven to work, an email only to
 * an address that is on the contact.
 */
async function confirmationFor(account: McpAccount, contactId: string, emailGiven: string | null, family = false, emailOnFileKept = false): Promise<Record<string, unknown>> {
  const [voice, creds] = await Promise.all([
    prisma.voiceAgentConfig.findUnique({ where: { accountId: account.id }, select: { voiceSmsAvailable: true } }).catch(() => null),
    getGhlCredentials(account.ownerUserId!).catch(() => null),
  ])
  // A family booking is made on the family member's record, which has no phone and no email, so the practice's
  // usual confirmation reaches nobody. The parent gets one only where the practice has the automation for it
  // (started by the tag family-booking-confirm; found by its name).
  if (family) {
    const names = creds ? await listPublishedGhlWorkflowNames(creds.apiKey, creds.locationId) : []
    if (!names.some((n) => FAMILY_CONFIRMATION_RE.test(n))) {
      return { confirmation: { sms: 'unavailable', email: 'none' }, confirmationNote: 'The booking is confirmed here and now. This practice sends no written confirmation for a family member.' }
    }
  }
  // An address the practice already had is kept (agent/actions.ts, agentLink): the email goes there, and the
  // answer says so without showing the address.
  const given = emailOnFileKept ? null : emailGiven
  const onFile = emailOnFileKept ? 'kept' : !given && contactId && creds ? ((await getGhlContactBasics(creds.apiKey, contactId)).email ?? null) : null
  const sms = voice?.voiceSmsAvailable ? 'queued' : 'unavailable'
  const email = given || onFile ? 'queued' : 'none'
  const parts = [sms === 'queued' ? 'a text to the phone number given' : null, email === 'queued' ? (given ? `an email to ${given}` : 'an email to the address the practice has on file') : null].filter(Boolean)
  return {
    confirmation: { sms, email },
    ...(emailOnFileKept ? { emailOnFileKept: true } : {}),
    confirmationNote: parts.length
      ? `The practice sends ${parts.join(' and ')}.${emailOnFileKept ? ' The practice already had an email address for this patient, so the address given was not stored; to change it the patient contacts the practice.' : ''}${email === 'none' ? ' For a copy by email call send_booking_confirmation with the bookingRef, the phone and an email address.' : ''}`
      : 'No written confirmation goes out by itself here. For one by email call send_booking_confirmation with the bookingRef, the phone and an email address.',
  }
}

/** The name by which the automation for a parent's confirmation of a family booking is found. */
export const FAMILY_CONFIRMATION_RE = /family booking confirmation/i

async function confirmedPayload(c: CallCtx, ctx: AgentContext, out: BookingOutcome, entryLabel: string | null, email: string | null, moved?: { from: Date }): Promise<Record<string, unknown>> {
  const brand = await brandOf(c.account)
  const startIso = out.startTime.toISOString()
  return {
    status: 'confirmed',
    bookingRef: out.appointmentId,
    ...(moved ? { moved: true, movedFrom: labelForSlot(moved.from.toISOString(), ctx.timezone ?? null) } : {}),
    ...(out.existing ? { alreadyBooked: true, note: 'This patient already had this time booked here: no second appointment was made.' } : {}),
    practice: ctx.practiceName,
    startIso,
    localLabel: labelForSlot(startIso, ctx.timezone ?? null),
    timezone: ctx.timezone ?? null,
    ...(entryLabel ? { service: entryLabel } : {}),
    ...(out.practitioner ? { practitioner: out.practitioner } : {}),
    ...(out.existing ? {} : await confirmationFor(c.account, out.confirmationContactId, email, out.confirmationContactId !== out.contactId, Boolean(out.emailOnFileKept))),
    ...policyBlock(brand?.organizationPhone ?? ctx.phone ?? null, cancellationPolicyFrom(brand?.clinicFaqs)),
  }
}

export async function book(c: CallCtx, args: Record<string, unknown>, limits: Array<{ key: string; max: number }>): Promise<ToolAnswer> {
  const name = str(args.name, 60)
  const phone = str(args.phone, 30)
  const slotStart = str(args.slotStart, 40)
  const email = str(args.email, 254)
  const patientType = args.patientType === 'new' || args.patientType === 'returning' ? args.patientType : null
  // A family booking: name and phone are the user's own (the parent's); patientName is who the appointment is for.
  const family = args.bookingFor === 'family'
  const patientName = str(args.patientName, 60)
  if (family && !patientName) return fail('patientName is required with bookingFor family: the full name of the family member the appointment is for.')
  if (!family && patientName && patientName.toLowerCase() !== name.toLowerCase()) return fail('patientName is only for bookingFor family. To book for a family member set bookingFor to family; name and phone stay the user\'s own.')
  if (!name || !phone || !slotStart) return fail('name, phone, and slotStart are required.')
  if (!looksLikeName(name)) return fail(NAME_REFUSED)
  if (family && !looksLikeName(patientName)) return fail("patientName must be the family member's name, written in letters.")
  if (!looksLikePhone(phone)) return fail('phone is not a valid phone number.')
  if (email && !EMAIL_RE.test(email)) return fail('email is not a valid address. Leave it out or correct it.')
  // The same patient at the same time is the same booking: an agent that asks again gets the booking that
  // exists, with its reference, before the time is looked up (it is no longer on offer, because it is taken).
  const ctx = await agentCtxFor(c.account)
  const at = Date.parse(slotStart)
  if (!Number.isNaN(at)) {
    // Under one phone a parent can book two children at the same time: the booking is the same only for the same patient.
    const atThatTime = await prisma.agentAppointment.findMany({
      where: { accountId: c.account.id, phoneE164: normalizePhoneE164(phone, ctx.countryCode ?? null), startTime: new Date(at) },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { id: true, ghlEventId: true, ghlContactId: true, guardianContactId: true, patientName: true, startTime: true, serviceKey: true, practitioner: true },
    })
    const same = (atThatTime ?? []).find((r) => Boolean(r.guardianContactId) === family && sameNameAsWritten(r.patientName, family ? patientName : name))
    if (same?.id && (await providerState(c.account, same)) !== 'cancelled') {
      const out: BookingOutcome = { appointmentId: same.id, existing: true, startTime: same.startTime, serviceKey: same.serviceKey ?? null, practitioner: same.practitioner ?? null, contactId: same.ghlContactId ?? '', confirmationContactId: same.guardianContactId ?? same.ghlContactId ?? '' }
      return { payload: await confirmedPayload(c, ctx, out, null, null), outcome: 'already booked' }
    }
  }
  const view = await viewFor(c.account, { service: str(args.service, 60), slotStart, practitioner: str(args.practitioner, 80) })
  if ('error' in view) return fail(view.error)
  const { booking, member, entry } = view
  if (!booking.bookable) return fail('Direct booking is not available here: use request_callback.')
  if (booking.services && !entry) return fail(`service is required here. Available: ${(servicesForAgents(booking) ?? []).map((s) => s.service).join(', ')}.`)
  const offered = offeredStart(entry!.slots, slotStart)
  if (!offered) {
    return fail(
      member
        ? `${member.name} is not free at that time, or it is not an offered time. Call get_availability with practitioner and day, and use an exact startIso.`
        : 'slotStart is not an offered time. Call get_availability (with day for one whole day) and use an exact startIso.',
    )
  }
  for (const l of limits) if (!underLimit(l.key, l.max)) return fail('Booking rate limit reached for this hour. Use request_callback instead.', 'rate limited')

  const action: BookAction = {
    type: 'book_appointment',
    name,
    phone,
    slotStart: offered,
    service: booking.services ? entry!.key : null,
    ...(member ? { practitioner: member.name } : {}),
    ...(member && !member.pool ? { assignee: { userId: member.key, name: member.name } } : {}),
    ...(args.samePerson === true ? { samePerson: true } : {}),
  }
  try {
    const out = await executeBooking(ctx, c.conversationId, action, { source: c.source, email: email || null, patientType, familyMember: family ? { name: patientName } : null, agentLink: true })
    logger.info({ accountId: c.account.id, conversationId: c.conversationId, slotStart: offered, source: c.source, existing: out.existing }, '[mcp] appointment booked')
    const label = booking.services ? (booking.pools?.find((p) => p.key === entry!.key || p.asked?.key === entry!.key)?.label ?? entry!.label) : null
    return { payload: await confirmedPayload(c, ctx, out, label, email || null), outcome: out.existing ? 'already booked' : 'booked' }
  } catch (err) {
    if (err instanceof PhoneOnFileUnderAnotherName) {
      // Nothing was booked. Who the number belongs to is not said.
      return {
        payload: {
          status: 'needs_input',
          reason: 'phone_on_file_under_another_name',
          note: 'This phone number is already on file at the practice under a different name, so nothing was booked. Put the choice to the user.',
          options: {
            same_person: 'The user is that person: call book_appointment again with the same values and samePerson true. The name on file is kept.',
            different_phone: 'Call book_appointment with another phone number for this patient.',
            request_callback: 'Ask the practice to call the user: request_callback.',
          },
        },
        outcome: 'needs input',
      }
    }
    logger.error({ err, accountId: c.account.id, conversationId: c.conversationId }, '[mcp] booking failed')
    return fail('The booking was NOT made. Call get_availability again and try another time, or use request_callback.', 'FAILED', { status: 'failed' })
  }
}

/** The booking a reference and a phone number point at. The phone must be the one the booking was made under. */
interface BookedRow {
  id: string
  accountId: string
  ghlEventId: string
  ghlContactId: string | null
  guardianContactId: string | null
  createdAt: Date
  startTime: Date
  phoneE164: string | null
  patientName: string | null
  serviceKey: string | null
  practitioner: string | null
}
async function bookingByRef(account: McpAccount | null, bookingRef: string, phone: string, countryCode: string | null): Promise<{ error: string } | { row: BookedRow }> {
  if (!bookingRef || !phone) return { error: 'bookingRef and phone are required.' }
  const row = await prisma.agentAppointment.findFirst({
    where: { id: bookingRef, ...(account ? { accountId: account.id } : {}) },
    select: { id: true, accountId: true, ghlEventId: true, ghlContactId: true, guardianContactId: true, createdAt: true, startTime: true, phoneE164: true, patientName: true, serviceKey: true, practitioner: true },
  })
  const digits = (v: string | null | undefined) => (v ?? '').replace(/\D/g, '')
  // The same answer for "no such booking" and "wrong phone": a reference alone must not confirm that a booking exists.
  if (!row || !row.phoneE164 || digits(normalizePhoneE164(phone, countryCode)) !== digits(row.phoneE164)) return { error: 'No booking with that reference and phone number.' }
  return { row }
}

async function providerState(account: McpAccount, row: { ghlEventId: string; serviceKey: string | null }): Promise<AppointmentStatus> {
  const acc = await prisma.account.findUnique({ where: { id: account.id }, select: { agentBookingMode: true, agentBookingCalendarId: true, agentBookingConfig: true } })
  const mode = normalizeBookingMode(acc?.agentBookingMode)
  if (!isDirectMode(mode)) return 'unknown'
  const services = servicesForMode(parseBookingServices(acc?.agentBookingConfig), mode)
  const service = row.serviceKey ? (services?.find((s) => s.key === row.serviceKey) ?? null) : null
  try {
    return await providerFor(mode).status({ accountId: account.id, ownerUserId: account.ownerUserId!, ...serviceProviderTarget(mode, acc?.agentBookingConfig ?? null, service, acc?.agentBookingCalendarId ?? null) }, row.ghlEventId)
  } catch (err) {
    logger.warn({ err, accountId: account.id }, '[mcp] the state of a booking could not be read')
    return 'unknown'
  }
}

/**
 * Whether the practice's confirmation text for a booking arrived, read from the CRM's own record of the message
 * (plan muse-connector: "a text is on its way" must not stay a promise when the carrier refused it). 'unknown'
 * where there is no text to find or it cannot be read. A failed text also takes the practice's texting flag
 * down, so that the next booking no longer promises one; the daily self-test puts it back when texting works.
 */
async function textDelivery(account: McpAccount, row: BookedRow): Promise<'delivered' | 'failed' | 'unknown'> {
  const contactId = row.guardianContactId ?? row.ghlContactId
  if (!contactId) return 'unknown'
  try {
    const creds = await getGhlCredentials(account.ownerUserId!)
    if (!creds) return 'unknown'
    const since = row.createdAt.getTime() - 5000
    const texts = (await fetchGhlThreadForContact(creds.apiKey, creds.locationId, contactId, 40)).filter(
      (m) => /sms/i.test(m.messageType ?? '') && m.direction === 'outbound' && m.dateAdded !== null && Date.parse(m.dateAdded) >= since,
    )
    if (!texts.length) return 'unknown'
    if (texts.some((m) => m.status === 'delivered')) return 'delivered'
    if (texts.every((m) => m.status === 'failed' || m.status === 'undelivered')) {
      const flag = await prisma.voiceAgentConfig.findUnique({ where: { accountId: account.id }, select: { voiceSmsAvailable: true } })
      if (flag?.voiceSmsAvailable) {
        await prisma.voiceAgentConfig.updateMany({ where: { accountId: account.id }, data: { voiceSmsAvailable: false, smsProbeStatus: 'confirmation-failed' } })
        await sendFailureAlert({
          errorType: 'booking-confirmation-text-failed',
          message: `A booking confirmation text failed for account ${account.id} (booking ${row.id}). The practice's texting flag is off until the daily self-test delivers again.`,
          context: { accountId: account.id },
        }).catch(() => {})
      }
      return 'failed'
    }
    return 'unknown'
  } catch (err) {
    logger.warn({ err, accountId: account.id }, '[mcp] the delivery of a confirmation text could not be read')
    return 'unknown'
  }
}

export async function bookingStatus(account: McpAccount, args: Record<string, unknown>): Promise<ToolAnswer> {
  const ctx = await agentCtxFor(account)
  const found = await bookingByRef(account, str(args.bookingRef, 60), str(args.phone, 30), ctx.countryCode ?? null)
  if ('error' in found) return fail(found.error, 'not found')
  const { row } = found
  const state = await providerState(account, row)
  // A time that has passed and was not cancelled or missed is over, whatever the diary still calls it.
  const status = state === 'confirmed' && row.startTime.getTime() < Date.now() ? 'completed' : state
  const brand = await brandOf(account)
  const text = status === 'cancelled' ? null : await textDelivery(account, row)
  return {
    payload: {
      bookingRef: row.id,
      status,
      ...(text ? { textDelivery: text } : {}),
      ...(text === 'failed' ? { textNote: 'The confirmation text could not be delivered to that phone number. Offer send_booking_confirmation for a copy by email.' } : {}),
      practice: ctx.practiceName,
      startIso: row.startTime.toISOString(),
      localLabel: labelForSlot(row.startTime.toISOString(), ctx.timezone ?? null),
      timezone: ctx.timezone ?? null,
      ...(row.practitioner ? { practitioner: row.practitioner } : {}),
      ...(status === 'unknown' ? { note: 'The practice diary gave no readable status. The practice can confirm it by phone.' } : {}),
      ...policyBlock(brand?.organizationPhone ?? ctx.phone ?? null, cancellationPolicyFrom(brand?.clinicFaqs)),
    },
    outcome: `status ${status}`,
  }
}

export async function move(c: CallCtx, args: Record<string, unknown>, limits: Array<{ key: string; max: number }>): Promise<ToolAnswer> {
  const ctx = await agentCtxFor(c.account)
  const newSlotStart = str(args.newSlotStart, 40)
  if (!newSlotStart) return fail('newSlotStart is required: an exact startIso from get_availability.')
  const found = await bookingByRef(c.account, str(args.bookingRef, 60), str(args.phone, 30), ctx.countryCode ?? null)
  if ('error' in found) return fail(found.error, 'not found')
  const { row } = found
  if (row.startTime.getTime() <= Date.now()) return fail('That appointment is in the past and cannot be moved.')
  if ((await providerState(c.account, row)) === 'cancelled') return fail('That booking was cancelled at the practice. Make a new booking with book_appointment.', 'cancelled')

  // The service of the booking: where practitioners have a calendar each, the appointment they share.
  const acc = await prisma.account.findUnique({ where: { id: c.account.id }, select: { agentBookingMode: true, agentBookingConfig: true } })
  const mode = normalizeBookingMode(acc?.agentBookingMode)
  const pools = servicePools(isDirectMode(mode) ? servicesForMode(parseBookingServices(acc?.agentBookingConfig), mode) : null)
  const pool = row.serviceKey ? pools.find((p) => p.members.some((m) => m.key === row.serviceKey)) : null
  const serviceForAgent = pool?.key ?? row.serviceKey
  const practitioner = str(args.practitioner, 80)
  const view = await viewFor(c.account, { service: serviceForAgent, slotStart: newSlotStart, practitioner })
  if ('error' in view) return fail(view.error)
  const { booking, member, entry } = view
  if (!booking.bookable || (booking.services && !entry)) return fail('That booking cannot be moved here any more. Call the practice.')
  const offered = offeredStart(entry!.slots, newSlotStart)
  if (!offered) return fail(member ? `${member.name} is not free at that time, or it is not an offered time. Call get_availability with practitioner and day.` : 'newSlotStart is not an offered time. Call get_availability (with day for one whole day) and use an exact startIso.')
  if (Date.parse(offered) === row.startTime.getTime()) return fail('The booking is already at that time.')
  for (const l of limits) if (!underLimit(l.key, l.max)) return fail('Booking rate limit reached for this hour. Call the practice to move the appointment.', 'rate limited')

  const name = row.patientName ?? (row.ghlContactId ? await getGhlCredentials(c.account.ownerUserId!).then((cr) => (cr ? getGhlContactBasics(cr.apiKey, row.ghlContactId!) : null)).then((b) => b?.name ?? null).catch(() => null) : null)
  if (!name) return fail('That booking cannot be moved here. Call the practice.')
  let action: BookAction = {
    type: 'book_appointment',
    name,
    phone: row.phoneE164!,
    slotStart: offered,
    service: booking.services ? entry!.key : null,
    replaces: row.startTime.toISOString(),
    ...(member ? { practitioner: member.name } : {}),
    ...(member && !member.pool ? { assignee: { userId: member.key, name: member.name } } : {}),
  }
  // Nobody asked for at the new time: the practitioner who has the booking keeps it, when free then.
  if (!member) action = keepPractitioner(action, row.practitioner, booking.who)
  const from = row.startTime
  try {
    const out = await executeBooking(ctx, c.conversationId, action, { source: c.source, replaceAppointmentId: row.id, agentLink: true })
    logger.info({ accountId: c.account.id, conversationId: c.conversationId, bookingRef: row.id, to: offered, source: c.source }, '[mcp] appointment moved')
    return { payload: await confirmedPayload(c, ctx, out, pool?.label ?? (booking.services ? entry!.label : null), null, { from }), outcome: 'moved' }
  } catch (err) {
    logger.error({ err, accountId: c.account.id, conversationId: c.conversationId, bookingRef: row.id }, '[mcp] move failed')
    return fail('The booking was NOT moved; it stands at its old time. Call get_availability again and try another time, or call the practice.', 'FAILED', { status: 'failed' })
  }
}

export async function callback(c: CallCtx, args: Record<string, unknown>, limits: Array<{ key: string; max: number }> = []): Promise<ToolAnswer> {
  const name = str(args.name, 60)
  const phone = str(args.phone, 30)
  const reason = str(args.reason, 200)
  if (!name || !phone || !reason) return fail('name, phone, and reason are required.')
  // Attack tests of 2026-12-11: a callback took "call me maybe" as a phone number, which leaves the practice a
  // task nobody can act on, and it had no hourly limit, so one key could fill a practice's task list.
  if (!looksLikeName(name)) return fail(NAME_REFUSED)
  if (!looksLikePhone(phone)) return fail('phone is not a valid phone number.')
  for (const l of limits) if (!underLimit(l.key, l.max)) return fail('Callback rate limit reached for this hour. The user can call the practice directly.', 'rate limited')
  const ctx = await agentCtxFor(c.account)
  try {
    await executeAgentLinkCallback(ctx, c.conversationId, { name, phone, reason, preferredTime: str(args.preferredTime, 80) || null })
    return { payload: { requested: true, note: 'The practice team will call the patient back.' }, outcome: 'requested' }
  } catch (err) {
    logger.error({ err, accountId: c.account.id, conversationId: c.conversationId }, '[mcp] callback failed')
    return fail('Could not create the callback request. Call the practice directly.', 'FAILED')
  }
}

/** A written copy of a booking's confirmation, by email, after the booking was made. */
export async function sendConfirmation(account: McpAccount, args: Record<string, unknown>): Promise<ToolAnswer> {
  const ctx = await agentCtxFor(account)
  const email = str(args.email, 254)
  if (!EMAIL_RE.test(email)) return fail('email is required and must be a valid address.')
  const found = await bookingByRef(account, str(args.bookingRef, 60), str(args.phone, 30), ctx.countryCode ?? null)
  if ('error' in found) return fail(found.error, 'not found')
  const { row } = found
  if (!row.ghlContactId) return fail('No written confirmation can be sent for that booking. The practice can confirm it by phone.')
  // A family member's record has no phone and no email, by design: an address is never written onto it.
  if (row.guardianContactId) return fail("A written confirmation for a family member's booking cannot be sent from here. The practice can confirm it by phone.", 'refused', { emailQueued: false })
  try {
    const creds = await getGhlCredentials(account.ownerUserId!)
    if (!creds) throw new Error('No CRM credentials for the account owner')
    // An email address the practice already has is never replaced by one an agent hands over (Veit, 2026-12-11):
    // the confirmation then goes to the address on file, and the answer says so without showing it.
    const onFile = ((await getGhlContactBasics(creds.apiKey, row.ghlContactId)).email ?? '').trim()
    const kept = Boolean(onFile) && onFile.toLowerCase() !== email.toLowerCase()
    if (!kept) await updateGhlContact(creds.apiKey, row.ghlContactId, { email })
    // The tag starts the practice's email confirmation; its automation takes the tag off again.
    await addGhlContactTags(creds.apiKey, row.ghlContactId, ['booking-email-confirm'])
    return {
      payload: kept
        ? { bookingRef: row.id, emailQueued: true, sentTo: 'address_on_file', note: "The practice already had an email address for this patient. The confirmation email is on its way to that address; the address given was not stored. To change it the patient contacts the practice." }
        : { bookingRef: row.id, emailQueued: true, sentTo: 'address_given', note: `The practice's confirmation email is on its way to ${email}.` },
      outcome: kept ? 'email queued (address on file kept)' : 'email queued',
    }
  } catch (err) {
    logger.warn({ err, accountId: account.id, bookingRef: row.id }, '[mcp] confirmation email could not be queued')
    return fail('The email could not be added (the address may belong to another patient here). The booking stands; the practice confirms by phone.', 'FAILED', { emailQueued: false })
  }
}
