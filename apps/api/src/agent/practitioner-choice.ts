/**
 * The practitioner a booking is with, as the ASSISTANT understood the visitor (2026-12-09).
 *
 * The code recognizes a practitioner by name matching (agent/practitioners.ts): "Dr. Ruiz", "with Ruiz". The
 * assistant understands far more: "with Elena", the misspelling "Dr. Ruis", "a female practitioner … with her",
 * "anyone but Dr. Simon". In the edge-case suite on the demo clinic (two practitioners with a calendar each) the
 * assistant told the visitor "you're booked with Dr. Elena Ruiz" in all four of those forms, 4 of 4 runs each,
 * while the code, which had recognized nobody, gave the appointment to Dr. Simon. What the visitor was told and
 * what was booked came from two different readings of the same sentence.
 *
 * So the two are tied together (the first attempt, the names of who is free after every time of the list, made
 * the assistant read the names out and ask visitors for a preference, and was dropped the same day):
 *   - the assistant says who the visitor wants: a top-level "wants" beside its reply (wantedFrom). The list of
 *     times is then built again for that practitioner, their own free times, and the assistant answers a second
 *     time from it (agent/engine.ts). That list and its rules are the ones a name the code recognizes gets, so
 *     "is she free then", the nearest times and a day off are answered by code, not read off a list;
 *   - what it understood is remembered for the conversation, so later turns start from that list;
 *   - the booking itself can say who it is with ("practitioner" on book_appointment), and a reply that says
 *     "with Dr. X" is taken at its word;
 *   - the code checks the choice against that practitioner's own free times. A booking that cannot be made true
 *     (an unknown name, or a practitioner who is not free then) is not made.
 * A booking without a preference is untouched: the practice's own rule decides who gets it.
 */
import type { AgentAction } from './tools'
import { nameParts } from './practitioners'
import { pickPoolMember } from './booking'
import type { BookingService } from '../lib/booking/services'

type BookAction = Extract<AgentAction, { type: 'book_appointment' }>

export interface ChoiceMember {
  /** Practitioners with a calendar each: the code of their own calendar. One shared calendar: their CRM user id. */
  key: string
  name: string
  aliases: string[]
  /** The code of the combined list they belong to, or null at a practice with one shared calendar. */
  pool: string | null
}

/** Who can be chosen at this practice, and when each of them is free (within the booking horizon). */
export interface PractitionerChoice {
  members: ChoiceMember[]
  /** Start times (epoch ms) per member key. */
  free: Record<string, number[]>
  timezone: string | null
}

const TITLE_RE = /\b(?:dr|doctor|doc|dra|doctora)\b\.?/gi
const norm = (s: string) => s.toLowerCase().replace(TITLE_RE, ' ').replace(/[^a-z0-9áéíóúñü ]+/gi, ' ').replace(/\s+/g, ' ').trim()
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// What the assistant may write when the visitor has no preference.
const NO_PREFERENCE_RE = /^(?:any(?:one|body)?(?: is fine)?|any practitioner|either|no preference|none|nobody|whoever|n\/?a|null|the team|first available|unspecified)?$/i

function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  return d[a.length][b.length]
}
/** The same word, allowing for a slip of the keyboard or of the ear ("Ruis" for "Ruiz"). */
const near = (x: string, y: string) => x === y || (Math.min(x.length, y.length) >= 4 && editDistance(x, y) <= (Math.min(x.length, y.length) >= 7 ? 2 : 1))

/**
 * The member a name stands for. The whole name, the code or an alias match first; then the last name, then the
 * first name, each also when slightly misspelled. Null when nobody matches or when several do.
 */
