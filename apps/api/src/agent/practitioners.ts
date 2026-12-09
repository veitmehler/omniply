/**
 * A practitioner the visitor asks for by name (Veit, 2026-12-08).
 *
 * Meta Muse asked the demo clinic for "Dr. Andrew Simon, not Dr. Ruiz". The assistant could not tell which
 * practitioner a time belonged to and offered a callback, while the practice's own FAQ said a practitioner can be
 * requested when booking.
 *
 * A practice with one shared calendar can have several team members on it. The CRM answers "free times of this
 * member" and takes the member with a booking (tested on the demo calendar, 2026-12-08). So:
 *   - the practitioners are the calendar's team members, under the names their CRM users carry (Veit's ruling:
 *     no list of our own; a practice names its CRM users the way patients know them);
 *   - the assistant acts on a practitioner only when the visitor names one (ruling: it does not ask);
 *   - then the list of times is that practitioner's own, and the booking is assigned to them;
 *   - when the practitioner is not free at the asked time, their nearest times are offered and the assistant
 *     may mention that somebody else is free then (ruling).
 * One calendar, website chat and phone. Practices with several services and the agent link are not covered yet.
 */
import { logger } from '../lib/logger'
import type { GhlCalendarMember } from '../lib/ghl/client'

/** A practitioner a visitor can ask for. `aliases`: other names they go by (a calendar's "also matches" words). */
export type Practitioner = GhlCalendarMember & { aliases?: string[] }

const TITLE = String.raw`(?:dr\.?|doctor|doc|dra\.?|doctora)`
// Letters after a name that are not part of it ("Andrew Simon DC").
const CREDENTIALS_RE = /\b(dc|md|do|pt|dpt|lac|l\.ac|rmt|lmt|phd|np|pa|rn|dds|dmd|msc|bsc|cscs)\b\.?/gi
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The words of a practitioner's name a visitor may use: first name, last name, without title and credentials. */
export function nameParts(p: Pick<Practitioner, 'name' | 'firstName' | 'lastName'>): { first: string | null; last: string | null } {
  const clean = (v: string) => v.replace(new RegExp(`^\\s*${TITLE}\\s+`, 'i'), '').replace(CREDENTIALS_RE, '').replace(/[,]/g, ' ').replace(/\s+/g, ' ').trim()
  const words = clean(p.name).split(' ').filter(Boolean)
  const last = clean(p.lastName || '').split(' ').filter(Boolean).pop() ?? (words.length > 1 ? words[words.length - 1] : null)
  const first = clean(p.firstName || '').split(' ').filter(Boolean)[0] ?? words[0] ?? null
  return { first: first && first.length >= 3 ? first : null, last: last && last.length >= 3 ? last : null }
}

