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

/**
 * "Free" is a price too (Veit, 2026-12-18: "strip free"). The notes of a practice said "a free 10-minute posture
 * screen", and a newsletter tip came out as "Ask for the free 10-minute posture screen". Two cases:
 *
 *  - The word stands before the thing it prices ("a free 10-minute posture screen", "Free consultation"): the WORD
 *    goes and the service stays ("a 10-minute posture screen"). The writer still knows the service exists and never
 *    learns what it costs.
 *  - The word is the statement itself ("the first screen is free", "for free", "at no charge", "kids under five
 *    free"): the clause is about what something costs and is treated like every other commercial term.
 *
 * Words that only contain it are left alone: pain-free, free weights, feel free to, free of pain, free your neck.
 */
const FREE = '(?<![\\w-])free(?![\\w-])'
/** After "free": a word that makes it something other than a price ("free weights", "free to", "free your shoulders"). */
const FREE_NOT_A_PRICE =
  'weights?|time|range|radicals?|will|play|movement|motion|flow|hands?|standing|form|style|space|speech|fall|spirit|to|from|of|up|for|with|when|if|your|yourself|the|a|an|it|them|this|that|my|our|his|her|their'
const FREE_STATED_RE = new RegExp(
  `\\b(?:for|is|are|was|were|be|it's|always|completely|totally|absolutely|entirely) ${FREE}(?!\\s+(?:of|from|to)\\b)|${FREE}(?=\\s*(?:[.!?;,)]|$))|${FREE}\\s+(?:for|with|when|if)\\b|\\bat no (?:extra |additional )?(?:cost|charge)\\b|\\bno charge\\b|\\bwithout charge\\b|\\bon the house\\b`,
  'i',
)
// "a free and confidential screening" loses the "and" with the word: "a confidential screening".
const FREE_BEFORE_RE = new RegExp(`(\\b(?:a|an)\\s+)?(?<!feel )${FREE},?\\s+(?:and\\s+)?(?!(?:${FREE_NOT_A_PRICE})\\b)(\\S)`, 'gi')

/** "Free" said as a price in its own right ("is free", "for free", "at no charge"). */
export const statesFree = (text: string): boolean => FREE_STATED_RE.test(text)

/** A text without the word "free" where it prices the thing that follows; the thing itself stays. Pure. */
export function withoutFree(text: string): string {
  return String(text ?? '').replace(FREE_BEFORE_RE, (_m, article: string | undefined, next: string, offset: number, whole: string) => {
    if (article) {
      // "a free initial visit" → "an initial visit"; "a free 10-minute screen" → "a 10-minute screen".
      const an = /^[aeiou]/i.test(next) || /^(?:8|11|18)/.test(whole.slice(offset + _m.length - 1))
      const word = an ? 'an' : 'a'
      return `${/^A/.test(article) ? word[0].toUpperCase() + word.slice(1) : word}${article.slice(article.trimEnd().length)}${next}`
    }
    // At the start of a line or a sentence the next word takes the capital the word "Free" had.
    const before = whole.slice(0, offset).replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')
    return !before.trim() || /[.!?:]\s*$/.test(before) ? next.toUpperCase() : next
  })
}

/** Does this text name a price or speak of how something is sold? (The newsletter's letter uses the same test.) */
export const speaksOfMoney = (text: string): boolean => PRICE_RE.test(text) || COMMERCIAL_RE.test(text) || FREE_STATED_RE.test(text)
/** Does this text carry a money amount? */
export const namesAPrice = (text: string): boolean => PRICE_RE.test(text)

/** Lines written for the chat assistant, not facts about the practice ("never chat answers", "bookable in this chat"). */
const FOR_THE_ASSISTANT_RE = /\bchat\b|^\s*NOTES FOR ANSWERS\b/i

const hasLetters = (s: string): boolean => /[A-Za-zÀ-ÿ]{3}/.test(s)
const tidy = (s: string): string => s.replace(/\s{2,}/g, ' ').replace(/\s+([,.;:])/g, '$1').replace(/[\s,;:–-]+$/g, '').trim()

/** One line of the sheet with everything about money taken out; null when nothing else is left. */
export function lineWithoutPrices(line: string): string | null {
  // "Free" before the thing it prices goes first, so that the service it stands on is judged without it.
  const raw = withoutFree(line.trim())
  if (!raw || FOR_THE_ASSISTANT_RE.test(raw)) return null
  if (!speaksOfMoney(raw)) return raw
  // "Acupuncture (60-minute session, Saturdays 10:00 to 15:00, with Dennis Ripoll): $95, members $80": what stands
  // before the colon names the service and how it runs; what follows is the price list.
  const bullet = (raw.match(/^\s*(?:[-*•]|\d+[.)])\s+/) ?? [''])[0]
  const body = raw.slice(bullet.length)
  // A colon followed by a space, with money somewhere after it. ("10:00 to 15:00" is a time, not a price list.)
  let cut = -1
  for (const m of body.matchAll(/:\s/g)) {
    const rest = body.slice(m.index + 1)
    if (speaksOfMoney(rest)) {
      cut = m.index
      break
    }
  }
  let kept = cut > 0 ? body.slice(0, cut) : body
  // Inside what is kept, drop every clause that still speaks of money or of how the service is sold.
  const clauses = kept.split(/(?<=[,;])\s+|\s+[–-]\s+/)
  // A line that OPENS with money or selling ("Same rates for massage, physiotherapy…") is a sentence about price:
  // what would be left of it is a fragment, so the whole line goes.
  if (clauses.length > 0 && speaksOfMoney(clauses[0])) return null
  kept = clauses.filter((clause) => !speaksOfMoney(clause)).join(' ')
  kept = tidy(kept.replace(/\(\s*\)/g, ''))
  if (!hasLetters(kept) || speaksOfMoney(kept)) return null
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

