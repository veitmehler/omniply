/**
 * Client AI connector: the notes from Omniply that come with every article and newsletter an assistant reads
 * (Veit, 2026-12-28).
 *
 * A client's assistant reviews our content with its own standards. In the first real test it found true faults,
 * but it also guessed the country, could not know what we had already checked, and wanted to "fix" things that are
 * written that way on purpose. These notes give it the facts and nothing else: they are not a muzzle. What must
 * hold is enforced by the server, not asked for here.
 *
 * Everything said here must be something we can stand behind from the data we hold:
 *  - We hold no confirmed figures about a practice (years, number of clients), so they are named as unverified.
 *  - We do not record which story went into which article, so the note on stories stays general.
 *  - Where a check left no record on a piece, the note says so instead of implying it ran.
 *
 * WORDING: approved by Veit 2026-12-28 (article notes, standing rules, newsletter notes). Added the same day on his
 * word after the first review of current output raised two false alarms: the send time, and the outside sites.
 * Also 2026-12-28, his wording: sites may promote their own products on the pages the teasers link to ("we already
 * pre-screen pages, but some promotions will always happen, so we have to lax the rules"). Never names the CRM vendor. American English.
 */
import { brandSettingsForUser } from '@omniply/shared'
import { spellingFor } from '../newsletter/letter-inputs'
import { stillOpen, type PieceCheck } from '../newsletter/piece-check'

const longDate = (d: Date): string => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }).format(d)

/** The practice in one line, from what the account holds. Pure. */
export function practiceLine(brand: { industry?: string | null; specialization?: string | null; primarySpecialization?: string | null; addressCountryName?: string | null; organizationCountryCode?: string | null } | null): string | null {
  if (!brand) return null
  const kind = brand.industry?.trim()
  const focus = (brand.specialization?.trim() || brand.primarySpecialization?.trim() || '').replace(/_/g, ' ')
  const country = brand.addressCountryName?.trim()
  const what = [kind ? `${kind}${focus ? ` (${focus})` : ''}` : null, country].filter(Boolean).join(', ')
  if (!what) return null
  return `Practice: ${what}. Its content is written in ${spellingFor(brand.organizationCountryCode)} spelling.`
}

/** The practice line for the account of this seat. Null where it cannot be read: the notes then say nothing about it. */
export async function practiceLineFor(userId: string): Promise<string | null> {
  try {
    return practiceLine(await brandSettingsForUser(userId))
  } catch {
    return null
  }
}

/** What our own checks left on record for an article. Pure. */
export function articleChecked(input: { writtenOn: Date; qualityVerdict: string | null; audit: { auditedAt?: string; applied?: unknown[] } | null }): string {
  const parts: string[] = []
  if (input.qualityVerdict) parts.push(`Quality review: ${input.qualityVerdict === 'pass' ? 'passed' : 'did not pass on its last run'}.`)
  if (input.audit) {
    const n = Array.isArray(input.audit.applied) ? input.audit.applied.length : 0
    const on = input.audit.auditedAt ? ` on ${longDate(new Date(input.audit.auditedAt))}` : ''
    parts.push(`Consistency check: run${on}, ${n === 0 ? 'no corrections needed' : `${n} correction${n === 1 ? '' : 's'} made`}.`)
  }
  if (!parts.length) return `This article was written on ${longDate(input.writtenOn)}. Omniply has no record of a quality review or a consistency check for it. Treat its facts and sources as not yet checked.`
  return parts.join(' ')
}

export const ARTICLE_ON_PURPOSE: string[] = [
  'The main headings are questions on purpose: they match what people search for. Do not turn them into statements unless the account holder asks. If a heading does not fit the text under it, say so.',
  'Short client stories without names are part of the format. Whether a story may be used under the practice’s local advertising rules is the account holder’s decision.',
  'The article names no prices, on purpose.',
]

export const NOT_VERIFIED = 'Figures about the practice itself, such as years in practice or number of clients, come from the practice. Ask the account holder if one looks doubtful.'

const pieceChecked = (label: string, stored: unknown): string => {
  const check = (stored && typeof stored === 'object' ? (stored as { check?: PieceCheck }).check : undefined) ?? undefined
  if (!check) return `${label}: no record of a check.`
  if (stillOpen(check)) return `${label}: points still open (see pointsStillOpen).`
  if (!check.passed) return `${label}: was flagged; ${check.resolvedBy === 'owner' ? 'the account holder confirmed it as correct as written' : 'it has been edited since'}.`
  const fixed = check.repaired?.length ?? 0
  return `${label}: passed${fixed ? `, after Omniply corrected ${fixed} point${fixed === 1 ? '' : 's'}` : ''}.`
}

/** What our own check left on record for the two written pieces of a newsletter. Pure. */
export function newsletterChecked(nl: { featureArticle?: unknown; secondaryArticle?: unknown }): string {
  return ['Omniply’s check of the facts, numbers and claims.', pieceChecked('The letter', nl.featureArticle), ...(nl.secondaryArticle ? [pieceChecked('The second article', nl.secondaryArticle)] : [])].join(' ')
}

export const NEWSLETTER_ON_PURPOSE: string[] = [
  'The letter is a personal, conversational letter from the practice on purpose. It is meant to be easy to read, not to read like a research article.',
  'The tips and facts are short and never sell anything, on purpose.',
  'No price is ever printed in a newsletter, on purpose.',
  'The teasers point to outside articles on purpose, and an issue links to any one website only once. The sites are a deliberate choice for this practice’s readers. If you have a concern about a link, base it on what the linked article itself says. Teaser links, recipes and the video cannot be changed through this connection.',
  'The sites are permitted to promote their own products on the pages the teasers link to. The pages are screened before they are used, but some promotion is always there, and that is accepted.',
  'The send time of an issue that is waiting for review is the planned one: its issue date at the practice’s usual send time. It becomes final when the account holder approves, and the sign-off page shows it before they confirm.',
  'The trivia and the joke are there for fun.',
]
