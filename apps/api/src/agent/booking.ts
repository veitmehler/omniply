/**
 * Voice-agent direct booking (missed-call sweep Part 4a).
 *
 * Per-turn slot offering: the SERVER fetches real free slots from the
 * account's GHL booking calendar and injects them as plain facts — the model
 * never invents times, and the validator rejects any book_appointment whose
 * slotStart wasn't in the list offered that turn. Accounts without
 * agentBookingCalendarId keep the callback-only behavior unchanged.
 */
import type { Prisma } from '@prisma/client'
import { prisma } from '@omniply/shared'
import { logger } from '../lib/logger'
import { providerFor, isDirectMode, normalizeBookingMode, type BookingMode } from '../lib/booking'
import { parseBookingServices, servicePools, servicesForMode, serviceProviderTarget, type BookingService, type ServicePool } from '../lib/booking/services'
import { getGhlCalendarConfig, type GhlCalendarConfig } from '../lib/ghl/client'
import { conversationPractitioner, practitionerIn, practitionersFor, type Practitioner } from './practitioners'
import type { PractitionerChoice } from './practitioner-choice'

export interface OfferedSlot {
  /** Exact ISO string from the free-slots endpoint — the book_appointment token. */
  startIso: string
  /** Clinic-local phrasing, e.g. "Tuesday, October 6 at 10:00 AM". */
  label: string
  /** Day heading for grouped prompt rendering, e.g. "Monday, October 5". */
  dayLabel: string
  /** Clinic-local relative marker for the group header (date-mapping done
   *  server-side so the model never derives which day "today" is). */
  relative: 'TODAY' | 'TOMORROW' | null
  /** Time-of-day within the group, e.g. "1:30 PM". */
  timeLabel: string
  /** True when this slot's day was THINNED (sample, not the full inventory).
   *  The prompt marks such day groups PARTIAL so the model never presents a
   *  sample's last time as "the latest availability" (Whealth 2026-11-05). */
  sampled: boolean
}

export interface ServiceSlots {
  key: string
  label: string
  slots: OfferedSlot[]
  /** Authoritative "how late does this run" lines computed from the
   *  calendar's configured open hours (never from the slot sample):
   *  "…open until 3:00 PM; the last appointment starts at 2:00 PM". */
  windowLines?: string[]
}

/** Visitor asked about a specific service on a specific day: that day's full
 *  inventory is fetched for that calendar and replaces the thinned sample. */
export interface BookingFocus {
  serviceKeys: string[]
  /** Clinic-local calendar date, YYYY-MM-DD. */
  dayIso: string
}

export interface BookingInfo {
  /** Tier semantics (PMS framework v2): direct-* may book; advisory-gcal
   *  speaks slots with the canonical disclaimer + link; patterns speaks
   *  general patterns only. 'off' = the link/callback behavior. */
  mode: BookingMode
  /** True when the agent may attach book_appointment (direct + slots). */
  bookable: boolean
  /** Flattened inventory (single calendar, or the union across services). */
  slots: OfferedSlot[]
  /** Multi-service accounts (direct-ghl + agentBookingConfig.services):
   *  per-service inventory — a slot books ONLY on its own service's
   *  calendar. null = classic single-calendar account. Services whose
   *  calendar returned no offerable slots are omitted (absence-is-
   *  unavailable, same rule the day groups follow). */
  services: ServiceSlots[] | null
  /** Single-calendar accounts: the days the visitor named in this conversation and what the list holds for
   *  each (see focusNamedDays). The engine tells the assistant, so it neither denies a listed time nor
   *  promises a look at a day it cannot see. */
  namedDays?: NamedDay[]
  /** The times the visitor asked for in this message, checked by code (see askedTimes). */
  asked?: AskedTime[]
  /** The last day the assistant can see and book ("Tuesday, December 22"), and how many days ahead that is. */
  horizon?: { lastDayLabel: string; days: number }
  /** One shared calendar with several team members: the names a visitor can ask for (agent/practitioners.ts). */
  practitioners?: string[]
  /** The practitioner this conversation asks for. hasTimes: the list above is that practitioner's own free
   *  times; false: they have no free time in the days the assistant sees, and the list is the practice's. */
  practitioner?: { userId: string; name: string; hasTimes: boolean }
  /** The visitor has just said that any practitioner will do (after asking for one, or unprompted). */
  anyPractitioner?: boolean
  /** Practitioners with a calendar each (same appointment type in Settings): what the list shows for each group. */
  pools?: PoolState[]
  /** A practitioner the visitor asked for has no free time on the day the conversation is about. */
  practitionerDays?: Array<{ practitioner: string; dayLabel: string; others: string[] }>
  /** Several services, and the visitor named a day but no service: the samples above may not show that day
   *  (serviceNeededFor). The assistant is told to ask for the service, not to deny the day. */
  serviceNeeded?: { dayLabel: string }
  /** Who can be chosen at this practice and when each of them is free: what the assistant says the visitor
   *  wants is resolved against it, and a booking is pinned to that practitioner (agent/practitioner-choice.ts). */
  who?: PractitionerChoice
}

/** One appointment offered by several practitioners with a calendar each, as this conversation sees it. */
export interface PoolState {
  /** The code of the combined list (nobody asked for). */
  key: string
  label: string
  practitioners: string[]
  /** The practitioner the visitor asked for: their own list is shown under their own code. */
  asked?: { key: string; name: string }
  /** The visitor has just said that anyone will do. */
  anyone?: boolean
}

/** A day the visitor named, and what the list of times holds for it. */
export interface NamedDay {
  /** Clinic-local calendar date, YYYY-MM-DD. */
  dayIso: string
  /** "Thursday, December 10". */
  label: string
  /** full = every free time of that day is listed; selection = a day with more free times than fit, shown as an
   *  even selection of them; none = no free time is left on it; beyond = the day lies further ahead than the
   *  times that are fetched. */
  state: 'full' | 'selection' | 'none' | 'beyond'
}

/** A time the visitor asked for, looked up by code in the calendar's own free times (askedTimes). */
export interface AskedTime {
  dayLabel: string
  timeLabel: string
  /** Several services: the service the time was looked up for. */
  serviceKey?: string
  serviceLabel?: string
  /** True: the time is free and is in the list (startIso is its raw value). False: it cannot be booked. */
  free: boolean
  startIso?: string
  /** When not free: the nearest free times of that day, as written to the visitor ("1:00 PM"). */
  nearest: string[]
  /** A practitioner was asked for: the time was looked up in that practitioner's own free times. */
  practitioner?: string
  /** Not free with the practitioner asked for, but somebody else at the practice is free at that time. */
  otherFree?: boolean
  /** Practitioners with a calendar each, nobody asked for: who the appointment goes to at this time (pickPoolMember). */
  assignee?: string
  /** Practitioners with a calendar each, one asked for who is not free then: the others who are, by name and code. */
  others?: Array<{ key: string; name: string }>
}

/**
 * The mark on a contact whose appointment is being moved. The practice's "Booking Confirmation" automation reads it:
 * with the mark it tells the person (and the staff) that the appointment has moved, and takes the mark off;
 * without it, it confirms a booking. The CRM itself has no signal for a move (asked 2026-12-30: an appointment's
 * states are new, confirmed, cancelled, showed, noshow and invalid, and a changed time, like a new appointment,
 * runs the confirmation again, also when asked not to notify).
 */
export const MOVED_TAG = 'appointment-moved'

const DISABLED: BookingInfo = { mode: 'off', bookable: false, slots: [], services: null }

// Short cache: a live call makes a turn every few seconds — don't hit the
// free-slots endpoint on each one, but stay fresh enough that a slot taken
// mid-call usually disappears before it's offered again. rawByService keeps
// each calendar's FULL slot list (pickSlots discards most of it) so a
// focused day can be expanded from cache with zero extra API calls.
interface SingleCtx {
  mode: BookingMode
  calendarId: string | null
  config: Prisma.JsonValue | null
}
const cache = new Map<string, { info: BookingInfo; rawByService: Map<string, string[]> | null; rawSingle: string[] | null; singleCtx: SingleCtx | null; timezone: string | null; expires: number }>()
// One team member's own free times, per account and member (a practitioner the visitor asked for).
const memberCache = new Map<string, { raw: string[]; expires: number }>()
const CACHE_MS = 60 * 1000

/** Earliest offerable slot: not within the next 2 hours (no ambush bookings). */
const MIN_LEAD_MS = 2 * 60 * 60 * 1000
/**
 * How far ahead the assistant sees and books: today and the 14 days after it, each of them whole (Veit, 2026-12-08).
 * It was 7 × 24 hours, which cut the same weekday of the following week in half: "next Tuesday", asked on a
 * Monday by Meta Muse, was reported as too far ahead. The calendar's own limit, when it is shorter, still holds.
 */
export const WINDOW_DAYS = 14

/** The last day that can be booked, practice-local YYYY-MM-DD. */
export function lastBookableDayIso(now: Date, timezone: string | null): string | null {
  return localDayIso(now.getTime() + WINDOW_DAYS * 24 * 60 * 60 * 1000, timezone)
}