/**
 * A service that is not this article's subject reaches the writer without its screening list, its house
 * rules and its hours (Veit's Gemini read of the third production versions, 2026-12-03). An article on
 * off-season training carried "untreated pneumothorax… Lighters, oils, petroleum products and prohibited
 * electronics stay out of the chamber" and "check the earlier list": the writer had a rule against exactly
 * that and printed what it was handed. So it is no longer handed it. The service the article IS about keeps
 * every line.
 */
const SCREENING_RE =
  /\b(?:contraindicat\w*|not (?:be )?appropriate|not suitable|should(?: not|n't)|tell the team|ask (?:their|your|a) (?:healthcare|doctor|physician)|pregnan\w*|pacemaker|insulin pump|blood clot|seizures?|epilep\w*|implanted|pneumothorax|peripheral arterial|heart failure|open wounds?|medications?)\b/i
const HOUSE_RULE_RE = /\b(?:no prohibited|prohibited|not allowed|must not|do not bring|don't bring|stay(?:s)? out|follow staff|lockers?|arrive \d+ minutes)\b/i
const HOURS_RE = /\b\d{1,2}:\d{2}\b|\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?\b|\bopening hours\b|\bsessions run\b/i
export const SCREENING_NOTE = 'A screening before the first session decides whether it is suitable for a guest.'

const plainWords = (t: string): string => ` ${t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `

/** The names a service goes by in the sheet: the head of its line, and what the list of services puts beside it ("Hyperbaric Oxygen (HBOT)"). */
function serviceNames(head: string, sheet: string): string[] {
  const names = new Set<string>([head.trim()])
  const h = plainWords(head).trim()
  for (const line of sheet.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:[-*•]|\d+[.)])\s+([^(:\n]{3,60}?)\s*\(([^)]{2,60})\)/)
    if (!m) continue
    const main = m[1].trim()
    const inParens = m[2].split(',')[0].trim()
    if (plainWords(main).trim() === h || plainWords(inParens).trim() === h) {
      names.add(main)
      if (inParens.split(/\s+/).length <= 4) names.add(inParens)
    }
  }
  return [...names].filter((n) => plainWords(n).trim().length >= 3)
}

/** Is this article about that service? Its name, in any of its forms, stands in the topic, the title or the main keyword. */
export function isAbout(names: string[], about: string): boolean {
  const hay = plainWords(about)
  return names.some((n) => hay.includes(plainWords(n)))
}

/** The sheet as an article on `about` needs it: full lines for its own subject, the short form for every other service. */
export function forThisArticle(sheet: string, about: string): string {
  const out: string[] = []
  for (const line of sheet.split(/\r?\n/)) {
    const m = line.match(/^(\s*(?:[-*•]|\d+[.)])\s+)([^:(\n]{2,60}?)(\s*\([^)]*\))?(:\s+)([\s\S]+)$/)
    const listed = !m ? line.match(/^(\s*(?:[-*•]|\d+[.)])\s+)([^:(\n]{2,60}?)\s*\(([^)]*)\)\s*$/) : null
    if (listed) {
      // "Acupuncture (60-minute session, Saturdays 10:00 to 15:00, with …)": the hours go, the rest stays.
      if (isAbout(serviceNames(listed[2], sheet), about)) out.push(line)
      else {
        const kept = listed[3].split(/,\s*/).filter((c) => !HOURS_RE.test(c))
        out.push(`${listed[1]}${listed[2].trim()}${kept.length ? ` (${kept.join(', ')})` : ''}`)
      }
      continue
    }
    if (!m) {
      out.push(line)
      continue
    }
    const [, bullet, head, parens = '', colon, body] = m
    const sentences = body.split(/(?<=[.;])\s+/)
    const flagged = sentences.filter((x) => SCREENING_RE.test(x) || HOUSE_RULE_RE.test(x) || HOURS_RE.test(x))
    if (!flagged.length || isAbout(serviceNames(head, sheet), about)) {
      out.push(line)
      continue
    }
    const kept = sentences
      .filter((x) => !SCREENING_RE.test(x) && !HOUSE_RULE_RE.test(x))
      // A sentence that also carries the hours keeps everything but the clause with them.
      .map((x) => (HOURS_RE.test(x) ? x.split(/;\s*/).filter((c) => !HOURS_RE.test(c)).join('; ') : x))
      .map((x) => x.trim())
      .filter((x) => /[A-Za-z]{3}/.test(x))
    const screened = sentences.some((x) => SCREENING_RE.test(x))
    // The note stands in for the list that was taken out, unless what is left already speaks of the screening.
    const text = [...kept.map((x) => x.replace(/;$/, '.')), ...(screened && !kept.some((x) => /\bscreen/i.test(x)) ? [SCREENING_NOTE] : [])].join(' ')
    if (text) out.push(`${bullet}${head.trim()}${parens}${colon}${text}`)
  }
  return out.join('\n')
}

/**
 * What the writer is given under "What your practice offers". With `about` (the article's topic, title and
 * main keyword) the services the article is not about come in their short form.
 */
export function practiceServicesFor(sheet: string | null | undefined, about?: string): string {
  const priced = withoutPrices(sheet)
  const text = (about?.trim() ? forThisArticle(priced, about) : priced).slice(0, MAX_CHARS).trim()
  return text || NO_SERVICE_NOTES
}
