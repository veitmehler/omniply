/**
 * "This, not that" (voice bench 1, 2026-11-27).
 *
 * Setting one thing against another in a single sentence is the cadence a
 * reader now takes for machine writing. The three bench articles written as
 * one author carried it six to twelve times as often as his own 31,000 words
 * do. It is a habit like any other: counted on the author's own words, and
 * brought back to that rate after the writing (article-pipeline/voice/habits.ts).
 *
 * Only forms that live inside one sentence are counted, because only those can
 * be repaired by rewriting one sentence.
 */
const CONTRAST_PATTERNS: RegExp[] = [
  // "the path, not the source"
  /,\s+not\s+(?!only\b|just\b|least\b|to mention\b|that\b|unlike\b)[a-z]/i,
  // "not a cure but a start"; "not only … but also" adds, it does not oppose
  /\bnot\s+(?!only\b|just\b)[^.,;:!?]{1,40}?,?\s+but\s+(?!also\b)/i,
  /\brather than\b/i,
  // "it isn't the chair; it's the stillness"
  /\b(?:isn't|aren't|wasn't|weren't|is not|are not)\b[^.;:!?]{1,60}[;:]\s*(?:it's|it is|they're|they are|that's|you're|you are)\b/i,
]

const tidy = (s: string) => s.replace(/[‘’]/g, "'")

export function isContrast(sentence: string): boolean {
  const s = tidy(sentence)
  return CONTRAST_PATTERNS.some((re) => re.test(s))
}

const NEGATES_RE = /\b(?:is not|isn't|are not|aren't|was not|wasn't|not about|do not mean|don't mean|does not mean|doesn't mean)\b/i
const AFFIRMS_OPEN_RE = /^["“]?(?:it's|it is|it was|they're|they are|that's|that is|this is|i mean|you're|you are)\b/i
const NEGATES_OPEN_RE = /^["“]?(?:(?:it|that|this|they|you|i|we|he|she)\s+(?:doesn't|does not|don't|do not|isn't|is not|aren't|are not|can't|cannot|won't|will not)\b|(?:it's|that's|you're|they're|i'm|we're)\s+not\b|not\s+\w)/i
const words = (s: string): number => s.trim().split(/\s+/).length

/**
 * The same cadence across a full stop (third production versions, 2026-12-03): "'I'm so busy' is not a flex.
 * It's a warning sign." and "The band creates conditions. It doesn't build anything." The one-sentence
 * counter saw four in an article that held nine. Two forms: a sentence saying what a thing is not, followed
 * by a short one saying what it is; and a statement followed by a short sentence that opens on a denial.
 */
export function isContrastPair(first: string, second: string): boolean {
  const a = tidy(first).trim()
  const b = tidy(second).trim()
  if (!a || !b || /\?["”)]*$/.test(a) || /\?["”)]*$/.test(b)) return false
  // A line that says what the author is not licensed to do is a boundary, not a figure of speech.
  if (/\b(?:physician|doctor|diagnos\w*|prescri\w*|medical advice|licen[sc]ed)\b/i.test(b)) return false
  if (NEGATES_RE.test(a) && words(b) <= 14) {
    if (AFFIRMS_OPEN_RE.test(b)) return true
    // "Oxytocin is not the opposite of fear. Oxytocin is the antidote to it."
    const subject = a.match(/^["“]?([A-Za-z][\w'-]{3,})\b/)?.[1]
    if (subject && new RegExp(`^["“]?${subject}\\s+(?:is|are|was|means)\\b`, 'i').test(b)) return true
  }
  return !NEGATES_RE.test(a) && !/\bnot\b|n't\b/i.test(a) && words(b) <= 10 && NEGATES_OPEN_RE.test(b)
}

/** Where the pairs begin: the index of the first sentence of each, no sentence used twice. */
export function contrastPairStarts(sentences: string[]): number[] {
  const out: number[] = []
  for (let i = 0; i + 1 < sentences.length; i++) {
    if (isContrast(sentences[i]) || isContrast(sentences[i + 1])) continue
    if (isContrastPair(sentences[i], sentences[i + 1])) {
      out.push(i)
      i++
    }
  }
  return out
}

/** Sentences of running prose (not HTML). */
export function proseSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?…]["”’)\]]?)\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => /[A-Za-z]{2}/.test(s))
}

/** Share of an author's own sentences that set one thing against another. */
export function contrastShare(texts: string[]): number {
  let n = 0
  let hits = 0
  for (const t of texts) {
    const all = proseSentences(t)
    n += all.length
    hits += all.filter(isContrast).length + contrastPairStarts(all).length
  }
  return n ? hits / n : 0
}

/** A sentence that opens on a spoken filler: "Hmmmm, …", "Um, …". */
export const INTERJECTION_RE = /^\s*["“]?(?:h+m+|u+m+|u+h+|er+m+|ahem)\b[!,.…]*/i
export const hasInterjection = (sentence: string): boolean => INTERJECTION_RE.test(sentence)

/**
 * Put two pieces of text back together after a sentence between them was
 * removed. Voice bench 1: a deleted sentence left "feels like.Some people",
 * because the space on both sides went with it.
 */
export function joinAfterDelete(left: string, right: string): string {
  const gap = /[^\s>]$/.test(left) && /^[^\s<.,;:!?)\]]/.test(right) ? ' ' : ''
  return left + gap + right
}
