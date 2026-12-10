/**
 * The time a booking is made for is the time the visitor was told (2026-12-10).
 *
 * In the suite the assistant once wrote "booking your visit for tomorrow, Friday, December 11 at 4:00 PM" and
 * attached the raw value of 2:00 PM, a listed time, so the check on offered times passed and 2:00 PM was booked.
 * One run in twelve; the visitor would have come two hours late.
 *
 * The reply is what the visitor reads, so it is taken at its word, as it is for the practitioner
 * (agent/practitioner-choice.ts): when the reply names times and the booked one is not among them, the booking is
 * made for the time the reply names, if exactly one such time of the same day is on offer. When none or several
 * are, the booking is not made: it could not be what the visitor was told. Only the sentences that speak of the
 * booking count ("we close at 6:00 PM" names no booking time), and a reply that names no time is left alone. Pure.
 */
import type { AgentAction } from './tools'
import { localDayIso, timesInMessage } from './booking'

type BookAction = Extract<AgentAction, { type: 'book_appointment' }>

// The end of a sentence: not the full stop of "Dr." or of "a.m.".
const SENTENCE_END_RE = /(?<!\b(?:Dr|Dra|Mr|Mrs|Ms|St|[ap]\.m|[AP]\.M)\.)(?<=[.!?])\s+(?=[A-ZÁÉÍÓÚÑ¡¿])/
const ABOUT_THE_BOOKING_RE = /\b(?:book\w*|reserv\w*|appointment|visit|moved?|moving|reschedul\w*|switch\w*|chang\w+|confirm\w*|see you|cita|agend\w*|cambi\w+|movid\w+)\b/i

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

/** The times of day (minutes after midnight) that the sentences of a reply about the booking name. */
export function timesSaidAboutBooking(reply: string): number[] {
  // On the phone a time is written the way it is spoken: "ten A M".
  const spoken = reply.replace(/\b([AaPp])\.?\s+([Mm])\b\.?/g, '$1$2')
  return spoken
    .split(SENTENCE_END_RE)
    .filter((sentence) => ABOUT_THE_BOOKING_RE.test(sentence))
    .flatMap((sentence) => timesInMessage(sentence, 12))
    .flatMap((t) => t.readings)
}

/** Minutes after midnight of an instant, on the practice's clock. */
export function minutesOfDay(iso: string, timezone: string | null): number | null {
  return localMinutes(iso, timezone)
}

export type SaidTimeOutcome =
  | { action: BookAction; corrected: boolean }
  /** The reply names a time that cannot be booked in place of the one attached. */
  | { action: null; reason: string }

/**
 * `offered`: the raw start values the booking may be made for (the list of its service, or of the practice).
 */
export function bookedTimeAsSaid(action: BookAction, reply: string, offered: string[], timezone: string | null): SaidTimeOutcome {
  const booked = localMinutes(action.slotStart, timezone)
  const day = localDayIso(action.slotStart, timezone)
  if (booked === null || !day) return { action, corrected: false }
  const said = timesSaidAboutBooking(reply)
  if (!said.length || said.includes(booked)) return { action, corrected: false }
  const candidates = offered.filter((iso) => iso !== action.slotStart && localDayIso(iso, timezone) === day && said.includes(localMinutes(iso, timezone) ?? -1))
  if (candidates.length === 1) return { action: { ...action, slotStart: candidates[0] }, corrected: true }
  return { action: null, reason: `the reply names a time other than the one attached (${action.slotStart}), and ${candidates.length ? 'several such times are' : 'no such time is'} on offer that day` }
}