/** The fetch reaches one day further so that the last bookable day is whole; what lies past it is dropped here. */
export function withinHorizon(all: string[], now: Date, timezone: string | null): string[] {
  const last = lastBookableDayIso(now, timezone)
  return last ? all.filter((iso) => (localDayIso(iso, timezone) ?? '') <= last) : all
}
/**
 * Inventory sizing (reworked 2026-10-05 after the first real caller
 * negotiated: v1's 2-per-day teaser hid genuinely free afternoon slots and
 * the agent could only repeat itself or take a callback). The model now sees
 * the REAL near-term inventory: every slot on the first two bookable days,
 * every second slot further out, capped overall. The exact-ISO validator
 * still makes invented times impossible.
 */
const MAX_SLOTS = 48
const FULL_DETAIL_DAYS = 2
const LATER_DAY_STRIDE = 2
const MAX_PER_LATER_DAY = 8

export interface SlotCaps {
  maxSlots: number
  fullDetailDays: number
  laterDayStride: number
  maxPerLaterDay: number
}

/** Multi-service accounts split the prompt budget across calendars: tighter
 *  per-service caps keep 6 services' inventory near one calendar's size. */
const SERVICE_CAPS: SlotCaps = { maxSlots: 14, fullDetailDays: 1, laterDayStride: 2, maxPerLaterDay: 4 }