export function resolveMember(name: string, members: ChoiceMember[]): ChoiceMember | null {
  const want = norm(name)
  if (!want) return null
  const exact = members.filter((m) => m.key.toLowerCase() === name.trim().toLowerCase() || norm(m.name) === want || m.aliases.some((x) => norm(x) === want))
  if (exact.length === 1) return exact[0]
  const words = want.split(' ')
  for (const part of ['last', 'first'] as const) {
    const hits = members.filter((m) => {
      const n = nameParts({ name: m.name, firstName: '', lastName: '' })[part]
      return Boolean(n) && words.some((w) => near(w, n!.toLowerCase()))
    })
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) return null
  }
  return null
}

/**
 * The practitioner a reply says the appointment is with: "with Dr. Elena Ruiz", "con la Dra. Ruiz". Only when the
 * reply names exactly one practitioner of the practice; a reply that names two ("Dr. Simon or Dr. Ruiz") says
 * nothing about who it is. The name needs a title or both names: "booked with Simon Chiropractic Center" names
 * the practice, not Dr. Simon (seen in the suite, 2026-12-09).
 */
export function memberNamedIn(reply: string, members: ChoiceMember[]): ChoiceMember | null {
  const namesOf = (m: ChoiceMember) => {
    const { first, last } = nameParts({ name: m.name, firstName: '', lastName: '' })
    return { first, last, any: [last, first].filter((n): n is string => Boolean(n)).map(esc).join('|') }
  }
  const title = String.raw`(?:(?:dr|dra|doctor|doctora|doc)\b\.?\s+)`
  // A practitioner who is only ruled out ("someone other than Dr. Simon", "instead of Dr. Simon") is not who the
  // appointment is with: the reply "I'll request Dr. Elena Ruiz for you since you asked for someone other than
  // Dr. Simon" names one practitioner for the booking (suite of 2026-12-11: it was booked with Dr. Simon).
  let text = reply
  for (const m of members) {
    const n = namesOf(m)
    if (!n.any) continue
    text = text.replace(new RegExp(`\\b(?:other than|instead of|rather than|anyone but|not|except|but not)\\s+(?:with\\s+)?${title}?(?:${n.any})(?:\\s+(?:${n.any}))?\\b`, 'gi'), ' ')
  }
  const named = members.filter((m) => {
    const n = namesOf(m)
    return [n.last, n.first].some((x) => Boolean(x) && new RegExp(`\\b${esc(x!)}\\b`, 'i').test(text))
  })
  if (named.length !== 1) return null
  const n = namesOf(named[0])
  const start = String.raw`\b(?:with|con|request(?:ed|ing)?|see(?:ing)?)\s+(?:(?:the|la|el)\s+)?`
  const titled = new RegExp(`${start}${title}(?:${n.any})\\b`, 'i')
  const bothNames = n.first && n.last ? new RegExp(`${start}${esc(n.first)}\\s+${esc(n.last)}\\b`, 'i') : null
  return titled.test(text) || bothNames?.test(text) ? named[0] : null
}

export type ChoiceOutcome =
  /** The booking as it is to be made (unchanged, or pinned to the practitioner chosen). */
  | { action: BookAction; chosen: ChoiceMember | null; source: 'stated' | 'reply' | null }
  /** The booking must not be made: it could not be with the practitioner the visitor was told. */
  | { action: null; reason: string }

/**
 * Pin a validated booking to the practitioner it is meant to be with. Pure.
 *
 * Practitioners with a calendar each: the booking moves from the combined list's code to the practitioner's own
 * calendar. One shared calendar: the booking carries the team member it is assigned to.
 */
