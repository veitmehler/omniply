/**
 * Voice-agent direct booking (missed-call sweep Part 4a).
 *
 * Per-turn slot offering: the SERVER fetches real free slots from the
 * account's GHL booking calendar and injects them as plain facts — the model
 * never invents times, and the validator rejects any book_appointment whose
 * slotStart wasn't in the list offered that turn. Accounts without
 * agentBookingCalendarId keep the callback-only behavior unchanged.
 */
import { prisma } from '@omniply/shared'
import { logger } from '../lib/logger'
import { providerFor, isDirectMode, normalizeBookingMode, type BookingMode } from '../lib/booking'
import { parseBookingServices, servicesForMode, serviceProviderTarget, type BookingService } from '../lib/booking/services'
import { getGhlCalendarConfig, type GhlCalendarConfig } from '../lib/ghl/client'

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
}

/** A day the visitor named, and what the list of times holds for it. */
export interface NamedDay {
  /** Clinic-local calendar date, YYYY-MM-DD. */
  dayIso: string
  /** "Thursday, December 10". */
  label: string
  /** full = every free time of that day is listed; none = no free time is left on it;
   *  beyond = the day lies further ahead than the times that are fetched. */
  state: 'full' | 'none' | 'beyond'
}

const DISABLED: BookingInfo = { mode: 'off', bookable: false, slots: [], services: null }

// Short cache: a live call makes a turn every few seconds — don't hit the
// free-slots endpoint on each one, but stay fresh enough that a slot taken
// mid-call usually disappears before it's offered again. rawByService keeps
// each calendar's FULL slot list (pickSlots discards most of it) so a
// focused day can be expanded from cache with zero extra API calls.
const cache = new Map<string, { info: BookingInfo; rawByService: Map<string, string[]> | null; rawSingle: string[] | null; timezone: string | null; expires: number }>()
const CACHE_MS = 60 * 1000

/** Earliest offerable slot: not within the next 2 hours (no ambush bookings). */
const MIN_LEAD_MS = 2 * 60 * 60 * 1000
const WINDOW_DAYS = 7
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
  let offsetDays: number | null = null
  for (const w of DAY_WORDS) {
    if (!w.rx.test(message)) continue
    if (w.kind === 'today') { offsetDays = 0; break }
    if (w.kind === 'tomorrow') { offsetDays = 1; break }
    const todayShort = new Intl.DateTimeFormat('en-US', { ...(timezone ? { timeZone: timezone } : {}), weekday: 'short' }).format(now)
    const todayDow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(todayShort)
    if (todayDow < 0) break
    offsetDays = ((w.kind as number) - todayDow + 7) % 7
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
): BookingFocus[] {
  const keys: string[] = []
  for (const line of [...lines].sort((x, y) => y.at.getTime() - x.at.getTime())) {
    for (const key of servicesNamedIn(line.text, services)) if (!keys.includes(key) && keys.length < 2) keys.push(key)
    if (keys.length >= 2) break
  }
  if (!keys.length) return []
  return namedDayIsos(lines, timezone, now, keys.length > 1 ? 1 : 2).map((dayIso) => ({ serviceKeys: keys, dayIso }))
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
 * Here the days the visitor named replace their sample with the whole day. A day at or past the edge of what is
 * fetched is not shown (its list would stop in the middle of the day) and is reported as beyond. Pure.
 */
export function focusNamedDays(base: BookingInfo, raw: string[], dayIsos: string[], now: Date, timezone: string | null): BookingInfo {
  if (base.services || !dayIsos.length) return base
  const edgeIso = localDayIso(now.getTime() + WINDOW_DAYS * 24 * 60 * 60 * 1000, timezone)
  let slots = [...base.slots]
  const namedDays: NamedDay[] = []
  for (const dayIso of dayIsos) {
    const label = fmtParts(`${dayIso}T12:00:00Z`, 'UTC')?.day ?? dayIso
    if (edgeIso && dayIso >= edgeIso) {
      slots = slots.filter((sl) => localDayIso(sl.startIso, timezone) !== dayIso)
      namedDays.push({ dayIso, label, state: 'beyond' })
      continue
    }
    const full = expandDay(raw, dayIso, now, timezone)
    slots = [...slots.filter((sl) => localDayIso(sl.startIso, timezone) !== dayIso), ...full]
    namedDays.push({ dayIso, label, state: full.length ? 'full' : 'none' })
  }
  slots.sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso))
  return { ...base, slots, namedDays }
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

