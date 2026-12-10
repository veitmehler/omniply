/**
 * A booking never renames a contact the practice already has (plan muse-connector, Decision 8).
 *
 * The CRM keys a contact by phone. Three test bookings through Meta Muse with one phone number and three names
 * became ONE contact, renamed with each booking ("Michael Smith" turned into "Daniel Weber", 2026-11-06). A
 * typed phone number is no proof of who is typing, so a booking under a number that is on file under another
 * name stops and asks: is this the same person, is there another number for this patient, or should the team
 * call back. Only "the same person" books, and then on the record as it is: the name on file stays.
 *
 * Who the number belongs to is NEVER said: an agent or a visitor who types a stranger's number must not learn a
 * name from us.
 */

const norm = (s: string): string[] =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\b(?:dr|mr|mrs|ms|miss|sr|sra|srta|jr|ii|iii)\b\.?/g, ' ')
    .replace(/[^a-z ]+/g, ' ')
    .split(' ')
    .filter((w) => w.length > 1)

/**
 * Whether two names can be the same person as written. The same when one is contained in the other ("Jane" and
 * "Jane Doe", "Jane A. Doe" and "Jane Doe") or when the first and the last name agree. A different first name or
 * a different last name is another name: that is the case to ask about (a married name, a nickname, a relative
 * on the same phone). An empty name on either side decides nothing.
 */
export function sameNameAsWritten(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = norm(a ?? '')
  const y = norm(b ?? '')
  if (!x.length || !y.length) return true
  const [small, large] = x.length <= y.length ? [x, y] : [y, x]
  if (small.every((w) => large.includes(w))) return true
  return x[0] === y[0] && x[x.length - 1] === y[y.length - 1]
}

export interface OnFile {
  contactId: string
  name: string | null
  email: string | null
}

/** Is the booking's name another name than the one the phone is on file under? An email that matches settles it. */
export function isAnotherName(onFile: OnFile | null, name: string, email: string | null | undefined): boolean {
  if (!onFile) return false
  if (email && onFile.email && email.trim().toLowerCase() === onFile.email.trim().toLowerCase()) return false
  return !sameNameAsWritten(onFile.name, name)
}

/** Thrown by the booking step when the phone is on file under another name and nobody confirmed it is them. */
export class PhoneOnFileUnderAnotherName extends Error {
  constructor() {
    super('The phone number is on file at this practice under another name')
    this.name = 'PhoneOnFileUnderAnotherName'
  }
}