function fmtParts(startIso: string, timezone: string | null): { day: string; time: string } | null {
  const d = new Date(startIso)
  if (Number.isNaN(d.getTime())) return null
  try {
    const fmt = (opts: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat('en-US', { ...(timezone ? { timeZone: timezone } : {}), ...opts }).format(d)
    return {
      day: fmt({ weekday: 'long', month: 'long', day: 'numeric' }),
      time: fmt({ hour: 'numeric', minute: '2-digit' }),
    }
  } catch {
    return null
  }
}

export function labelForSlot(startIso: string, timezone: string | null): string {
  const p = fmtParts(startIso, timezone)
  return p ? `${p.day} at ${p.time}` : startIso
}

/** Pure slot selection: sorted ISO list → the inventory the model may offer. */
export function pickSlots(all: string[], now: Date, timezone: string | null, caps?: SlotCaps): OfferedSlot[] {
  const maxSlots = caps?.maxSlots ?? MAX_SLOTS
  const fullDetailDays = caps?.fullDetailDays ?? FULL_DETAIL_DAYS
  const laterDayStride = caps?.laterDayStride ?? LATER_DAY_STRIDE
  const maxPerLaterDay = caps?.maxPerLaterDay ?? MAX_PER_LATER_DAY
  const perDay = new Map<string, number>()
  const dayOrder: string[] = []
  const out: OfferedSlot[] = []
  const todayLabel = fmtParts(now.toISOString(), timezone)?.day ?? null
  const tomorrowLabel = fmtParts(new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(), timezone)?.day ?? null
  for (const iso of all) {
    const t = Date.parse(iso)
    if (Number.isNaN(t) || t - now.getTime() < MIN_LEAD_MS) continue
    const day = iso.slice(0, 10)
    if (!dayOrder.includes(day)) dayOrder.push(day)
    const dayIndex = dayOrder.indexOf(day)
    const seen = perDay.get(day) ?? 0
    perDay.set(day, seen + 1)
    if (dayIndex >= fullDetailDays) {
      // Later days: thinned (every Nth slot, capped) — enough to negotiate a
      // day change without ballooning the prompt.
      if (seen % laterDayStride !== 0) continue
      if (out.filter((s) => s.startIso.slice(0, 10) === day).length >= maxPerLaterDay) continue
    }
    const p = fmtParts(iso, timezone)
    if (!p) continue
    out.push({
      startIso: iso,
      label: `${p.day} at ${p.time}`,
      dayLabel: p.day,
      timeLabel: p.time,
      relative: p.day === todayLabel ? 'TODAY' : p.day === tomorrowLabel ? 'TOMORROW' : null,
      sampled: dayIndex >= fullDetailDays,
    })
    if (out.length >= maxSlots) break
  }
  return out
}

/** Clinic-local YYYY-MM-DD of an instant. */
export function localDayIso(iso: string | number | Date, timezone: string | null): string | null {
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return null
    return new Intl.DateTimeFormat('en-CA', { ...(timezone ? { timeZone: timezone } : {}), year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
  } catch {
    return null
  }
}

// ── Focus parsing (service + day in the visitor's own words) ───────────────
const DAY_WORDS: Array<{ rx: RegExp; kind: 'today' | 'tomorrow' | number }> = [
  { rx: /\b(today|tonight|this (morning|afternoon|evening)|hoy|esta (tarde|noche|mañana))\b/i, kind: 'today' },
  { rx: /\b(tomorrow|tmrw|tmr|mañana|manana)\b/i, kind: 'tomorrow' },
  { rx: /\b(sunday|domingo)\b/i, kind: 0 },
  { rx: /\b(monday|lunes)\b/i, kind: 1 },
  { rx: /\b(tuesday|martes)\b/i, kind: 2 },
  { rx: /\b(wednesday|mi[eé]rcoles)\b/i, kind: 3 },
  { rx: /\b(thursday|jueves)\b/i, kind: 4 },
  { rx: /\b(friday|viernes)\b/i, kind: 5 },
  { rx: /\b(saturday|s[aá]bado)\b/i, kind: 6 },
]

const MANANA_AS_MORNING_RE = /\b(?:de|por|en|a)\s+la\s+ma[ñn]ana\b/gi
const PASADO_MANANA_RE = /\bpasado\s+ma[ñn]ana\b/i
const NEXT_WEEK_RE = /\b(next week|the week after|la semana que viene|la pr[oó]xima semana|semana pr[oó]xima)\b/i
const NEXT_WEEKDAY_RE = /\b(?:next|pr[oó]ximo|pr[oó]xima)\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday|domingo|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado)\b|\b(?:domingo|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado)\s+que\s+viene\b/i

// ── A day named as a date ("December 15", "15 Dec", "12/15", "the 15th", "2026-12-15", "15 de diciembre") ──
const MONTHS: Record<string, number> = {
  jan: 1, january: 1, enero: 1,
  feb: 2, february: 2, febrero: 2,
  mar: 3, march: 3, marzo: 3,
  apr: 4, april: 4, abril: 4,
  may: 5, mayo: 5,
  jun: 6, june: 6, junio: 6,
  jul: 7, july: 7, julio: 7,
  aug: 8, august: 8, agosto: 8,
  sep: 9, sept: 9, september: 9, septiembre: 9, setiembre: 9,
  oct: 10, october: 10, octubre: 10,
  nov: 11, november: 11, noviembre: 11,
  dec: 12, december: 12, diciembre: 12,
}
const MONTH_NAMES = Object.keys(MONTHS).sort((x, y) => y.length - x.length).join('|')
const ISO_DATE_RE = /\b(20\d{2})-(\d{2})-(\d{2})\b/
const MONTH_DAY_RE = new RegExp(`\\b(${MONTH_NAMES})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(20\\d{2}))?`, 'i')
const DAY_MONTH_RE = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+|de\\s+)?(${MONTH_NAMES})\\b(?:\\.?,?\\s+(?:de\\s+)?(20\\d{2}))?`, 'i')
const SLASH_DATE_RE = /(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?(?![\d/])/
// "the 15th", "on the 15th", "el 15", "el día 15": a day of the month with nothing else. Not "the 2nd visit".
const ORDINAL_DAY_RE = /\b(?:the\s+(\d{1,2})(?:st|nd|rd|th)\b(?!\s+(?:visit|time|appointment|session|patient|person|floor|one|option|slot|week|month|day)\b)|el\s+(?:d[ií]a\s+)?(\d{1,2})\b(?!\s*[:%/.]))/i

const pad2 = (n: number) => String(n).padStart(2, '0')
const validYmd = (y: number, m: number, d: number): boolean => {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false
  const t = new Date(Date.UTC(y, m - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d
}
const addDays = (dayIso: string, n: number): string => new Date(Date.parse(`${dayIso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

/**
 * The date written in a message, as a clinic-local YYYY-MM-DD, or null.
 *
 * A date with a month name or in ISO form is taken as written (the next time it comes round when no year is
 * given). The short forms are taken only when they fall within the days the assistant can book, because "12/10",
 * "24/7" and "the 2nd" are too often something else: a slash date is read both ways (month first and day first)
 * and the reading inside the booking window wins.
 */
export function dateInMessage(message: string, timezone: string | null, now: Date = new Date()): string | null {
  const todayIso = localDayIso(now, timezone)
  if (!todayIso) return null
  const [ty, tm, td] = todayIso.split('-').map(Number)
  const upcoming = (m: number, d: number, y?: number): string | null => {
    if (y !== undefined) return validYmd(y, m, d) ? `${y}-${pad2(m)}-${pad2(d)}` : null
    for (const year of [ty, ty + 1]) {
      if (!validYmd(year, m, d)) continue
      const iso = `${year}-${pad2(m)}-${pad2(d)}`
      if (iso >= todayIso) return iso
    }
    return null
  }
  const inWindow = (iso: string | null): iso is string => !!iso && iso >= todayIso && iso <= addDays(todayIso, WINDOW_DAYS)

  const iso = message.match(ISO_DATE_RE)
  if (iso) {
    const d = upcoming(Number(iso[2]), Number(iso[3]), Number(iso[1]))
    if (d && d >= todayIso) return d
  }
  const md = message.match(MONTH_DAY_RE)
  if (md) {
    const d = upcoming(MONTHS[md[1].toLowerCase()], Number(md[2]), md[3] ? Number(md[3]) : undefined)
    if (d && d >= todayIso) return d
  }
  const dm = message.match(DAY_MONTH_RE)
  if (dm) {
    const d = upcoming(MONTHS[dm[2].toLowerCase()], Number(dm[1]), dm[3] ? Number(dm[3]) : undefined)
    if (d && d >= todayIso) return d
  }
  const sl = message.match(SLASH_DATE_RE)
  if (sl) {
    const a = Number(sl[1])
    const b = Number(sl[2])
    const y = sl[3] ? (sl[3].length === 2 ? 2000 + Number(sl[3]) : Number(sl[3])) : undefined
    const readings = [upcoming(a, b, y), upcoming(b, a, y)].filter(inWindow)
    if (readings.length) return readings[0]
  }
  const od = message.match(ORDINAL_DAY_RE)
  if (od) {
    const day = Number(od[1] ?? od[2])
    const thisMonth = validYmd(ty, tm, day) && day >= td ? `${ty}-${pad2(tm)}-${pad2(day)}` : null
    const [ny, nm] = tm === 12 ? [ty + 1, 1] : [ty, tm + 1]
    const nextMonth = validYmd(ny, nm, day) ? `${ny}-${pad2(nm)}-${pad2(day)}` : null
    const d = thisMonth ?? nextMonth
    if (inWindow(d)) return d
  }
  return null
}

/**
 * The day a message asks about, as a clinic-local YYYY-MM-DD: a written date first (it is the more exact, and
 * "Tuesday, December 15" said on a Tuesday is not today), otherwise today, tomorrow or the next such weekday.
 */
export function requestedDayIso(message: string, timezone: string | null, now: Date = new Date()): string | null {
  const dated = dateInMessage(message, timezone, now)
  if (dated) return dated
  // Spanish "mañana" is tomorrow AND the morning. "El martes a las 9 de la mañana" was read as tomorrow, and the
  // assistant told a visitor that the practitioner she asked for was not available, on the wrong day (suite,
  // 2026-12-10). After "de la", "por la", "en la" or "a la" it is the morning and names no day.
  if (PASADO_MANANA_RE.test(message)) return localDayIso(now.getTime() + 2 * 24 * 60 * 60 * 1000, timezone)
  const words = message.replace(MANANA_AS_MORNING_RE, ' ')
  let offsetDays: number | null = null
  for (const w of DAY_WORDS) {
    if (!w.rx.test(words)) continue
    if (w.kind === 'today') { offsetDays = 0; break }
    if (w.kind === 'tomorrow') { offsetDays = 1; break }
    const todayShort = new Intl.DateTimeFormat('en-US', { ...(timezone ? { timeZone: timezone } : {}), weekday: 'short' }).format(now)
    const todayDow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(todayShort)
    if (todayDow < 0) break
    offsetDays = ((w.kind as number) - todayDow + 7) % 7
    // "Friday next week" is the Friday of the following week, also when this week's Friday is still ahead.
    // "Next Tuesday", said on a Tuesday, is not today.
    const daysLeftThisWeek = (7 - ((todayDow + 6) % 7)) - 1 // Monday starts the week
    if (NEXT_WEEK_RE.test(message) && offsetDays <= daysLeftThisWeek) offsetDays += 7
    else if (offsetDays === 0 && NEXT_WEEKDAY_RE.test(message)) offsetDays = 7
    break
  }
  if (offsetDays === null) return null
  return localDayIso(now.getTime() + offsetDays * 24 * 60 * 60 * 1000, timezone)
}

/** The visitor named a service AND a day in one message → fetch that day in
 *  full for that calendar. Pure; exported for tests. "mañana" alone is
 *  ambiguous in Spanish (tomorrow/morning) — the today-pattern claims
 *  "esta mañana", the bare word means tomorrow, matching booking usage. */
export function parseBookingFocus(
  message: string,
  services: Pick<BookingService, 'key' | 'label' | 'synonyms'>[],
  timezone: string | null,
  now: Date = new Date(),
): BookingFocus | null {
  const matched = servicesNamedIn(message, services)
  if (!matched.length) return null
  const dayIso = requestedDayIso(message, timezone, now)
  return dayIso ? { serviceKeys: matched, dayIso } : null
}

/** The services a message names, by key, label or synonym: at most two. */
export function servicesNamedIn(message: string, services: Pick<BookingService, 'key' | 'label' | 'synonyms'>[]): string[] {
  const text = message.toLowerCase()
  const matched: string[] = []
  for (const svc of services) {
    const needles = [svc.key.replace(/[_-]/g, ' '), svc.label, ...(svc.synonyms ?? [])]
      .map((n) => (n ?? '').toLowerCase().trim())
      .filter((n) => n.length >= 3)
    if (needles.some((n) => text.includes(n))) {
      matched.push(svc.key)
      if (matched.length >= 2) break
    }
  }
  return matched
}

/**
 * A practice with several services: which service and which day this CONVERSATION is about.
 *
 * The full day used to be shown only for the one message that named both. A visitor asks "do you have hyperbaric
 * oxygen on Friday?", is offered Friday's times, and answers "12:45 works, Jane Doe, 829-…": that message names
 * neither, Friday fell out of the list, and the assistant refused the time it had just offered (4 of 4 replays on
 * the wellness pilot's setup, 2026-12-08).
 *
 * So the service and the day are read from the visitor's recent messages, the latest first, and they may come in
 * different messages ("do you have HBOT?", then "what about Friday?"). The size of what is shown stays what one
 * message could ask for before: two services on the latest day, or one service on the two latest days.
 */
export function conversationFocus(
  lines: VisitorLine[],
  services: Pick<BookingService, 'key' | 'label' | 'synonyms'>[],
  timezone: string | null,
  now: Date = new Date(),
  /** Services the conversation is about without naming them: a practitioner asked for, or the only thing on offer. */
  forced: string[] = [],
): BookingFocus[] {
  const keys: string[] = forced.slice(0, 2)
  for (const line of [...lines].sort((x, y) => y.at.getTime() - x.at.getTime())) {
    for (const key of servicesNamedIn(line.text, services)) if (!keys.includes(key) && keys.length < 2) keys.push(key)
    if (keys.length >= 2) break
  }
  if (!keys.length) return []
  return namedDayIsos(lines, timezone, now, keys.length > 1 ? 1 : 2).map((dayIso) => ({ serviceKeys: keys, dayIso }))
}

/**
 * A practice with several services, a visitor who names a day and no service ("Do you have Tuesday at 10?").
 *
 * Each service's list is a short sample, so a day a few days ahead is often not in it at all. The assistant then
 * told the visitor that the day could not be booked, where it should have asked which service (suite of
 * 2026-12-10: 1 of 4 runs asked). The day is shown in full as soon as a service is named, so the assistant is
 * told exactly that. Null when a service is in focus, when there is one thing on offer only, when no day was
 * named, or when the day lies past the last bookable one (the horizon line covers that). Pure.
 */
export function serviceNeededFor(lines: VisitorLine[], servicesOnOffer: number, inFocus: number, timezone: string | null, now: Date = new Date()): { dayLabel: string } | null {
  if (inFocus > 0 || servicesOnOffer < 2) return null
  const [dayIso] = namedDayIsos(lines, timezone, now, 1)
  const last = lastBookableDayIso(now, timezone)
  if (!dayIso || (last && dayIso > last)) return null
  return { dayLabel: fmtParts(`${dayIso}T12:00:00Z`, 'UTC')?.day ?? dayIso }
}

// ── Practitioners with a calendar each (the same appointment type in Settings) ─────────
/**
 * Who gets an appointment at a time when the visitor has no preference (Veit's ruling, 2026-12-09): the
 * practitioner with the most free times left that day; when equal, the first in the Settings list. Null when
 * nobody is free at that time. Pure.
 */
export function pickPoolMember(members: BookingService[], rawByService: Map<string, string[]>, slotIso: string, now: Date, timezone: string | null): BookingService | null {
  const at = Date.parse(slotIso)
  const dayIso = localDayIso(slotIso, timezone)
  if (Number.isNaN(at) || !dayIso) return null
  let best: { member: BookingService; free: number } | null = null
  for (const member of members) {
    const raw = rawByService.get(member.key) ?? []
    if (!raw.some((iso) => Date.parse(iso) === at)) continue
    const free = freeOnDay(raw, dayIso, now, timezone).length
    if (!best || free > best.free) best = { member, free }
  }
  return best?.member ?? null
}

const asPractitioner = (m: BookingService): Practitioner => ({ userId: m.key, name: m.label, firstName: '', lastName: '', aliases: m.synonyms })

/**
 * The practitioner the ASSISTANT understood the visitor to want (agent/practitioner-choice.ts), where the name
 * matching caught nobody: a member's key (the code of their calendar, or their CRM user id), or 'anyone'.
 * unlessLatestSays: it comes from an earlier turn, so a practitioner (or "anyone") that the name matching reads
 * in the visitor's newest message goes first.
 */
export interface WantedPractitioner {
  key: string
  unlessLatestSays: boolean
}

/** What the several-services view is built from once practitioners' calendars are pooled. */
export interface PooledView {
  info: BookingInfo
  /** Free times per service code, the combined lists under the pools' codes included. */
  raw: Map<string, string[]>
  /** The services as the assistant sees them now: a pool, or the practitioner asked for, in place of its members. */
  cfg: BookingService[]
  /** Service codes this conversation is about without naming them. */
  forced: string[]
  pools: Array<{ pool: ServicePool; member: BookingService | null }>
}

/**
 * Calendars that share an appointment type are one appointment with several practitioners. A clinic that gives
 * each practitioner a calendar used to work only for visitors who named one: asked for "Thursday at 2:00 PM"
 * without a name, the assistant said the time was not open although one practitioner had it free, in 4 of 4
 * replays (2026-12-09). Nothing looked across the calendars.
 *
 * Here the members of a pool are shown as ONE list, every time at which at least one of them is free, under the
 * pool's own code. When the visitor asks for one of them by name, that practitioner's own list takes its place.
 * A practice whose services share no appointment type is returned unchanged. Pure.
 */
export function pooledView(base: BookingInfo, rawByService: Map<string, string[]>, servicesCfg: BookingService[], lines: VisitorLine[], now: Date, timezone: string | null, wanted: WantedPractitioner | null = null): PooledView {
  // A calendar whose free times depend on another calendar's bookings keeps its own handling.
  const pools = servicePools(servicesCfg).filter((p) => p.members.every((m) => !m.exclusiveWith?.length))
  if (!pools.length || !base.services) return { info: base, raw: rawByService, cfg: servicesCfg, forced: [], pools: [] }
  const raw = new Map(rawByService)
  const poolOf = new Map<string, ServicePool>()
  for (const pool of pools) for (const m of pool.members) poolOf.set(m.key, pool)
  const chosen = new Map<string, BookingService | null>()
  const states: PoolState[] = []
  for (const pool of pools) {
    const union = new Map<number, string>()
    for (const m of pool.members) for (const iso of rawByService.get(m.key) ?? []) if (!union.has(Date.parse(iso))) union.set(Date.parse(iso), iso)
    raw.set(pool.key, [...union.entries()].sort((x, y) => x[0] - y[0]).map(([, iso]) => iso))
    const team = pool.members.map(asPractitioner)
    const latest = lines[0] ? practitionerIn(lines[0].text, team) : { named: null, anyone: false }
    // What the assistant understood goes before the name matching, unless it is from an earlier turn and the
    // newest message itself names somebody or says that anybody will do.
    const use = wanted && !(wanted.unlessLatestSays && (latest.named || latest.anyone)) && (wanted.key === 'anyone' || pool.members.some((m) => m.key === wanted.key)) ? wanted : null
    const asked = use ? null : conversationPractitioner(lines, team)
    const member = use ? (pool.members.find((m) => m.key === use.key) ?? null) : asked ? (pool.members.find((m) => m.key === asked.userId) ?? null) : null
    chosen.set(pool.key, member)
    const anyone = !member && (use?.key === 'anyone' || latest.anyone)
    states.push({ key: pool.key, label: pool.label, practitioners: pool.members.map((m) => m.label), ...(member ? { asked: { key: member.key, name: member.label } } : {}), ...(anyone ? { anyone: true } : {}) })
  }
  const services: ServiceSlots[] = []
  const cfg: BookingService[] = []
  const emitted = new Set<string>()
  for (const svc of servicesCfg) {
    const pool = poolOf.get(svc.key)
    if (!pool) {
      cfg.push(svc)
      const own = base.services.find((x) => x.key === svc.key)
      if (own) services.push(own)
      continue
    }
    if (emitted.has(pool.key)) continue
    emitted.add(pool.key)
    const member = chosen.get(pool.key) ?? null
    if (member) {
      cfg.push(member)
      services.push(base.services.find((x) => x.key === member.key) ?? { key: member.key, label: member.label, slots: [] })
    } else {
      cfg.push({ key: pool.key, label: pool.label, calendarId: '', synonyms: [] })
      services.push({ key: pool.key, label: pool.label, slots: pickSlots(raw.get(pool.key) ?? [], now, timezone, SERVICE_CAPS) })
    }
  }
  // What the conversation is about without naming it: the practitioner asked for, or the one thing on offer.
  const forced = pools.map((p) => chosen.get(p.key)?.key ?? null).filter((k): k is string => Boolean(k))
  if (!forced.length && cfg.length === 1 && pools.length === 1) forced.push(pools[0].key)
  const shown = services.filter((x) => x.slots.length > 0 || emittedKeys(pools, chosen).has(x.key))
  return {
    info: { ...base, services: shown, slots: shown.flatMap((x) => x.slots), pools: states },
    raw,
    cfg,
    forced,
    pools: pools.map((pool) => ({ pool, member: chosen.get(pool.key) ?? null })),
  }
}

/** The codes that stand for a pool in the view (the pool's own, or the practitioner asked for). */
function emittedKeys(pools: ServicePool[], chosen: Map<string, BookingService | null>): Set<string> {
  return new Set(pools.map((p) => chosen.get(p.key)?.key ?? p.key))
}

// ── A practice with ONE calendar: the days the visitor named, in full ──────
/** What the visitor wrote and when: "tomorrow" means the day after the message, not the day after now. */
export interface VisitorLine {
  text: string
  at: Date
}

/**
 * The days named in a conversation, the latest first, at most `max`, none in the past.
 *
 * The earlier lines count too: a visitor names the day in one message ("Thursday at 4:30") and gives name and
 * number in the next. The time they were offered has to be in the list on that later turn as well, or the booking
 * the assistant attaches is rejected as a time that was never offered.
 */
export function namedDayIsos(lines: VisitorLine[], timezone: string | null, now: Date = new Date(), max = 2): string[] {
  const todayIso = localDayIso(now, timezone)
  const out: string[] = []
  for (const line of [...lines].sort((x, y) => y.at.getTime() - x.at.getTime())) {
    const day = requestedDayIso(line.text, timezone, line.at)
    if (!day || (todayIso && day < todayIso) || out.includes(day)) continue
    out.push(day)
    if (out.length >= max) break
  }
  return out
}

/**
 * A practice with one calendar shows today's and tomorrow's free times in full and every later day as a sample
 * (pickSlots). A sample made the assistant deny a time that was in it, in one of five replays, and a free time
 * outside it could not be booked at all: the rule said the full day "appears once they confirm the day", and for
 * one calendar it never did (Meta Muse on the demo clinic, 2026-12-08).
 *
 * Here the days the visitor named replace their sample with the whole day. A day after the last bookable one
 * (lastBookableDayIso) is not shown and is reported as beyond. Pure.
 */
export function focusNamedDays(base: BookingInfo, raw: string[], dayIsos: string[], now: Date, timezone: string | null): BookingInfo {
  if (base.services || !dayIsos.length) return base
  const lastIso = lastBookableDayIso(now, timezone)
  let slots = [...base.slots]
  const namedDays: NamedDay[] = []
  for (const dayIso of dayIsos) {
    const label = fmtParts(`${dayIso}T12:00:00Z`, 'UTC')?.day ?? dayIso
    if (lastIso && dayIso > lastIso) {
      slots = slots.filter((sl) => localDayIso(sl.startIso, timezone) !== dayIso)
      namedDays.push({ dayIso, label, state: 'beyond' })
      continue
    }
    const full = expandDay(raw, dayIso, now, timezone)
    slots = [...slots.filter((sl) => localDayIso(sl.startIso, timezone) !== dayIso), ...full]
    // expandDay thins a day with more free times than fit: then the list is a selection, not the whole day.
    const free = freeOnDay(raw, dayIso, now, timezone).length
    namedDays.push({ dayIso, label, state: !full.length ? 'none' : full.length < free ? 'selection' : 'full' })
  }
  slots.sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso))
  return { ...base, slots, namedDays }
}