// "any practitioner is fine", "no preference", "either one", "the other doctor", "someone else".
const ANYONE_RE =
  /\b(?:any|either|whichever|whoever)\s+(?:practitioner|doctor|chiropractor|provider|therapist|one|of them|is (?:fine|ok|okay))\b|\bno preference\b|\b(?:doesn['’]?t|does not) matter (?:who|which)\b|\b(?:the other|another)\s+(?:one|doctor|practitioner|chiropractor|provider)\b|\bsomeone else\b|\bcualquiera\b|\bme da igual\b/i

function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  return d[a.length][b.length]
}

const TITLED_WORD_RE = new RegExp(`\\b${TITLE}\\s+([\\p{L}'’-]{4,})(?:\\s+([\\p{L}'’-]{4,}))?`, 'giu')
/**
 * A name after a title that is one letter off: "Dr. Ruis" for Dr. Ruiz, typed in a hurry or heard wrongly on the
 * phone. Only after a title, only names of four letters or more, and only one letter apart, so that another
 * doctor the visitor mentions ("Dr. Cruz referred me") is not taken for one of the practice's.
 */
function titledNearly(message: string, names: Array<string | null>): boolean {
  const known = names.filter((n): n is string => Boolean(n) && n!.length >= 4).map((n) => n.toLowerCase())
  if (!known.length) return false
  for (const m of message.matchAll(TITLED_WORD_RE)) {
    // A practitioner the visitor rules out ("not Dr. Ruis") is not asked for.
    if (/\b(?:not|no|except|other than|anyone but|instead of|rather than)\s+(?:with\s+)?$/i.test(message.slice(0, m.index))) continue
    for (const word of [m[1], m[2]].filter(Boolean).map((w) => w.toLowerCase())) {
      if (known.some((n) => n !== word && editDistance(word, n) === 1)) return true
    }
  }
  return false
}

/**
 * What one message says about a practitioner: one is asked for, or the visitor says anyone will do, or neither.
 *
 * A bare name is not enough: "My name is John Simon" must not restrict a visitor to Dr. Simon's times. The name
 * has to follow a title ("Dr. Simon", "Doctor Andrew") or a word of asking ("with Simon", "I prefer Ruiz"). A
 * practitioner the visitor rules out ("not Dr. Ruiz") is not asked for. Two practitioners named side by side
 * ("Dr. Simon or Dr. Ruiz") means either will do.
 */
export function practitionerIn(message: string, team: Practitioner[]): { named: Practitioner | null; anyone: boolean } {
  const wanted: Practitioner[] = []
  for (const p of team) {
    const { first, last } = nameParts(p)
    // Other names count under the same rule: after a title or a word of asking, never as a bare word.
    const aliases = (p.aliases ?? [])
      .map((x) => x.replace(new RegExp(`^\\s*${TITLE}\\s+`, 'i'), '').replace(CREDENTIALS_RE, '').replace(/\s+/g, ' ').trim())
      .filter((x) => x.length >= 3)
      .map((x) => esc(x).replace(/ /g, '\\s+'))
    const names = [...new Set([...[last, first].filter((n): n is string => Boolean(n)).map(esc), ...aliases])]
    if (!names.length) continue
    const who = `(?:${names.join('|')})(?:\\s+(?:${names.join('|')}))?`
    const titled = new RegExp(`\\b${TITLE}\\s+${who}\\b`, 'i')
    const askable = [...new Set([...(last ? [esc(last)] : []), ...aliases])]
    const asked = askable.length
      ? new RegExp(`\\b(?:with|see|seeing|prefer|want|wants|request|requesting|ask(?:ing)? for|by|con)\\s+(?:(?:the|a|an|el|la)\\s+)?(?:${TITLE}\\s+)?(?:${first ? esc(first) + '\\s+' : ''})?(?:${askable.join('|')})\\b`, 'i')
      : null
    const ruledOut = new RegExp(`\\b(?:not|no|except|other than|anyone but|instead of|rather than)\\s+(?:with\\s+)?(?:${TITLE}\\s+)?${who}\\b`, 'i')
    if (ruledOut.test(message)) continue
    if (titled.test(message) || (asked && asked.test(message)) || titledNearly(message, [last, first])) wanted.push(p)
  }
  if (wanted.length === 1) return { named: wanted[0], anyone: false }
  if (wanted.length > 1) return { named: null, anyone: true }
  return { named: null, anyone: ANYONE_RE.test(message) }
}

/** The practitioner a conversation is about: the visitor's latest word on it counts. Null when anyone will do. */
export function conversationPractitioner(lines: Array<{ text: string; at: Date }>, team: Practitioner[]): Practitioner | null {
  if (team.length < 2) return null
  for (const line of [...lines].sort((x, y) => y.at.getTime() - x.at.getTime())) {
    const r = practitionerIn(line.text, team)
    if (r.named) return r.named
    if (r.anyone) return null
  }
  return null
}

const teamCache = new Map<string, { team: Practitioner[]; expires: number }>()
const TEAM_MS = 10 * 60 * 1000

/**
 * The practitioners who can be asked for at a practice with one shared CRM calendar: its team members, when
 * there are at least two. Read from the CRM, kept for ten minutes. Empty on any failure: the assistant then
 * behaves as it did before.
 */
export async function practitionersFor(accountId: string, ownerUserId: string, calendarId: string | null): Promise<Practitioner[]> {
  if (!calendarId) return []
  const hit = teamCache.get(accountId)
  if (hit && hit.expires > Date.now()) return hit.team
  let team: Practitioner[] = []
  try {
    const { getGhlCredentials } = await import('../lib/ghl/settings')
    const { getGhlCalendarTeam } = await import('../lib/ghl/client')
    const creds = await getGhlCredentials(ownerUserId)
    if (creds) team = (await getGhlCalendarTeam(creds.apiKey, creds.locationId, calendarId)).filter((p) => nameParts(p).last || nameParts(p).first)
    if (team.length < 2) team = []
  } catch (err) {
    logger.warn({ err, accountId }, '[agent] practitioners could not be read; no practitioner can be asked for')
  }
  teamCache.set(accountId, { team, expires: Date.now() + TEAM_MS })
  if (teamCache.size > 500) {
    const oldest = teamCache.keys().next().value
    if (oldest) teamCache.delete(oldest)
  }
  return team
}

/** Test and ops hook. */
export function clearPractitionerCacheFor(accountId: string): void {
  teamCache.delete(accountId)
}
