/**
 * Nothing in an issue gives the trivia away (Veit, 2026-12-28: "please make sure that nothing in the newsletter
 * gives away the trivia").
 *
 * The trivia asks the reader to guess one fact. In one test issue the first 'Did You Know?' item stated that very
 * fact ("kidneys filter about half a cup of blood every minute"), and in another a tip named the answer. The
 * writers are told not to repeat each other, and that did not hold, so this is decided in code:
 *  - the fact the trivia rests on is found (the line of research closest to its answer),
 *  - an item of the facts or the tips that states that fact is taken out (the facts are then topped up),
 *  - where the letter, the second article or a teaser already states it, the trivia is written once more on a
 *    fact nobody states, and left out if that fails as well.
 *
 * "States the fact" = most of the fact's own words stand in the text. Pure throughout.
 */

const STOP = new Set('about above after again also another because been before being below between both could does doing down during each every from further have having here into itself just more most much must only other over same should some such than that their them then there these they this those through under until very were what when where which while will with would your yours'.split(' '))
/** The words that carry a text, by their first five letters ('filter' and 'filters' count as one). */
const stems = (t: string): Set<string> =>
  new Set(
    String(t ?? '')
      .toLowerCase()
      .replace(/<[^>]+>/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .split(' ')
      .filter((w) => w.length >= 4 && !STOP.has(w))
      .map((w) => w.slice(0, 5)),
  )

/** How much of a fact's own words stand in a text (0 to 1). A fact of fewer than four words cannot be judged: 0. */
export function shareTold(text: string, fact: string): number {
  const words = [...stems(fact)]
  if (words.length < 4) return 0
  const said = stems(text)
  return words.filter((w) => said.has(w)).length / words.length
}

/** The text states the fact. */
export const tells = (text: string, fact: string): boolean => shareTold(text, fact) >= 0.6

const factsOf = (research: string): string[] =>
  String(research ?? '')
    .split(/\r?\n/)
    .filter((l) => /^\s*[-*]\s*\S/.test(l))
    .map((l) => l.replace(/^\s*[-*]\s*/, '').trim())

/**
 * The fact a trivia rests on: the line of research its answer states most fully, or, where no line is that close,
 * the answer's own first sentences. Null without an answer.
 */
export function triviaFact(research: string, answer: string | null | undefined): string | null {
  const a = String(answer ?? '').trim()
  if (!a) return null
  let best: string | null = null
  let share = 0
  for (const fact of factsOf(research)) {
    const s = shareTold(a, fact)
    if (s > share) [best, share] = [fact, s]
  }
  if (best && share >= 0.6) return best
  // No line of research is that close: guard what the answer itself says, without its closing remark.
  const sentences = a.split(/(?<=[.!?])\s+/)
  return sentences.slice(0, Math.max(1, Math.min(2, sentences.length - 1))).join(' ')
}

/** The items that do not state the trivia's fact, and the ones that were taken out. */
export function withoutSpoilers(items: string[], fact: string | null): { kept: string[]; out: string[] } {
  if (!fact) return { kept: items, out: [] }
  const out = items.filter((i) => tells(i, fact))
  return { kept: items.filter((i) => !tells(i, fact)), out }
}

/** The research without the facts a set of texts already states, and without the given facts. For writing a trivia nobody gives away. */
export function researchNobodyTells(research: string, texts: string[], alsoWithout: string[] = []): string {
  return String(research ?? '')
    .split(/\r?\n/)
    .filter((line) => {
      if (!/^\s*[-*]\s*\S/.test(line)) return true
      const fact = line.replace(/^\s*[-*]\s*/, '').trim()
      return !texts.some((t) => tells(t, fact)) && !alsoWithout.some((x) => x === fact || tells(x, fact))
    })
    .join('\n')
}
