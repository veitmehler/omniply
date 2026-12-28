/**
 * Lines added to the instructions of a few small steps (Veit, 2026-12-28), none of them the writer's.
 *
 * A client's assistant reviewed an article from the current pipeline and found two things that came from steps
 * nobody had told what the writer is told:
 *  - The outline steps were never told which English the practice's readers use. For an Australian practice the
 *    outline wrote "Pediatric" into a heading, and the writer, who does spell as its readers do, copied the heading.
 *  - The search description and the excerpt are written by two small steps of their own, and they wrote
 *    advertising copy over a calm article ("Transform your wellness routine!", "Discover the secrets").
 *
 * The lines are added where a step's prompt is put together (step-runner.ts), so the prompt rows stay as they are.
 * STEP_NOTES=0 turns them off.
 */

/** The steps that write the outline. */
export const OUTLINE_STEPS = new Set([1, 4])
/** The steps that write the search description (13) and the excerpt (17). */
export const SEARCH_TEXT_STEPS = new Set([13, 17])

export const spellingNote = (english: string): string => `Write every heading and every line in ${english}: its spelling and its everyday words.`

export const PLAIN_SEARCH_TEXT =
  'Write it the way a careful editor describes an article: say plainly what the article covers and who it is for. ' +
  'No exclamation marks. No sales talk and no command to the reader: not "transform", "discover", "unlock", "secrets", "ultimate", "read more" or "learn more".'

/** The line a step gets on top of its own prompt, or null. `english` is the practice's English ("Australian English"). Pure. */
export function stepNote(stepNumber: number, english: string): string | null {
  if (process.env.STEP_NOTES === '0') return null
  if (OUTLINE_STEPS.has(stepNumber)) return english ? spellingNote(english) : null
  if (SEARCH_TEXT_STEPS.has(stepNumber)) return PLAIN_SEARCH_TEXT
  return null
}

const AD_CUES: Array<[RegExp, string]> = [
  [/!/, 'an exclamation mark'],
  [/\btransform(s|ed|ing)?\b/i, '"transform"'],
  [/\bdiscover\b/i, '"discover"'],
  [/\bunlock(s|ed|ing)?\b/i, '"unlock"'],
  [/\bsecrets?\b/i, '"secrets"'],
  [/\bultimate\b/i, '"ultimate"'],
  [/\b(read|learn) more\b/i, 'a "read more" call'],
]

/** What in a search description or an excerpt reads like an advertisement. Empty when nothing does. Pure. */
export function soundsLikeAnAd(text: string): string[] {
  return AD_CUES.filter(([re]) => re.test(text)).map(([, what]) => what)
}