// ── The time the visitor asks for, looked up by code ───────────────────────
const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 }
const MINUTE_WORDS: Record<string, number> = { fifteen: 15, thirty: 30, 'forty five': 45, 'forty-five': 45 }
const NUM = Object.keys(NUMBER_WORDS).join('|')
const AMPM = String.raw`(a\.?m\.?|p\.?m\.?)`
// "9:00", "9:00 AM", "16:30".
const CLOCK_RE = new RegExp(String.raw`(?<![\d:/.-])([01]?\d|2[0-3]):([0-5]\d)(?![\d:])(?:\s*${AMPM}(?![a-z]))?`, 'gi')
// "9 am", "9am", "9 p.m."
const HOUR_AMPM_RE = new RegExp(String.raw`(?<![\d:.,$/-])(1[0-2]|0?[1-9])\s*${AMPM}(?![a-z])`, 'gi')
// "at 9", "around 4", "a las 3": an hour with nothing that makes it a date, a count or a length.
const AT_HOUR_RE = /\b(?:at|around|by|a las|a la)\s+(1[0-2]|0?[1-9])(?![\d:/.,-]|\s*(?:a\.?m|p\.?m|%|people|persons|personas|min|minutes|minutos|hours|horas|sessions|times|days|weeks|of|de\s+(?!la\b))\b)/gi
// "ten thirty", "two o'clock", "nine a.m." in words (phone calls are transcribed like this).
const WORD_TIME_RE = new RegExp(String.raw`\b(${NUM})(?:\s+(fifteen|thirty|forty[- ]five))?(?:\s*(o'?clock)|\s*${AMPM}(?![a-z]))`, 'gi')
const WORD_HALF_RE = new RegExp(String.raw`\b(${NUM})\s+(fifteen|thirty|forty[- ]five)\b`, 'gi')
const NOON_RE = /\b(noon|midday|mediod[ií]a)\b/gi
const MORNING_RE = /\b(in the morning|this morning|tomorrow morning|de la mañana|por la mañana)\b/i
const LATER_RE = /\b(in the afternoon|this afternoon|in the evening|this evening|tonight|de la tarde|por la tarde|de la noche|por la noche)\b/i

