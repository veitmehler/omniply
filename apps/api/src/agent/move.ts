/**
 * Moving a booking the assistant made in this same conversation (Veit, 2026-12-09).
 *
 * In the edge-case suite a visitor who had just been booked for 9:00 AM asked "can you move it to 11:00 AM the
 * same day?". One run in four booked 11:00 as well and said the appointment was moved, so the visitor held two
 * appointments; two more runs offered to move it, which would have ended the same way. The assistant had no way
 * to move anything: a booking was all it could attach.
 *
 * Rulings: the assistant moves only a booking of this conversation (any older one stays with the front desk);
 * the new time is booked first, as a new appointment, so the practice's confirmation text and email go out for
 * it; then the old appointment is removed from the calendar and a note on the contact records the move;
 * website chat and phone; a cancellation stays with the front desk.
 *
 * A move is a booking that says which booking it replaces: book_appointment with "replaces" set to the start of
 * the old one. This file decides, for a booking the validator has passed, whether it replaces one. Pure.
 */
import type { AgentAction } from './tools'
import { resolveMember, type PractitionerChoice } from './practitioner-choice'

type BookAction = Extract<AgentAction, { type: 'book_appointment' }>

// What a visitor writes to have a booking moved.
const ASKS_TO_MOVE_RE =
  /\b(?:move|moving|reschedul\w*|re-schedul\w*|switch (?:it|that|my|the)|change (?:it|that|my (?:appointment|booking|visit|time|slot)|the (?:appointment|booking|visit|time|slot))|push (?:it|that|my|the)|bring (?:it|that) forward|make (?:it|that) \d|cambiar\w*|mover\w*|reprogramar\w*|reagendar\w*)\b/i
// What a reply says when it presents a booking as a move.
const SAYS_MOVED_RE =
  /\b(?:moved|rescheduled|(?:I(?:'ve| have|'ll| will| am|'m))\s+(?:now\s+)?(?:mov\w+|reschedul\w+|chang\w+|switch\w+)|(?:appointment|booking|visit)\s+(?:is|has been)\s+(?:now\s+)?(?:moved|changed|rescheduled|switched)|instead of (?:your |the )?(?:\d|earlier|original|previous)|he (?:movido|cambiado|reprogramado)|queda (?:movida|cambiada|reprogramada))\b/i
// A second appointment beside the first is not a move.
const ASKS_FOR_ANOTHER_RE = /\b(?:also|another|a second|second (?:visit|appointment|booking)|additional|as well|in addition|follow[- ]up|otra cita|tambi[eé]n|adem[aá]s)\b/i

export type MoveOutcome =
  /** The booking as it is to be made; `replaces` is the start (ISO, UTC) of the booking it moves, when it moves one. */
  | { action: BookAction }
  /** The booking must not be made: it is meant as a move, and which booking it moves cannot be told. */
  | { action: null; reason: string; repeat?: undefined }
  /** The booking must not be made: the visitor asked for nothing new since the booking this conversation has. */
  | { action: null; reason: string; repeat: true }

export interface MoveContext {
  /** The reply that goes out with the booking. */
  reply: string
  /** What the visitor wrote since the last booking of this conversation, this turn's message included. */
  visitorSince: string[]
  /** The bookings of this conversation that still lie ahead. */
  movable: Date[]
  /** The visitor has named a time or a day since the last booking of this conversation. */
  namesTimeOrDay?: boolean
}

export function resolveMove(action: BookAction, ctx: MoveContext): MoveOutcome {
  const { replaces: _stated, ...rest } = action
  const plain: BookAction = rest
  const stated = (action.replaces ?? '').trim()
  const newAt = Date.parse(action.slotStart)
  const movable = ctx.movable.filter((d) => d.getTime() !== newAt)
  const pin = (d: Date): MoveOutcome => ({ action: { ...plain, replaces: d.toISOString() } })

  if (stated) {
    const at = Date.parse(stated)
    const hit = Number.isNaN(at) ? null : movable.find((d) => d.getTime() === at)
    if (hit) return pin(hit)
    // The assistant says this replaces a booking and wrote its start in another form: with one booking there is no doubt.
    if (movable.length === 1) return pin(movable[0])
    return { action: null, reason: movable.length ? 'the booking to move could not be told apart' : 'there is no booking of this conversation to move' }
  }
  if (!movable.length) return { action: plain }
  const another = ctx.visitorSince.some((t) => ASKS_FOR_ANOTHER_RE.test(t))
  const meantAsMove = SAYS_MOVED_RE.test(ctx.reply) || (!another && ctx.visitorSince.some((t) => ASKS_TO_MOVE_RE.test(t)))
  // A second booking nobody asked for (Veit, 2026-12-10). On a phone call the caller confirmed the number after
  // the booking was made ("Yes, that is right"), and the assistant attached a booking again: the booked time was
  // gone from the list, so it took the next one, and the caller held two appointments (1 run in 16). A further
  // booking is made only when the visitor has, since the last one, named a time or a day or asked for another.
  if (!meantAsMove) return another || ctx.namesTimeOrDay !== false ? { action: plain } : { action: null, repeat: true, reason: 'the visitor asked for no further booking since the one this conversation has' }
  if (movable.length === 1) return pin(movable[0])
  return { action: null, reason: 'the visitor asked to move a booking and it is not said which one' }
}

/**
 * A moved booking stays with the same practitioner when they are free at the new time (Veit, 2026-12-10).
 *
 * In the real test on the demo calendars a booking made without a preference went to Dr. Simon; moved to 11:00,
 * the rule for a booking without a preference ran again and gave it to Dr. Ruiz. A patient who moves an
 * appointment expects to see the same person.
 *
 * For practitioners with a calendar each: a move that is still under the combined list's code (nobody chosen for
 * the new time) goes to the calendar of the practitioner the old booking was with, when that practitioner is
 * free then. Otherwise the booking is left as it is and the practice's rule decides. Pure.
 */
export function keepPractitioner(action: BookAction, oldWith: string | null, who: PractitionerChoice | undefined): BookAction {
  if (!action.replaces || !action.service || !oldWith || !who) return action
  const member = resolveMember(oldWith, who.members)
  if (!member || member.pool !== action.service) return action
  if (!(who.free[member.key] ?? []).includes(Date.parse(action.slotStart))) return action
  return { ...action, service: member.key, practitioner: member.name, keptPractitioner: true }
}
