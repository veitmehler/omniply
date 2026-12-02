/**
 * Keywords written the way the language is written (Veit, 2026-12-01: "we need to use keywords correctly, as in
 * grammatically correct").
 *
 * A search phrase is typed without hyphens, and the keyword lists hold them that way: "off season training",
 * "wind down routine". The writers are told to write such words as a sentence needs them, and mostly do: the
 * first production articles had "off-season" and "wind-down" throughout, and next to them "off season training"
 * twice and "wind down routine" twice, printed exactly as the keyword list had them.
 *
 * This pass repairs that one case in code. Inside an exact occurrence of a keyword phrase, a pair of words that
 * forms a compound before a noun gets its hyphen. A compound counts when the article itself writes it with a
 * hyphen somewhere, or when it is on the short list below. Nothing outside a keyword occurrence is touched, so
 * "time to wind down" stays as it is.
 */

/** Compounds that take a hyphen before a noun and that search phrases routinely type without one. */
const KNOWN_COMPOUNDS = [
  'off-season', 'pre-season', 'post-season', 'in-season', 'wind-down', 'warm-up', 'cool-down', 'follow-up', 'check-up', 'check-in', 'drop-in',
  'low-impact', 'high-impact', 'low-intensity', 'high-intensity', 'low-load', 'high-load', 'long-term', 'short-term', 'full-body', 'whole-body',
  'upper-body', 'lower-body', 'at-home', 'in-person', 'one-on-one', 'post-workout', 'pre-workout', 'post-travel', 'post-surgery', 'non-invasive',
  'drug-free', 'self-care', 'well-being', 'red-light', 'cold-water', 'deep-tissue', 'soft-tissue', 'hands-on', 'day-to-day', 'first-time', 'part-time',
]

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Keyword phrases out of the stored lists: split on commas, semicolons and line breaks; only phrases of three words or more can hold a compound before a noun. */
export function keywordPhrases(...lists: Array<string | null | undefined>): string[] {
  const out = new Set<string>()
  for (const list of lists) {
    for (const raw of (list ?? '').split(/[,;\n]|\s\|\s/)) {
      const k = raw.replace(/^[\s\-*•\d.)"']+|["'\s.]+$/g, '').replace(/\s+/g, ' ').toLowerCase()
      if (k.split(' ').length >= 3 && k.length <= 80 && /^[a-z0-9' -]+$/.test(k)) out.add(k)
    }
  }
  return [...out]
}

/** The hyphenated compounds the article itself uses, lower case. */
function ownCompounds(text: string): string[] {
  return [...new Set((text.match(/\b[a-z]+(?:-[a-z]+){1,2}\b/gi) ?? []).map((c) => c.toLowerCase()))]
}

export interface KeywordGrammarResult {
  html: string
  fixed: Array<{ from: string; to: string }>
}

export function keywordGrammar(html: string, keywords: string[]): KeywordGrammarResult {
  const fixed: KeywordGrammarResult['fixed'] = []
  if (!keywords.length) return { html, fixed }
  const text = html.replace(/<[^>]+>/g, ' ')
  const compounds = [...new Set([...KNOWN_COMPOUNDS, ...ownCompounds(text)])]
  // keyword → the same phrase with every compound that stands before another word hyphenated
  const repairsFor = (list: string[]): Array<{ re: RegExp; closed: string }> => {
    const repairs: Array<{ re: RegExp; closed: string }> = []
    for (const k of keywords) {
      let closed = k
      for (const c of list) {
        const open = c.replace(/-/g, ' ')
        closed = closed.replace(new RegExp(`(^|\\s)${escapeRe(open)}(?=\\s\\S)`, 'g'), `$1${c}`)
      }
      if (closed !== k) repairs.push({ re: new RegExp(`\\b${escapeRe(k).replace(/ /g, '\\s+')}\\b`, 'gi'), closed })
    }
    return repairs
  }
  const inText = repairsFor(compounds)
  // A heading takes only two-word compounds: a three-part one ("Blood-flow-restriction Therapy") reads stiff there.
  const inHeadings = repairsFor(compounds.filter((c) => c.split('-').length === 2))
  if (!inText.length) return { html, fixed }
  const repairChunk = (chunk: string, repairs: Array<{ re: RegExp; closed: string }>): string => {
    let c = chunk
    for (const r of repairs) {
      c = c.replace(r.re, (hit) => {
        // Put the hyphens where the repaired phrase has them, keeping the writer's own capitals.
        let i = 0
        const to = r.closed.replace(/[a-z0-9']+/g, (w) => {
          const src = hit.slice(i).match(/[A-Za-z0-9']+/)
          if (!src) return w
          i += hit.slice(i).indexOf(src[0]) + src[0].length
          return src[0]
        })
        if (to !== hit) fixed.push({ from: hit, to })
        return to
      })
    }
    return c
  }
  // Text between tags only: attributes, addresses and markup are never touched. Headings get their own, shorter list.
  const textOnly = (part: string, repairs: Array<{ re: RegExp; closed: string }>): string => part.replace(/(^|>)([^<]+)(?=<|$)/g, (_m, lead: string, chunk: string) => lead + repairChunk(chunk, repairs))
  const out = html
    .split(/(<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]>)/gi)
    .map((part) => (/^<h[1-6]\b/i.test(part) ? textOnly(part, inHeadings) : textOnly(part, inText)))
    .join('')
  return { html: out, fixed }
}