/** A time of day as written: one reading in minutes after midnight, or two when "9" may be morning or evening. */
export interface WrittenTime {
  readings: number[]
}

/**
 * The times of day a message names, in the order written, at most two.
 *
 * A time with AM or PM, in 24-hour form, or beside "in the morning" / "de la tarde" has one reading. A bare
 * "at 9" or "4:30" has two, and the calendar decides which one is meant (askedTimes). Phone numbers, dates,
 * prices and lengths are not times: a time needs a colon, AM/PM, o'clock, or "at" before it.
 */
export function timesInMessage(message: string, max = 2): WrittenTime[] {
  const found: Array<{ at: number; end: number; h: number; m: number; ampm: string | null; clock24: boolean }> = []
  const add = (at: number, len: number, h: number, m: number, ampm: string | null, clock24 = false) => {
    if (found.some((f) => at < f.end && f.at < at + len)) return
    found.push({ at, end: at + len, h, m, ampm: ampm ? ampm.toLowerCase().replace(/\./g, '') : null, clock24 })
  }
  for (const x of message.matchAll(CLOCK_RE)) add(x.index!, x[0].length, Number(x[1]), Number(x[2]), x[3] ?? null, Number(x[1]) > 12 || x[1] === '0' || x[1] === '00')
  for (const x of message.matchAll(HOUR_AMPM_RE)) add(x.index!, x[0].length, Number(x[1]), 0, x[2])
  for (const x of message.matchAll(WORD_TIME_RE)) add(x.index!, x[0].length, NUMBER_WORDS[x[1].toLowerCase()], x[2] ? MINUTE_WORDS[x[2].toLowerCase().replace('-', ' ')] : 0, x[4] ?? null)
  for (const x of message.matchAll(WORD_HALF_RE)) add(x.index!, x[0].length, NUMBER_WORDS[x[1].toLowerCase()], MINUTE_WORDS[x[2].toLowerCase().replace('-', ' ')], null)
  for (const x of message.matchAll(NOON_RE)) add(x.index!, x[0].length, 12, 0, 'pm')
  for (const x of message.matchAll(AT_HOUR_RE)) add(x.index!, x[0].length, Number(x[1]), 0, null)
  const morning = MORNING_RE.test(message)
  const later = LATER_RE.test(message)
  const cue = morning && !later ? 'am' : later && !morning ? 'pm' : null
  return found
    .sort((x, y) => x.at - y.at)
    .slice(0, max)
    .map(({ h, m, ampm, clock24 }) => {
      const half = ampm ?? (clock24 ? null : cue)
      if (clock24 && !ampm) return { readings: [h * 60 + m] }
      if (half === 'am') return { readings: [(h % 12) * 60 + m] }
      if (half === 'pm') return { readings: [((h % 12) + 12) * 60 + m] }
      return { readings: h === 12 ? [12 * 60 + m] : [h * 60 + m, (h + 12) * 60 + m] }
    })
}

/** Minutes after midnight of an instant, on the practice's clock. */
function localMinutes(iso: string, timezone: string | null): number | null {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { ...(timezone ? { timeZone: timezone } : {}), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d)
    const h = Number(parts.find((p) => p.type === 'hour')?.value)
    const m = Number(parts.find((p) => p.type === 'minute')?.value)
    return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null
  } catch {
    return null
  }
}

/** The calendar's free times on one practice-local day that may still be offered (not within the lead time). */
function freeOnDay(raw: string[], dayIso: string, now: Date, timezone: string | null): string[] {
  return raw.filter((iso) => {
    const t = Date.parse(iso)
    return !Number.isNaN(t) && t - now.getTime() >= MIN_LEAD_MS && localDayIso(iso, timezone) === dayIso
  })
}

/**
 * Look the times the visitor asked for up in the calendar's own free times of one day. Pure.
 *
 * Even with the whole day in front of it the assistant sometimes said that a listed time was not listed (1 of 8
 * replays on the wellness pilot's lists, 2026-12-08; with a sample it was 1 in 5). Whether a time is free is not
 * a matter of reading: code can answer it. The answer is handed to the assistant as a fact, and a free time that
 * the list left out (a thinned day) is put into the list, so the booking is accepted.
 *
 * A bare "at 9" is read by the calendar: the reading that is free is meant. When both are free, or none can be
 * told from the day's hours, nothing is said.
 */
export function askedTimes(message: string, raw: string[], dayIso: string, now: Date, timezone: string | null): Array<AskedTime & { minutes: number }> {
  const day = freeOnDay(raw, dayIso, now, timezone)
    .map((iso) => ({ iso, min: localMinutes(iso, timezone) }))
    .filter((x): x is { iso: string; min: number } => x.min !== null)
    .sort((a, b) => a.min - b.min)
  if (!day.length) return []
  const dayLabel = fmtParts(`${dayIso}T12:00:00Z`, 'UTC')?.day ?? dayIso
  const timeLabel = (min: number) => `${((Math.floor(min / 60) + 11) % 12) + 1}:${String(min % 60).padStart(2, '0')} ${min >= 720 ? 'PM' : 'AM'}`
  const out: Array<AskedTime & { minutes: number }> = []
  for (const t of timesInMessage(message)) {
    const free = t.readings.filter((r) => day.some((d) => d.min === r))
    let minutes: number
    if (free.length === 1) minutes = free[0]
    else if (free.length > 1) continue
    else {
      const within = t.readings.filter((r) => r >= day[0].min && r <= day[day.length - 1].min)
      if (within.length === 1) minutes = within[0]
      else if (t.readings.length === 1) minutes = t.readings[0]
      else continue
    }
    if (out.some((o) => o.minutes === minutes)) continue
    const hit = day.find((d) => d.min === minutes)
    const before = [...day].reverse().find((d) => d.min < minutes)
    const after = day.find((d) => d.min > minutes)
    out.push({
      minutes,
      dayLabel,
      timeLabel: timeLabel(minutes),
      free: Boolean(hit),
      ...(hit ? { startIso: hit.iso } : {}),
      nearest: hit ? [] : [before, after].filter((d): d is { iso: string; min: number } => Boolean(d)).map((d) => timeLabel(d.min)),
    })
  }
  return out
}

/** One offered slot built from a raw free time (for a free time the list had left out). */
function offeredFrom(iso: string, now: Date, timezone: string | null): OfferedSlot | null {
  const p = fmtParts(iso, timezone)
  if (!p) return null
  const todayLabel = fmtParts(now.toISOString(), timezone)?.day ?? null
  const tomorrowLabel = fmtParts(new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(), timezone)?.day ?? null
  return { startIso: iso, label: `${p.day} at ${p.time}`, dayLabel: p.day, timeLabel: p.time, relative: p.day === todayLabel ? 'TODAY' : p.day === tomorrowLabel ? 'TOMORROW' : null, sampled: false }
}

/** A list of offered slots with the free times the visitor asked for added where the list lacked them. */
export function withAsked(slots: OfferedSlot[], asked: AskedTime[], now: Date, timezone: string | null): OfferedSlot[] {
  const have = new Set(slots.map((sl) => Date.parse(sl.startIso)))
  const extra = asked
    .filter((a) => a.free && a.startIso && !have.has(Date.parse(a.startIso)))
    .map((a) => offeredFrom(a.startIso!, now, timezone))
    .filter((sl): sl is OfferedSlot => Boolean(sl))
  return extra.length ? [...slots, ...extra].sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso)) : slots
}

/** What the one-calendar view is built from. */
export interface SingleFocus {
  message: string
  earlier: VisitorLine[]
  now: Date
  timezone: string | null
  /** The practitioners who can be asked for at this practice (empty: none). */
  team?: Array<{ userId: string; name: string }>
  /** The practitioner this conversation asks for, with that team member's own free times. */
  member?: { userId: string; name: string; raw: string[] } | null
  /** This message says that any practitioner will do. */
  anyone?: boolean
}

/**
 * The list of times for a practice with one calendar, for this conversation: the days the visitor named in full,
 * the asked time looked up, and, when the visitor asked for a practitioner, that practitioner's own free times
 * in place of the practice's (agent/practitioners.ts). Pure.
 *
 * A practitioner without any free time in the days the assistant sees does not empty the list: it stays the
 * practice's, and the assistant is told. When the practitioner is not free at the asked time, the practice's own
 * times say whether somebody else is.
 */