export async function bookingInfoFor(accountId: string, ownerUserId: string, visitorMessage?: string, earlier: VisitorLine[] = []): Promise<BookingInfo> {
  // One calendar: the days named in this conversation are shown in full (focusNamedDays).
  const single = (info: BookingInfo, raw: string[] | null, timezone: string | null): BookingInfo => {
    if (!visitorMessage || !raw || info.services || !info.slots.length) return info
    const now = new Date()
    return focusNamedDays(info, raw, namedDayIsos([{ text: visitorMessage, at: now }, ...earlier], timezone, now), now, timezone)
  }
  // Several services: the service and the day this conversation is about, in full (conversationFocus).
  const several = async (info: BookingInfo, rawByService: Map<string, string[]> | null, timezone: string | null): Promise<BookingInfo> => {
    if (!visitorMessage || !rawByService || !info.services) return info
    try {
      const account = await prisma.account.findUnique({ where: { id: accountId }, select: { agentBookingMode: true, agentBookingConfig: true } })
      const servicesCfg = servicesForMode(parseBookingServices(account?.agentBookingConfig), normalizeBookingMode(account?.agentBookingMode)) ?? []
      const now = new Date()
      let out = info
      for (const focus of conversationFocus([{ text: visitorMessage, at: now }, ...earlier], servicesCfg, timezone, now)) {
        out = await applyFocus(out, rawByService, focus, ownerUserId, timezone, servicesCfg)
      }
      return out
    } catch (err) {
      logger.warn({ err, accountId }, '[agent] focus expansion failed — base inventory holds')
      return info
    }
  }
  const hit = cache.get(accountId)
  if (hit && hit.expires > Date.now()) {
    if (hit.rawSingle) return single(hit.info, hit.rawSingle, hit.timezone)
    return several(hit.info, hit.rawByService, hit.timezone)
  }

  let info: BookingInfo = DISABLED
  let rawByService: Map<string, string[]> | null = null
  let rawSingle: string[] | null = null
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
      const windowEnd = now + WINDOW_DAYS * 24 * 60 * 60 * 1000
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
              const all = await provider.freeSlots(
                { accountId, ownerUserId, config: target.config, calendarId: target.calendarId },
                now,
                windowEnd,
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
          ? { mode, bookable: true, slots: withSlots.flatMap((s) => s.slots), services: withSlots }
          : DISABLED
      } else {
        const all = await provider.freeSlots(
          { accountId, ownerUserId, config: account?.agentBookingConfig ?? null, calendarId: account?.agentBookingCalendarId ?? null },
          now,
          windowEnd,
        )
        const slots = pickSlots(all, new Date(now), timezone)
        // No slots → the agent must not announce visible times at all:
        // direct degrades to the callback flow, advisory to nothing.
        info = slots.length ? { mode, bookable: isDirectMode(mode), slots, services: null } : DISABLED
        cachedTimezone = timezone
        rawSingle = all
      }
    }
  } catch (err) {
    logger.warn({ err, accountId }, '[agent] booking slot fetch failed — callback flow holds')
    info = DISABLED
  }

  cache.set(accountId, { info, rawByService, rawSingle, timezone: cachedTimezone, expires: Date.now() + CACHE_MS })
  if (cache.size > 500) {
    const oldest = cache.keys().next().value
    if (oldest) cache.delete(oldest)
  }
  if (rawByService && info.services) return several(info, rawByService, cachedTimezone)
  return single(info, rawSingle, cachedTimezone)
}

/** Test/ops hook (and post-booking bust so the taken slot vanishes immediately). */
export function clearBookingCacheFor(accountId: string): void {
  cache.delete(accountId)
}
