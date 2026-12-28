/**
 * Two rules for the research the small sections of an issue are written from (Veit, 2026-12-28). Both act on what
 * the writer is GIVEN, in code, so neither is a matter of a prompt being obeyed.
 *
 * 1. A fact that speaks for the profession's own treatment has no place in an issue on another subject. In an
 *    issue about New Year's goals, "Did You Know?" printed "Spinal manipulation is a nondrug approach that can
 *    lead to improvements in both pain and daily function": it sat in the letter's research, and the writer took
 *    it to fill the fourth slot. The facts never sell (standing rule), and the writer's own instruction to leave
 *    such a fact out did not hold. Where the issue's topic IS the treatment, the fact stays: then it is the
 *    subject, and the advertising rules in the prompt and the check deal with it.
 *
 * 2. The fact the trivia question is built on is not given to the tips. In the same issue the fourth tip
 *    ("your under-fives … in front of a screen") gave away the trivia's answer ("Under five years of age"),
 *    because both were written from the same line of research.
 *
 * Only professions we know the treatment words of are filtered. For any other, the research passes as it is.
 */

/** The words by which a profession's own treatment is named, per profession. */
const OWN_TREATMENT: Array<[profession: RegExp, treatment: RegExp]> = [
  [/chiropract/i, /\b(chiropract\w*|spinal (?:manipulation|adjustment)s?|spinal manipulative|manipulative therap\w*)\b/i],
  [/physio|physical therap/i, /\b(physiotherap\w*|physical therap\w*)\b/i],
  [/osteopath/i, /\b(osteopath\w*)\b/i],
  [/acupunctur/i, /\b(acupunctur\w*)\b/i],
  [/massage/i, /\b(massage therap\w*|remedial massage|sports massage)\b/i],
  [/naturopath/i, /\b(naturopath\w*)\b/i],
  [/podiatr/i, /\b(podiatr\w*)\b/i],
]

/** How this profession's own treatment is named in a text; null for a profession we hold no words for. Pure. */
export function ownTreatmentOf(industry: string | null | undefined): RegExp | null {
  const found = OWN_TREATMENT.find(([profession]) => profession.test(String(industry ?? '')))
  return found ? found[1] : null
}

const factLines = (research: string): string[] => String(research ?? '').split(/\r?\n/)
const isFact = (line: string): boolean => /^\s*[-*]\s*\S/.test(line)

/**
 * The research without the facts that speak for the profession's own treatment, unless the issue's topic is that
 * treatment. Headings and notes between the facts stay. Pure.
 */
export function withoutOwnTreatment(research: string, industry: string | null | undefined, topic: string): { research: string; left: string[] } {
  const treatment = ownTreatmentOf(industry)
  if (!treatment || treatment.test(topic)) return { research, left: [] }
  const left: string[] = []
  const kept = factLines(research).filter((line) => {
    if (!isFact(line) || !treatment.test(line)) return true
    left.push(line.replace(/^\s*[-*]\s*/, '').trim())
    return false
  })
  return { research: kept.join('\n'), left }
}

const STOP = new Set('the a an and or of to in on at for with from by is are was were be been it its this that these those their they them than then as if not no more less most much many can may must have has had do does did will would should could about into over under after before each every your you who which what when where how why also only just very some any all both either up out off so such own same other another one two three four five'.split(' '))
const wordsOf = (t: string): Set<string> => new Set(t.toLowerCase().replace(/<[^>]+>/g, ' ').replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 3 && !STOP.has(w)))

/**
 * The research without the one fact a text was built on: the fact most of whose words stand in the text. Used to
 * keep the trivia's fact away from the tips. Nothing is taken out where no fact is that close. Pure.
 */
export function withoutFactBehind(research: string, text: string | null | undefined): { research: string; left: string | null } {
  const said = wordsOf(String(text ?? ''))
  if (!said.size) return { research, left: null }
  let best = -1
  let share = 0
  const lines = factLines(research)
  lines.forEach((line, i) => {
    if (!isFact(line)) return
    const words = [...wordsOf(line)]
    if (words.length < 4) return
    const s = words.filter((w) => said.has(w)).length / words.length
    if (s > share) [best, share] = [i, s]
  })
  if (best < 0 || share < 0.6) return { research, left: null }
  return { research: lines.filter((_, i) => i !== best).join('\n'), left: lines[best].replace(/^\s*[-*]\s*/, '').trim() }
}