export function focusSingle(info: BookingInfo, raw: string[], f: SingleFocus): BookingInfo {
  if (info.services || !info.slots.length) return info
  const { now, timezone } = f
  const lines = [{ text: f.message, at: now }, ...f.earlier]
  const ownSample = f.member ? pickSlots(f.member.raw, now, timezone) : []
  const member = f.member && ownSample.length ? f.member : null
  const ownRaw = member ? member.raw : raw
  const days = namedDayIsos(lines, timezone, now)
  let out = focusNamedDays(member ? { ...info, slots: ownSample } : info, ownRaw, days, now, timezone)
  const state = out.namedDays?.find((d) => d.dayIso === days[0])?.state
  if (days.length && state !== 'beyond') {
    let asked: AskedTime[] = []
    if (state !== 'none') {
      asked = askedTimes(f.message, ownRaw, days[0], now, timezone).map(({ minutes, ...a }) => {
        if (!member) return a
        const others = !a.free && freeOnDay(raw, days[0], now, timezone).some((iso) => localMinutes(iso, timezone) === minutes)
        return { ...a, practitioner: member.name, ...(others ? { otherFree: true } : {}) }
      })
    } else if (member) {
      // The practitioner has no free time that day at all: is the asked time free with somebody else?
      asked = askedTimes(f.message, raw, days[0], now, timezone).map(({ minutes: _m, startIso: _s, ...a }) => ({ ...a, free: false, nearest: [], practitioner: member.name, ...(a.free ? { otherFree: true } : {}) }))
    }
    if (asked.length) out = { ...out, slots: withAsked(out.slots, asked, now, timezone), asked }
  }
  const team = f.team ?? []
  if (team.length) {
    out = {
      ...out,
      practitioners: team.map((t) => t.name),
      ...(f.member ? { practitioner: { userId: f.member.userId, name: f.member.name, hasTimes: Boolean(member) } } : {}),
      ...(!f.member && f.anyone ? { anyPractitioner: true } : {}),
    }
  }
  return out
}

// ── Service-hours lines (authoritative "how late" answers) ─────────────────
const calendarCfgCache = new Map<string, { cfg: GhlCalendarConfig | null; expires: number }>()
const CAL_CFG_MS = 10 * 60 * 1000

async function calendarConfigFor(apiKey: string, calendarId: string): Promise<GhlCalendarConfig | null> {
  const hit = calendarCfgCache.get(calendarId)
  if (hit && hit.expires > Date.now()) return hit.cfg
  const cfg = await getGhlCalendarConfig(apiKey, calendarId)
  calendarCfgCache.set(calendarId, { cfg, expires: Date.now() + CAL_CFG_MS })
  return cfg
}

function fmtWall(h: number, m: number): string {
  const ampm = h >= 12 ? 'PM' : 'AM'
  const hr = h % 12 === 0 ? 12 : h % 12
  return `${hr}:${String(m).padStart(2, '0')} ${ampm}`
}

/** "…open until C; the last appointment starts at C − duration" for one
 *  clinic-local date. Pure; exported for tests. Null when the calendar has
 *  no hours that weekday. */
export function windowLineFor(
  label: string,
  cfg: GhlCalendarConfig,
  durationMinutes: number,
  dayIso: string,
  dayName: string,
): string | null {
  const dow = new Date(`${dayIso}T12:00:00Z`).getUTCDay()
  const blocks = cfg.openHours.filter((b) => (b.daysOfTheWeek ?? []).includes(dow)).flatMap((b) => b.hours ?? [])
  if (!blocks.length) return null
  const open = blocks.reduce((a, b) => (b.openHour * 60 + b.openMinute < a.openHour * 60 + a.openMinute ? b : a))
  const close = blocks.reduce((a, b) => (b.closeHour * 60 + b.closeMinute > a.closeHour * 60 + a.closeMinute ? b : a))
  const closeMin = close.closeHour * 60 + close.closeMinute
  const lastStart = closeMin - durationMinutes
  if (lastStart < open.openHour * 60 + open.openMinute) return null
  return `${label} — ${dayName}: ${fmtWall(open.openHour, open.openMinute)} to ${fmtWall(close.closeHour, close.closeMinute)}; the last appointment starts at ${fmtWall(Math.floor(lastStart / 60), lastStart % 60)}.`
}

/** Busy-interval filter for exclusiveWith services: a slot survives only if
 *  [start, start+duration) overlaps no booked (non-cancelled) event on the
 *  excluded services' calendars. Event-fetch failures fail OPEN (slots kept)
 *  — GHL's own same-staff blocking remains the first line of defense. */
async function applyExclusiveWithFilter(
  ownerUserId: string,
  services: BookingService[],
  fetched: ServiceSlots[],
  startMs: number,
  endMs: number,
): Promise<void> {
  const { getGhlCredentials } = await import('../lib/ghl/settings')
  const { listGhlCalendarEvents } = await import('../lib/ghl/client')
  const creds = await getGhlCredentials(ownerUserId)
  if (!creds) return
  const byKey = new Map(services.map((s) => [s.key, s]))
  const busyByCalendar = new Map<string, { start: number; end: number }[]>()
  for (const svc of services) {
    if (!svc.exclusiveWith?.length) continue
    const mine = fetched.find((f) => f.key === svc.key)
    if (!mine || !mine.slots.length) continue
    const busy: { start: number; end: number }[] = []
    for (const exKey of svc.exclusiveWith) {
      const exCal = byKey.get(exKey)?.calendarId
      if (!exCal) continue
      if (!busyByCalendar.has(exCal)) {
        try {
          const events = await listGhlCalendarEvents(creds.apiKey, creds.locationId, exCal, startMs, endMs)
          busyByCalendar.set(
            exCal,
            events
              .filter((e) => e.appointmentStatus !== 'cancelled')
              .map((e) => ({ start: Date.parse(e.startTime), end: Date.parse(e.endTime) }))
              .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end)),
          )
        } catch (err) {
          logger.warn({ err, calendarId: exCal }, '[agent] exclusiveWith event fetch failed — filter skipped for this calendar')
          busyByCalendar.set(exCal, [])
        }
      }
      busy.push(...(busyByCalendar.get(exCal) ?? []))
    }
    if (!busy.length) continue
    const durMs = (svc.durationMinutes ?? 60) * 60 * 1000
    mine.slots = mine.slots.filter((slot) => {
      const s = Date.parse(slot.startIso)
      if (!Number.isFinite(s)) return true
      const e = s + durMs
      return !busy.some((iv) => s < iv.end && e > iv.start)
    })
  }
}

/** Full-detail expansion of one clinic-local day from a raw slot list.
 * 2026-11-05 second pass: the first version broke at 16 slots, which chopped
 * a 22-slot HBOT day at 2:15 PM and resurrected the exact "truncation read
 * as the latest availability" bug this path exists to kill. A focused day is
 * now taken whole up to 36 slots; a denser day is thinned EVENLY with the
 * first and last slots always kept, so the day's true end is always visible. */
const MAX_FOCUS_DAY_SLOTS = 36
export function expandDay(all: string[], dayIso: string, now: Date, timezone: string | null): OfferedSlot[] {
  const todayLabel = fmtParts(now.toISOString(), timezone)?.day ?? null
  const tomorrowLabel = fmtParts(new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(), timezone)?.day ?? null
  let isos = all.filter((iso) => {
    const t = Date.parse(iso)
    return !Number.isNaN(t) && t - now.getTime() >= MIN_LEAD_MS && localDayIso(iso, timezone) === dayIso
  })
  if (isos.length > MAX_FOCUS_DAY_SLOTS) {
    const keep = new Set<string>([isos[0], isos[isos.length - 1]])
    const stride = (isos.length - 1) / (MAX_FOCUS_DAY_SLOTS - 1)
    for (let i = 1; i < MAX_FOCUS_DAY_SLOTS - 1; i++) keep.add(isos[Math.round(i * stride)])
    isos = isos.filter((iso) => keep.has(iso))
  }
  const out: OfferedSlot[] = []
  for (const iso of isos) {
    const p = fmtParts(iso, timezone)
    if (!p) continue
    out.push({
      startIso: iso,
      label: `${p.day} at ${p.time}`,
      dayLabel: p.day,
      timeLabel: p.time,
      relative: p.day === todayLabel ? 'TODAY' : p.day === tomorrowLabel ? 'TOMORROW' : null,
      sampled: false,
    })
  }
  return out
}

/** Merge a focused day's full inventory into (a clone of) the cached info and
 *  attach authoritative service-hours lines. Never mutates the cached base. */