export function applyPractitionerChoice(action: BookAction, reply: string, who: PractitionerChoice | undefined, now: Date = new Date()): ChoiceOutcome {
  const plain: BookAction = { ...action, practitioner: null }
  if (!who || who.members.length < 2) return { action: plain, chosen: null, source: null }
  const stated = (action.practitioner ?? '').trim()
  let member: ChoiceMember | null = null
  let source: 'stated' | 'reply' | null = null
  if (stated && !NO_PREFERENCE_RE.test(stated)) {
    member = resolveMember(stated, who.members)
    if (!member) return { action: null, reason: `the booking names a practitioner the practice does not have ("${stated.slice(0, 40)}")` }
    source = 'stated'
  } else {
    member = memberNamedIn(reply, who.members)
    if (member) source = 'reply'
  }
  if (!member) return { action: plain, chosen: null, source: null }

  const at = Date.parse(action.slotStart)
  const isFree = (who.free[member.key] ?? []).includes(at)
  if (member.pool) {
    const group = who.members.filter((m) => m.pool === member!.pool)
    const inGroup = action.service === member.pool || group.some((m) => m.key === action.service)
    // A booking for a different service that merely mentions a practitioner is left alone.
    if (!inGroup) return source === 'stated' ? { action: null, reason: `the booking names ${member.name} for a service they do not offer` } : { action: plain, chosen: null, source: null }
    if (action.service === member.key) return { action: { ...action, practitioner: member.name }, chosen: member, source }
    if (source === 'reply' && action.service === member.pool) {
      // Nobody was asked for and the reply names the practitioner the system gives this time to anyway.
      const members = group.map((m): BookingService => ({ key: m.key, label: m.name, calendarId: '', synonyms: [] }))
      const raw = new Map(group.map((m) => [m.key, (who.free[m.key] ?? []).map((ms) => new Date(ms).toISOString())]))
      if (pickPoolMember(members, raw, action.slotStart, now, who.timezone)?.key === member.key) return { action: plain, chosen: null, source: null }
    }
    if (!isFree) return { action: null, reason: `${member.name} is not free at ${action.slotStart}` }
    return { action: { ...action, service: member.key, practitioner: member.name }, chosen: member, source }
  }
  if (action.service) return { action: plain, chosen: null, source: null }
  if (!isFree) return { action: null, reason: `${member.name} is not free at ${action.slotStart}` }
  return { action: { ...action, practitioner: member.name, assignee: { userId: member.key, name: member.name } }, chosen: member, source }
}

/**
 * What the assistant's "wants" asks the system to show: a member's key, 'anyone', or undefined for no change.
 * `current`: the key of the practitioner whose own times the assistant was shown (null: the practice's list).
 */
export function wantedFrom(wants: unknown, who: PractitionerChoice | undefined, current: string | null): string | undefined {
  if (typeof wants !== 'string' || !wants.trim() || !who || who.members.length < 2) return undefined
  const text = wants.trim().slice(0, 60)
  if (NO_PREFERENCE_RE.test(text)) return current ? 'anyone' : undefined
  const member = resolveMember(text, who.members)
  return member && member.key !== current ? member.key : undefined
}

/** The practitioner whose own times a list of times shows, by key; null when it is the practice's list. */
export function practitionerInForce(booking: { practitioner?: { userId: string; hasTimes: boolean }; pools?: Array<{ asked?: { key: string } }> }): string | null {
  return booking.practitioner?.userId ?? booking.pools?.find((p) => p.asked)?.asked?.key ?? null
}

// What the assistant understood in an earlier turn of a conversation, so that the next turn starts with that
// practitioner's list and needs no second pass. Held in memory for an hour; when it is gone the next turn finds
// it again with a second pass.
const remembered = new Map<string, { key: string; expires: number }>()
const REMEMBER_MS = 60 * 60 * 1000
export function rememberedPractitioner(conversationId: string): string | null {
  const hit = remembered.get(conversationId)
  if (!hit) return null
  if (hit.expires <= Date.now()) {
    remembered.delete(conversationId)
    return null
  }
  return hit.key
}
export function rememberPractitioner(conversationId: string, key: string | null): void {
  if (!key) {
    remembered.delete(conversationId)
    return
  }
  remembered.set(conversationId, { key, expires: Date.now() + REMEMBER_MS })
  if (remembered.size > 5000) {
    const oldest = remembered.keys().next().value
    if (oldest) remembered.delete(oldest)
  }
}
