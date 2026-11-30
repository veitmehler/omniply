/**
 * What the practice offers, for the article writer (Veit, 2026-11-30).
 *
 * Bench 7: an article on "30-minute recovery drop-ins" described a visit as "five minutes to arrive, twenty
 * minutes for one chosen modality, and five minutes to land" and put hyperbaric oxygen among the options. Nothing
 * the writer was given said what a drop-in is or how long any session lasts; a hyperbaric session at that center
 * takes an hour and a half. The writer invented the clinic's own service.
 *
 * The practice's notes for the chat assistant (Settings → assistant knowledge) are the one place its services are
 * written down. The writer now gets them, with one hard rule from Veit: NEVER mention pricing. So every price,
 * package, membership and discount is taken out HERE, in code, before the writer sees the text: what it never
 * reads, it cannot print.
 */

/** A money amount: a currency sign or code beside a number, or a number beside a currency word. */
const PRICE_RE = /(?:US\$|RD\$|AU\$|A\$|NZ\$|C\$|CA\$|\$|€|£|¥|₹)\s?\d|\b\d[\d.,]*\s?(?:dollars?|bucks|pesos|euros?|pounds?|cents?|usd|dop|aud|nzd|cad|eur|gbp)\b|\b(?:usd|dop|aud|nzd|cad|eur|gbp)\s?\d/i
/** Commercial terms: a line that is about what something costs or how it is sold, even without a figure. */
const COMMERCIAL_RE = /\b(?:price[sd]?|pricing|costs?|fees?|rates?|discount(?:s|ed)?|% off|percent off|free of charge|complimentary|deposit|refund|payment|pay|paid|membership|members?|points?|credits?|bundle[sd]?|packages?|\d+[- ]?packs?|packs?|per (?:session|visit|hour|person|month|week))\b/i

/** Lines written for the chat assistant, not facts about the practice ("never chat answers", "bookable in this chat"). */
const FOR_THE_ASSISTANT_RE = /\bchat\b|^\s*NOTES FOR ANSWERS\b/i

const hasLetters = (s: string): boolean => /[A-Za-zÀ-ÿ]{3}/.test(s)
const tidy = (s: string): string => s.replace(/\s{2,}/g, ' ').replace(/\s+([,.;:])/g, '$1').replace(/[\s,;:–-]+$/g, '').trim()

/** One line of the sheet with everything about money taken out; null when nothing else is left. */
export function lineWithoutPrices(line: string): string | null {
  const raw = line.trim()
  if (!raw || FOR_THE_ASSISTANT_RE.test(raw)) return null
  if (!PRICE_RE.test(raw) && !COMMERCIAL_RE.test(raw)) return raw
  // "Acupuncture (60-minute session, Saturdays 10:00 to 15:00, with Dennis Ripoll): $95, members $80": what stands
  // before the colon names the service and how it runs; what follows is the price list.
  const bullet = (raw.match(/^\s*(?:[-*•]|\d+[.)])\s+/) ?? [''])[0]
  const body = raw.slice(bullet.length)
  // A colon followed by a space, with money somewhere after it. ("10:00 to 15:00" is a time, not a price list.)
  let cut = -1
  for (const m of body.matchAll(/:\s/g)) {
    const rest = body.slice(m.index + 1)
    if (PRICE_RE.test(rest) || COMMERCIAL_RE.test(rest)) {
      cut = m.index
      break
    }
  }
  let kept = cut > 0 ? body.slice(0, cut) : body
  // Inside what is kept, drop every clause that still speaks of money or of how the service is sold.
  const clauses = kept.split(/(?<=[,;])\s+|\s+[–-]\s+/)
  const about = (clause: string): boolean => PRICE_RE.test(clause) || COMMERCIAL_RE.test(clause)
  // A line that OPENS with money or selling ("Same rates for massage, physiotherapy…") is a sentence about price:
  // what would be left of it is a fragment, so the whole line goes.
  if (clauses.length > 0 && about(clauses[0])) return null
  kept = clauses.filter((clause) => !about(clause)).join(' ')
  kept = tidy(kept.replace(/\(\s*\)/g, ''))
  if (!hasLetters(kept) || PRICE_RE.test(kept) || COMMERCIAL_RE.test(kept)) return null
  return `${bullet}${kept}`
}

/** The whole sheet without prices. Heading-like lines that end up alone above nothing are harmless and stay. */
export function withoutPrices(sheet: string | null | undefined): string {
  const out: string[] = []
  for (const line of (sheet ?? '').split(/\r?\n/)) {
    const kept = lineWithoutPrices(line)
    if (kept) out.push(kept)
  }
  const text = out.join('\n').trim()
  // Last line of defence: if a money amount survived anything above, the sheet is not shown at all.
  return PRICE_RE.test(text) ? '' : text
}

export const NO_SERVICE_NOTES = '(Nothing is on record about your services beyond "About your practice" above.)'
const MAX_CHARS = 4000

/** What the writer is given under "What your practice offers". */
export function practiceServicesFor(sheet: string | null | undefined): string {
  const text = withoutPrices(sheet).slice(0, MAX_CHARS).trim()
  return text || NO_SERVICE_NOTES
}