async function applyFocus(
  base: BookingInfo,
  rawByService: Map<string, string[]>,
  focus: BookingFocus,
  ownerUserId: string,
  timezone: string | null,
  servicesCfg: BookingService[],
): Promise<BookingInfo> {
  if (!base.services) return base
  const now = new Date()
  const services = base.services.map((s) => ({ ...s, slots: [...s.slots] }))
  for (const key of focus.serviceKeys) {
    const raw = rawByService.get(key)
    if (!raw) continue
    // exclusiveWith services (e.g. consultations) have their raw lists
    // busy-filtered AFTER fetch — expanding from raw would re-offer blocked
    // times, so those keep the sampled view (hours lines still attach).
    if (servicesCfg.find((s) => s.key === key)?.exclusiveWith?.length) continue
    const full = expandDay(raw, focus.dayIso, now, timezone)
    const idx = services.findIndex((s) => s.key === key)
    if (idx >= 0) {
      const dayLabel = full[0]?.dayLabel ?? null
      const kept = dayLabel === null
        ? services[idx].slots.filter((sl) => localDayIso(sl.startIso, timezone) !== focus.dayIso)
        : services[idx].slots.filter((sl) => sl.dayLabel !== dayLabel)
      services[idx] = { ...services[idx], slots: [...kept, ...full].sort((a, b) => a.startIso.localeCompare(b.startIso)) }
    } else if (full.length) {
      const cfg = servicesCfg.find((s) => s.key === key)
      services.push({ key, label: cfg?.label ?? key, slots: full })
    }
  }
  // Service-hours lines (today + the focused day) for the focused services.
  try {
    const { getGhlCredentials } = await import('../lib/ghl/settings')
    const creds = await getGhlCredentials(ownerUserId)
    if (creds) {
      const todayIso = localDayIso(now, timezone)
      const days = [...new Set([todayIso, focus.dayIso].filter(Boolean))] as string[]
      for (const key of focus.serviceKeys) {
        const svcCfg = servicesCfg.find((s) => s.key === key)
        const svc = services.find((s) => s.key === key)
        if (!svcCfg?.calendarId || !svc) continue
        const cal = await calendarConfigFor(creds.apiKey, svcCfg.calendarId)
        if (!cal) continue
        const dur = svcCfg.durationMinutes ?? cal.slotDurationMinutes ?? 60
        const lines = days
          .map((d) => {
            const dayName = fmtParts(`${d}T12:00:00Z`, timezone)?.day ?? d
            return windowLineFor(svc.label, cal, dur, d, dayName)
          })
          .filter((l): l is string => Boolean(l))
        if (lines.length) svc.windowLines = [...new Set([...(svc.windowLines ?? []), ...lines])]
      }
    }
  } catch (err) {
    logger.warn({ err }, '[agent] service-hours lines skipped')
  }
  const withSlots = services.filter((s) => s.slots.length > 0 || (s.windowLines?.length ?? 0) > 0)
  return { ...base, services: withSlots, slots: withSlots.flatMap((s) => s.slots) }
}

export async function bookingInfoFor(accountId: string, ownerUserId: string, visitorMessage?: string, earlier: VisitorLine[] = [], wanted: WantedPractitioner | null = null): Promise<BookingInfo> {
  // One calendar: the days named in this conversation are shown in full (focusNamedDays).
  const single = async (info: BookingInfo, raw: string[] | null, timezone: string | null, ctx: SingleCtx | null): Promise<BookingInfo> => {
    if (!visitorMessage || !raw || info.services || !info.slots.length) return info
    const now = new Date()
    // A practitioner the visitor asked for (agent/practitioners.ts): their own free times replace the practice's.
    let team: Array<{ userId: string; name: string }> = []
    let member: SingleFocus['member'] = null
    let anyone = false
    let who: PractitionerChoice | undefined
    if (ctx && ctx.mode === 'direct-ghl') {
      try {
        const practitioners = await practitionersFor(accountId, ownerUserId, ctx.calendarId)
        const latest = practitionerIn(visitorMessage, practitioners)
        const use = wanted && !(wanted.unlessLatestSays && (latest.named || latest.anyone)) && (wanted.key === 'anyone' || practitioners.some((p) => p.userId === wanted.key)) ? wanted : null
        const asked = use ? (practitioners.find((p) => p.userId === use.key) ?? null) : conversationPractitioner([{ text: visitorMessage, at: now }, ...earlier], practitioners)
        team = practitioners.map((p) => ({ userId: p.userId, name: p.name }))
        anyone = practitioners.length > 0 && (use?.key === 'anyone' || latest.anyone)
        if (asked) member = { userId: asked.userId, name: asked.name, raw: await memberFreeTimes(accountId, ownerUserId, ctx, asked.userId, timezone) }
        // Every team member's own free times: a booking with a practitioner the assistant understood, where the
        // name matching above caught nobody, is checked against them (practitioner-choice.ts).
        if (practitioners.length) {
          const own = await Promise.all(practitioners.map((p) => memberFreeTimes(accountId, ownerUserId, ctx, p.userId, timezone).catch(() => null)))
          if (own.every((x): x is string[] => x !== null)) {
            who = {
              members: practitioners.map((p) => ({ key: p.userId, name: p.name, aliases: p.aliases ?? [], pool: null })),
              free: Object.fromEntries(practitioners.map((p, i) => [p.userId, own[i]!.map((iso) => Date.parse(iso)).filter((t) => !Number.isNaN(t))])),
              timezone,
            }
          }
        }
      } catch (err) {
        logger.warn({ err, accountId }, '[agent] practitioner view failed — the practice list holds')
        member = null
        who = undefined
      }
    }
    const focused = focusSingle(info, raw, { message: visitorMessage, earlier, now, timezone, team, member, anyone })
    return who ? { ...focused, who } : focused
  }
  // Several services: the service and the day this conversation is about, in full (conversationFocus).
  const several = async (info: BookingInfo, rawByService: Map<string, string[]> | null, timezone: string | null): Promise<BookingInfo> => {
    if (!visitorMessage || !rawByService || !info.services) return info
    try {
      const account = await prisma.account.findUnique({ where: { id: accountId }, select: { agentBookingMode: true, agentBookingConfig: true } })
      const servicesCfg = servicesForMode(parseBookingServices(account?.agentBookingConfig), normalizeBookingMode(account?.agentBookingMode)) ?? []
      const now = new Date()
      const lines = [{ text: visitorMessage, at: now }, ...earlier]
      // Practitioners with a calendar each are shown as one combined list, or as the one asked for (pooledView).
      const view = pooledView(info, rawByService, servicesCfg, lines, now, timezone, wanted)
      const allRaw = rawByService
      rawByService = view.raw
      const allCfg = servicesCfg
      const visibleCfg = view.cfg
      let out = view.info
      const choosable = view.pools.flatMap(({ pool }) => pool.members.map((m) => ({ key: m.key, name: m.label, aliases: m.synonyms ?? [], pool: pool.key })))
      if (choosable.length) {
        out = {
          ...out,
          who: {
            members: choosable,
            free: Object.fromEntries(choosable.map((m) => [m.key, (allRaw.get(m.key) ?? []).map((iso) => Date.parse(iso)).filter((t) => !Number.isNaN(t))])),
            timezone,
          },
        }
      }
      const focuses = conversationFocus(lines, visibleCfg, timezone, now, view.forced)
      const serviceNeeded = serviceNeededFor(lines, visibleCfg.length, focuses.length, timezone, now)
      if (serviceNeeded) out = { ...out, serviceNeeded }
      for (const focus of focuses) {
        out = await applyFocus(out, rawByService, focus, ownerUserId, timezone, visibleCfg)
      }
      // The time asked for in this message, for the services in focus on the latest day: looked up, not read
      // off the list. Not for a service whose free times are filtered by another calendar after the fetch.
      const asked: AskedTime[] = []
      const noTimeDays: NonNullable<BookingInfo['practitionerDays']> = []
      if (focuses.length && out.services) {
        const services = out.services.map((sv) => ({ ...sv }))
        for (const key of focuses[0].serviceKeys) {
          const rawSvc = rawByService.get(key)
          const cfg = visibleCfg.find((sv) => sv.key === key)
          const idx = services.findIndex((sv) => sv.key === key)
          if (!rawSvc || idx < 0 || cfg?.exclusiveWith?.length) continue
          const pooled = view.pools.find((p) => (p.member?.key ?? p.pool.key) === key)
          // A time another practitioner has free is listed under that practitioner's code too, so that the
          // booking is accepted when the visitor agrees to them.
          const offerOthers = (list: AskedTime[]) => {
            for (const f of list) {
              for (const other of f.others ?? []) {
                const iso = freeOnDay(allRaw.get(other.key) ?? [], focuses[0].dayIso, now, timezone).find((x) => fmtParts(x, timezone)?.time === f.timeLabel)
                const slot = iso ? offeredFrom(iso, now, timezone) : null
                if (!slot) continue
                const j = services.findIndex((sv) => sv.key === other.key)
                if (j >= 0) services[j] = { ...services[j], slots: withAsked(services[j].slots, [{ ...f, free: true, startIso: iso }], now, timezone) }
                else services.push({ key: other.key, label: allCfg.find((c) => c.key === other.key)?.label ?? other.name, slots: [slot] })
              }
            }
          }
          // The practitioner asked for has no free time at all on that day (a day they do not work, or a full
          // one): the assistant is told so, with the practitioners who do have time, instead of being left
          // with a list that simply lacks the day (the demo's two calendars, 2026-12-09).
          const lastDay = lastBookableDayIso(now, timezone)
          if (pooled?.member && !(lastDay && focuses[0].dayIso > lastDay) && freeOnDay(rawSvc, focuses[0].dayIso, now, timezone).length === 0) {
            const member = pooled.member
            const dayIso = focuses[0].dayIso
            const withTime = pooled.pool.members.filter((m) => m.key !== member.key && freeOnDay(allRaw.get(m.key) ?? [], dayIso, now, timezone).length > 0)
            const none: AskedTime[] = askedTimes(visitorMessage, rawByService.get(pooled.pool.key) ?? [], dayIso, now, timezone).map(({ minutes, startIso: _iso, ...a }) => {
              const others = withTime
                .filter((m) => freeOnDay(allRaw.get(m.key) ?? [], dayIso, now, timezone).some((iso) => localMinutes(iso, timezone) === minutes))
                .map((m) => ({ key: m.key, name: m.label }))
              return { ...a, free: false, nearest: [], serviceKey: key, serviceLabel: services[idx].label, practitioner: member.label, ...(others.length ? { others } : {}) }
            })
            offerOthers(none)
            asked.push(...none)
            noTimeDays.push({ practitioner: member.label, dayLabel: fmtParts(`${dayIso}T12:00:00Z`, 'UTC')?.day ?? dayIso, others: withTime.map((m) => m.label) })
            continue
          }
          const found: AskedTime[] = askedTimes(visitorMessage, rawSvc, focuses[0].dayIso, now, timezone).map(({ minutes, ...a }) => {
            const withService = { ...a, serviceKey: key, serviceLabel: services[idx].label }
            if (!pooled) return withService
            if (!pooled.member) {
              // Nobody asked for: say who the appointment would go to at this time.
              const who = a.free && a.startIso ? pickPoolMember(pooled.pool.members, allRaw, a.startIso, now, timezone) : null
              return who ? { ...withService, assignee: who.label } : withService
            }
            // The practitioner asked for is not free then: the others who are, so the visitor can choose one of them.
            const others = a.free
              ? []
              : pooled.pool.members
                  .filter((m) => m.key !== pooled.member!.key)
                  .filter((m) => freeOnDay(allRaw.get(m.key) ?? [], focuses[0].dayIso, now, timezone).some((iso) => localMinutes(iso, timezone) === minutes))
                  .map((m) => ({ key: m.key, name: m.label }))
            return { ...withService, practitioner: pooled.member.label, ...(others.length ? { others } : {}) }
          })
          if (!found.length) continue
          services[idx] = { ...services[idx], slots: withAsked(services[idx].slots, found, now, timezone) }
          offerOthers(found)
          asked.push(...found)
        }
        if (asked.length || noTimeDays.length) {
          out = { ...out, services, slots: services.flatMap((sv) => sv.slots), ...(asked.length ? { asked } : {}), ...(noTimeDays.length ? { practitionerDays: noTimeDays } : {}) }
        }
      }
      return out
    } catch (err) {
      logger.warn({ err, accountId }, '[agent] focus expansion failed — base inventory holds')
      return info
    }
  }
  const hit = cache.get(accountId)
  if (hit && hit.expires > Date.now()) {
    if (hit.rawSingle) return single(hit.info, hit.rawSingle, hit.timezone, hit.singleCtx)
    return several(hit.info, hit.rawByService, hit.timezone)
  }

  let info: BookingInfo = DISABLED
  let rawByService: Map<string, string[]> | null = null
  let rawSingle: string[] | null = null
  let singleCtx: SingleCtx | null = null
  let cachedTimezone: string | null = null
  try {
    const account = await prisma.account.findUnique({
      where: { id: accountId },
      select: { agentBookingMode: true, agentBookingCalendarId: true, agentBookingConfig: true },
    })
    const mode = normalizeBookingMode(account?.agentBookingMode)
    if (mode === 'patterns') {
      // Tier 3: no slots ever — the engine speaks brand.availabilityPatterns.
      info = { mode, bookable: false, slots: [], services: null }
    } else if (mode !== 'off') {
      // Tier 1 (direct-*) and Tier 2 (advisory-gcal: READ side of the ghl
      // provider against the Google-mirroring calendar; never books).
      const provider = providerFor(isDirectMode(mode) ? mode : 'direct-ghl')
      const settings = await prisma.settings.findUnique({ where: { userId: ownerUserId }, select: { socialTimezone: true } })
      const timezone = settings?.socialTimezone ?? null
      const now = Date.now()
      const windowEnd = now + (WINDOW_DAYS + 1) * 24 * 60 * 60 * 1000
      const lastIso = lastBookableDayIso(new Date(now), timezone)
      const horizon = lastIso ? { lastDayLabel: fmtParts(`${lastIso}T12:00:00Z`, 'UTC')?.day ?? lastIso, days: WINDOW_DAYS } : undefined
      const services = isDirectMode(mode)
        ? servicesForMode(parseBookingServices(account?.agentBookingConfig), mode)
        : null
      if (services) {
        // Multi-service: one inventory per service target (GHL calendar or
        // Cliniko appointment type). A single target failing must not blank
        // the other services' times.
        cachedTimezone = timezone
        rawByService = new Map<string, string[]>()
        const fetched = await Promise.all(
          services.map(async (svc: BookingService): Promise<ServiceSlots> => {
            try {
              const target = serviceProviderTarget(mode, account?.agentBookingConfig ?? null, svc, null)
              const all = withinHorizon(
                await provider.freeSlots({ accountId, ownerUserId, config: target.config, calendarId: target.calendarId }, now, windowEnd),
                new Date(now),
                timezone,
              )
              rawByService!.set(svc.key, all)
              return { key: svc.key, label: svc.label, slots: pickSlots(all, new Date(now), timezone, SERVICE_CAPS) }
            } catch (err) {
              logger.warn({ err, accountId, service: svc.key }, '[agent] service slot fetch failed — service omitted this turn')
              return { key: svc.key, label: svc.label, slots: [] }
            }
          }),
        )
        // exclusiveWith (GHL only): subtract BOOKED events of the listed
        // services' calendars from this service's offered slots (e.g. a
        // consultation that needs the owner free while anything else runs).
        if (mode === 'direct-ghl' && services.some((s) => s.exclusiveWith?.length)) {
          await applyExclusiveWithFilter(ownerUserId, services, fetched, now, windowEnd)
        }
        const withSlots = fetched.filter((s) => s.slots.length > 0)
        info = withSlots.length
          ? { mode, bookable: true, slots: withSlots.flatMap((s) => s.slots), services: withSlots, horizon }
          : DISABLED
      } else {
        const all = withinHorizon(
          await provider.freeSlots(
            { accountId, ownerUserId, config: account?.agentBookingConfig ?? null, calendarId: account?.agentBookingCalendarId ?? null },
            now,
            windowEnd,
          ),
          new Date(now),
          timezone,
        )
        const slots = pickSlots(all, new Date(now), timezone)
        // No slots → the agent must not announce visible times at all:
        // direct degrades to the callback flow, advisory to nothing.
        info = slots.length ? { mode, bookable: isDirectMode(mode), slots, services: null, horizon } : DISABLED
        cachedTimezone = timezone
        rawSingle = all
        singleCtx = { mode, calendarId: account?.agentBookingCalendarId ?? null, config: account?.agentBookingConfig ?? null }
      }
    }
  } catch (err) {
    logger.warn({ err, accountId }, '[agent] booking slot fetch failed — callback flow holds')
    info = DISABLED
  }

  cache.set(accountId, { info, rawByService, rawSingle, singleCtx, timezone: cachedTimezone, expires: Date.now() + CACHE_MS })
  if (cache.size > 500) {
    const oldest = cache.keys().next().value
    if (oldest) cache.delete(oldest)
  }
  if (rawByService && info.services) return several(info, rawByService, cachedTimezone)
  return single(info, rawSingle, cachedTimezone, singleCtx)
}

/**
 * One team member's own free times at a practice with one CRM calendar, within the booking horizon. Kept as
 * briefly as the practice's own list. Used for a practitioner the visitor asked for.
 */
export async function memberFreeTimes(
  accountId: string,
  ownerUserId: string,
  ctx: { calendarId: string | null; config: Prisma.JsonValue | null },
  userId: string,
  timezone: string | null,
): Promise<string[]> {
  const key = `${accountId}:${userId}`
  const hit = memberCache.get(key)
  if (hit && hit.expires > Date.now()) return hit.raw
  const now = Date.now()
  const raw = withinHorizon(
    await providerFor('direct-ghl').freeSlots({ accountId, ownerUserId, config: ctx.config, calendarId: ctx.calendarId, userId }, now, now + (WINDOW_DAYS + 1) * 24 * 60 * 60 * 1000),
    new Date(now),
    timezone,
  )
  memberCache.set(key, { raw, expires: now + CACHE_MS })
  if (memberCache.size > 1000) {
    const oldest = memberCache.keys().next().value
    if (oldest) memberCache.delete(oldest)
  }
  return raw
}

/**
 * At booking time: the practitioner who gets an appointment that was booked under a pool's code (nobody asked
 * for). Read from the calendars' current free times, the same rule the assistant was told (pickPoolMember).
 * Null when nobody is free at that time any more.
 */
export async function poolMemberForBooking(accountId: string, ownerUserId: string, pool: ServicePool, slotStart: string): Promise<BookingService | null> {
  let hit = cache.get(accountId)
  if (!hit || hit.expires <= Date.now() || !hit.rawByService) {
    await bookingInfoFor(accountId, ownerUserId)
    hit = cache.get(accountId)
  }
  if (!hit?.rawByService) return null
  return pickPoolMember(pool.members, hit.rawByService, slotStart, new Date(), hit.timezone)
}

/** Test/ops hook (and post-booking bust so the taken slot vanishes immediately). */
export function clearBookingCacheFor(accountId: string): void {
  cache.delete(accountId)
  for (const key of memberCache.keys()) if (key.startsWith(`${accountId}:`)) memberCache.delete(key)
}
