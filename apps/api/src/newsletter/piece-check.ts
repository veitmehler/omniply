/**
 * The check a newsletter piece passes before the issue goes to the client (Veit, 2026-12-16: "factual correct, but
 * conversational with a lot of flare and EASY to read"; the first of the three is a gate, the other two are not).
 *
 * The check looks for six kinds of error and nothing else:
 *   practice     something specific about the practice, its people or the owner's life that its own notes do not say
 *   number       a figure or a scientific finding that the research handed to the writer does not contain
 *   instruction  something the reader is told to do that cannot be done as written
 *   language     a slip a copy editor would have to fix
 *   claim        a promised health result, or anything the advertising rules of the profession forbid (Veit,
 *                2026-12-16: "make sure these are not illegal claims")
 *   thread       something the piece refers to and never introduced ("a spot in the suitcase" at the end of a letter
 *                that never mentioned a trip; Veit, 2026-12-16)
 * It says pass or fail and names each error with the exact words and a reason written for the practice's owner. It
 * never judges voice or style, and it never rewrites: on a fail the WRITER writes the piece again once, from its
 * brief, with the errors named. A piece that fails twice is kept with its errors and shown to the client, who
 * regenerates or edits it before the issue can be approved (Veit, 2026-12-16: "they should be able to regenerate
 * or edit the failed version with exact instructions why they failed").
 *
 * THE REPAIR (Veit, 2026-12-18: "can't we devise an error fixing mechanism, instead of rewriting the whole letter
 * and risking to break everything else?"). Writing a 450-word letter again to remove one sentence throws every good
 * sentence away with it, and the new version can fail for something else. So where the check names one or two
 * errors that sit in a sentence, the writer is asked for that sentence only: what to find and what stands in its
 * place (or nothing: a sentence that cannot be made true is cut). The swap is made IN CODE, on that passage and
 * nowhere else, and the repaired piece goes through the same check again. Only where that does not work is the
 * piece written again as before. This is not the sentence patching that kept breaking the articles: there a model
 * rewrote a finished article freely, pass after pass. Here it can touch nothing but the passage the check quoted,
 * the size of what it may put there is limited, and nothing is kept unless the check passes it.
 *
 * Trial before it was built (staging, 2026-12-18): a planted wrong sentence was cut with 40 of 41 sentences
 * untouched, and a real failed letter lost one unsupported sentence and had the next one adjusted, 49 of 51
 * untouched; both passed the check, at about 3 cents each.
 *
 * On only where its prompt row exists (nl_piece_check), like the letter itself.
 */
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { namesAPrice } from '../article-pipeline/practice-services'
import { loadPlainLanguageConfig } from '../article-pipeline/enrichment/plain-language'
import { logger } from '../lib/logger'
import type { UsageRecorder } from './article'
import { runNewsletterJsonPrompt } from './llm'

export const CHECK_KEY = 'nl_piece_check'

export const CHECK_SYSTEM_PROMPT = `You are the last check on a short piece of writing before a practice sends it to its email list. You are given the piece and everything its writer was allowed to draw on. Your one job is to find errors of six kinds. You do not judge style, voice, humor, opinions or structure, and you suggest no rewrites.

THE SIX KINDS OF ERROR

1. practice: the piece states something specific about the practice, its services, its staff, its patients or the author's own life that the SOURCES do not contain. Specific means a detail a reader could check or picture: what a visit or session involves, how long it lasts, what equipment or rules there are, what to wear or bring, what the author does during a session, an event in the author's life, a patient or visitor (named or unnamed, including 'someone' or 'a patient last week') and what they said or did. A detail added to a story from PERSONAL MATERIAL that the material itself does not contain is this kind of error. So is a technical detail of a service the practice offers (what its equipment delivers, a setting, a dose, what happens to the body during a session there) that the SOURCES do not give: RESEARCH describes such services elsewhere and proves nothing about this practice's version. Opinions, general advice, things said about the reader, and plain restatements of the SOURCES in other words are fine.

2. number: the piece gives a figure (a count, measurement, percentage, duration or statistic) as a fact about health or the body, or states a specific scientific finding (what the body does at a certain time, what research has shown), and RESEARCH does not contain it. Compare each one against RESEARCH: it must say what RESEARCH says. These are fine: figures the author simply chooses as advice (do this for two minutes, three times a week), figures taken from the SOURCES, and everyday comparisons or common-sense remarks about the body that nobody would look up or dispute (a head is about as heavy as a bowling ball; hunch over a desk for hours and your shoulders creep forward). The error is the figure, the statistic or the specific finding that a reader could check and find unsupported. A price or a cost of the practice, of one of its services or of a product is always an error, and so is calling any of them free. A remark that an everyday habit costs nothing or little ('a walk costs you nothing but the time') is no error.

3. instruction: the piece tells the reader to do something that cannot be done as written. Picture the reader following it literally in the place, posture and moment the piece itself sets: the step is impossible there, needs something the reader would not have at hand, contradicts another step, or is plainly unsafe.

4. language: a slip a careful copy editor would have to fix: a wrong article, a missing or doubled word, a sentence that breaks off or does not parse, a phrase that makes no literal sense, or 'I', 'you', 'my' and 'your' shifting so that the wrong person owns something. Deliberate sentence fragments, casual wording, humor and the author's own unusual expressions are fine.

5. claim: the piece promises the reader a health benefit: that the practice, its care, a session, a product or a tip will cure, relieve, prevent, reset, boost or fix something, or will do so within a set time; or it says that this practice's care treats or heals a condition, sets it above medical care, or breaks one of the ADVERTISING RULES given with the piece. This kind is only about promised benefits. The author's opinions and warnings about what a habit does to the body ('spines keep receipts', 'a stiff boot gets itemized in your back'), how something may feel, what a habit can help with in the measured words RESEARCH uses, and what the practice does are all fine.

6. thread: the piece refers to something as if the reader already knew it, and nothing earlier in the piece introduced it: a place, an object, a plan, a person or an event that appears from nowhere (a 'spot in the suitcase' in a letter that never mentioned a trip). Read the last lines with special care; that is where such leftovers sit. A comparison is not this error: a sentence that likens one thing to another ('your neck trips like a breaker', 'the way an anchor holds a boat steady') brings in its image on purpose. It becomes this error only when the image is spoken of as if it were really there and nothing marked it as a comparison.

HOW TO WORK
- Go through the title, the teaser and the body sentence by sentence, against each kind of error.
- Report an error only if you can quote the exact words and say in one sentence what is wrong. If you are in real doubt whether something is an error, leave it out.
- Quote the shortest passage that shows the error, copied character for character from the piece.
- Write 'why' for the owner of the practice, who will read it and has never seen this brief: one plain sentence that says what is wrong and so what to change. Say 'your practice notes', 'your story' or 'the research for this issue' where you mean the SOURCES, the PERSONAL MATERIAL or RESEARCH, and never use those three words themselves.

Output STRICT JSON only (no markdown fences, no commentary), in exactly this shape:
{"errors": [{"check": "practice" | "number" | "instruction" | "language" | "claim" | "thread", "quote": "exact words from the piece", "why": "one sentence for the owner"}]}
A piece without errors gets {"errors": []}.`

export const CHECK_USER_PROMPT = `THE PIECE: {{pieceKind}}
AUTHOR: {{author}} of {{practice}}

TITLE: {{title}}
TEASER: {{teaser}}
BODY:
{{body}}

SOURCES (all that may be said about the practice, its people and the author)

PRACTICE FACTS:
{{practiceFacts}}

WHAT THE PRACTICE OFFERS:
{{practiceOffers}}

PERSONAL MATERIAL:
{{material}}

HOW THE AUTHOR TALKS:
{{voiceCard}}

A LINE OF THEIR OWN (a phrase the author uses; fine wherever it fits its sentence):
{{signatureLine}}

RESEARCH (all facts and figures about health and the body that the piece may state)
{{research}}

ADVERTISING RULES (what this profession may not say in its marketing)
{{restrictions}}

Check the piece. Output STRICT JSON only, in the shape the system instructions define.`

export type CheckKind = 'practice' | 'number' | 'instruction' | 'language' | 'claim' | 'thread'
const KINDS: CheckKind[] = ['practice', 'number', 'instruction', 'language', 'claim', 'thread']

export interface CheckError {
  check: CheckKind
  quote: string
  why: string
}

export interface PieceCheck {
  passed: boolean
  errors: CheckError[]
  /** How often the piece was written: 1 = the first version passed, 2 = it was written again. */
  attempts: number
  /** Set when the check itself could not be run; the piece then counts as not passed. */
  problem?: string
  /** What the first version was turned down for, where the piece was written again. */
  turnedDown?: CheckError[]
  /** The errors a repair took out of the piece that is kept (the passage was replaced or cut, and the check passed after). */
  repaired?: CheckError[]
  /**
   * Set when the client has dealt with a failed piece: by editing it (the errors are then theirs to judge) or by
   * confirming that it is correct as written (Veit, 2026-12-17).
   */
  resolvedBy?: 'edit' | 'owner'
  resolvedAt?: string
}

/** A piece the client still has to deal with: it failed its check and has not been edited or confirmed since. Pure. */
export function stillOpen(check: PieceCheck | null | undefined): boolean {
  return !!check && check.passed === false && !check.resolvedBy
}

export interface CheckablePiece {
  title: string
  teaser: string
  body: string
}

/** What the writer was allowed to draw on. An empty field means: nothing may be said from it. */
export interface CheckSources {
  pieceKind: string
  author: string
  practice: string
  practiceFacts: string
  practiceOffers: string
  material: string
  voiceCard: string
  signatureLine: string
  research: string
  /** The advertising rules of the practice's profession (plain-language config), or ''. */
  restrictions?: string
}

/** The words of a piece of HTML, as a reader sees them. Pure. */
export function plainText(html: string): string {
  return String(html ?? '')
    .replace(/<\/(p|li|h\d|ul|ol)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;|&rsquo;|&lsquo;/g, "'")
    .replace(/&quot;|&ldquo;|&rdquo;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n\s*/g, '\n')
    .trim()
}

const loose = (s: string): string => s.toLowerCase().replace(/[‘’`´]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').replace(/[.…,;:!?]+$/g, '').trim()

/**
 * Only errors whose quoted words really stand in the piece count: a check that cannot point at the text has found
 * nothing. A quote shortened with "..." counts when its first part stands there. Pure.
 */
export function keepQuoted(errors: CheckError[], piece: CheckablePiece): CheckError[] {
  const hay = loose([piece.title, piece.teaser, plainText(piece.body)].join('\n').replace(/\n/g, ' '))
  return errors.filter((e) => {
    const first = loose(e.quote).split(/\s*(?:\.\.\.|…)\s*/).find((part) => part.length >= 8) ?? loose(e.quote)
    return first.length >= 3 && hay.includes(first)
  })
}

const PRICE_WHY = 'This names a price; no price is ever printed in a newsletter.'

/** A money amount anywhere in the piece, found in code: no price ever goes out, whatever the check says. Pure. */
export function priceErrors(piece: CheckablePiece): CheckError[] {
  const out: CheckError[] = []
  for (const sentence of [piece.title, piece.teaser, ...plainText(piece.body).split(/(?<=[.!?])\s+|\n/)]) {
    if (sentence && namesAPrice(sentence)) out.push({ check: 'number', quote: sentence.trim().slice(0, 200), why: PRICE_WHY })
  }
  return out
}

/** An error that is a price found in code (priceErrors). Pure. */
export const isPriceError = (e: CheckError): boolean => e.why === PRICE_WHY

/** What the checker answered, as errors. Anything that is not an error of one of the four kinds with a quote is left out. Pure. */
export function readErrors(data: unknown): CheckError[] {
  const list = (data as { errors?: unknown } | null)?.errors
  if (!Array.isArray(list)) return []
  return list
    .map((e) => e as { check?: unknown; quote?: unknown; why?: unknown })
    .filter((e) => typeof e?.quote === 'string' && e.quote.trim() && KINDS.includes(e.check as CheckKind))
    .map((e) => ({ check: e.check as CheckKind, quote: String(e.quote).trim(), why: typeof e.why === 'string' ? e.why.trim() : '' }))
}

/** The errors of a turned-down version, for the writer who writes the piece again. '' when there are none. Pure. */
export function checkNotes(errors: CheckError[]): string {
  if (!errors.length) return ''
  const lines = errors.slice(0, 12).map((e) => `- '${e.quote.replace(/\s+/g, ' ').slice(0, 220)}': ${e.why}`)
  return `\nA FIRST VERSION WAS TURNED DOWN FOR THESE ERRORS. Write the piece afresh from this brief. None of them may come back, in these or in other words:\n${lines.join('\n')}\n`
}

/** One line per error, for the Errors page. Pure. */
export function errorsInWords(errors: CheckError[]): string {
  return errors.map((e) => `[${e.check}] '${e.quote.replace(/\s+/g, ' ').slice(0, 160)}': ${e.why}`).join(' | ').slice(0, 1800)
}

/** What the practice's profession may not say in its marketing, as the plain-language config holds it; '' where none is on record. Never throws. */
export async function advertisingRules(industry: string | null | undefined): Promise<string> {
  try {
    return (await loadPlainLanguageConfig(industry))?.restrictions?.trim() ?? ''
  } catch (err) {
    logger.warn({ err, industry }, '[newsletter/check] advertising rules could not be loaded')
    return ''
  }
}

/** The check is on: its prompt row exists and is active. */
export async function checkOn(userId?: string | null): Promise<boolean> {
  const row = await resolvePromptByKey(CHECK_KEY, { userId: userId ?? undefined }).catch(() => null)
  return !!row?.isActive
}

/** Run the check once on one version of a piece. Never throws: a check that cannot be run comes back as not passed, with the reason. */
export async function checkOnce(piece: CheckablePiece, sources: CheckSources, usage: UsageRecorder): Promise<{ errors: CheckError[]; problem?: string }> {
  const inCode = priceErrors(piece)
  try {
    const { data, response } = await runNewsletterJsonPrompt(CHECK_KEY, {
      ...sources,
      practiceFacts: sources.practiceFacts || '(none)',
      practiceOffers: sources.practiceOffers || '(none)',
      material: sources.material || '(none)',
      voiceCard: sources.voiceCard || '(none)',
      signatureLine: sources.signatureLine || '(none)',
      research: sources.research || '(none: the piece may state no figures and no scientific findings)',
      restrictions: sources.restrictions || '(none on record beyond the rule above)',
      title: piece.title,
      teaser: piece.teaser,
      body: plainText(piece.body),
    })
    await usage.record(response)
    const found = readErrors(data)
    const kept = keepQuoted(found, piece)
    if (kept.length < found.length) logger.warn({ dropped: found.length - kept.length }, '[newsletter/check] errors without a quote from the piece left out')
    return { errors: [...inCode, ...kept] }
  } catch (err) {
    const problem = err instanceof Error ? err.message : String(err)
    logger.warn({ err }, '[newsletter/check] the check could not be run')
    return { errors: inCode, problem: `the check could not be run: ${problem.split('\n')[0].slice(0, 200)}` }
  }
}

// ── The repair ──────────────────────────────────────────────────────────────

export const REPAIR_KEY = 'nl_piece_repair'

export const REPAIR_SYSTEM_PROMPT = `You repair one short piece of writing before a practice sends it to its email list. A check found the errors listed under ERRORS. Fix exactly these and change nothing else in the piece.

HOW TO FIX
- For each error give 'find' and 'replace'. 'find' is the whole sentence of the BODY that carries the error, copied character for character from the BODY as it is given, with any tags that stand inside it. 'replace' is what stands in its place.
- 'replace' says only what the SOURCES allow. Where a sentence cannot be made true from the SOURCES, cut it: 'replace' is then an empty text. Cutting is better than inventing.
- If the sentence right after it leans on what you changed or cut ('That scan...', 'It...', 'This is why...'), put both sentences in 'find' and adjust the second one in 'replace', so that the passage still reads on.
- A sentence that is a paragraph of its own is found with its <p> and </p> and replaced with them, or with an empty text.
- Keep the author's voice and rhythm. 'replace' is never longer than 'find' by more than a few words. Add no fact, figure, claim, promise or detail about the practice that the SOURCES do not hold, and never a price.
- Touch nothing the ERRORS do not name. Two errors in one sentence share one fix.

Output STRICT JSON only (no markdown fences, no commentary), with standard double quotes around every key and every value, in exactly this shape:
{"fixes": [{"find": "...", "replace": "..."}]}`

export const REPAIR_USER_PROMPT = `THE PIECE: {{pieceKind}}
AUTHOR: {{author}} of {{practice}}

TITLE: {{title}}
TEASER: {{teaser}}
BODY:
{{body}}

ERRORS
{{errors}}

SOURCES (all that may be said about the practice, its people and the author)

PRACTICE FACTS:
{{practiceFacts}}

WHAT THE PRACTICE OFFERS:
{{practiceOffers}}

PERSONAL MATERIAL:
{{material}}

RESEARCH (all facts and figures about health and the body that the piece may state)
{{research}}

ADVERTISING RULES (what this profession may not say in its marketing)
{{restrictions}}

Return the fixes. Output STRICT JSON only, in the shape the system instructions define.`

/** The repair is on: its prompt row exists and is active. */
export async function repairOn(userId?: string | null): Promise<boolean> {
  const row = await resolvePromptByKey(REPAIR_KEY, { userId: userId ?? undefined }).catch(() => null)
  return !!row?.isActive
}

/** The most a repair may deal with: more errors than this, and the piece is better written again. */
export const MAX_REPAIRED_ERRORS = 2
const MAX_FIND_CHARS = 700
const MAX_GROWTH_CHARS = 120

/**
 * Can these errors be repaired in place? One or two, each quoting words of the BODY, and none of the kind that
 * says something is missing from the piece (a thread: the cure is an introduction somewhere else, not a change to
 * the sentence quoted). An error in the title or the teaser is not in the body and needs the writer. Pure.
 */
export function repairable(errors: CheckError[], piece: CheckablePiece): boolean {
  if (!errors.length || errors.length > MAX_REPAIRED_ERRORS) return false
  if (errors.some((e) => e.check === 'thread')) return false
  const body: CheckablePiece = { title: '', teaser: '', body: piece.body }
  return keepQuoted(errors, body).length === errors.length
}

export interface Fix {
  find: string
  replace: string
}

/** What the repair answered, as fixes. Pure. */
export function readFixes(data: unknown): Fix[] {
  const list = (data as { fixes?: unknown } | null)?.fixes
  if (!Array.isArray(list)) return []
  return list
    .map((f) => f as { find?: unknown; replace?: unknown })
    .filter((f) => typeof f?.find === 'string' && f.find.trim().length > 0)
    .map((f) => ({ find: String(f.find), replace: typeof f.replace === 'string' ? f.replace : '' }))
}

/**
 * The body with the fixes made, or null where they cannot be made safely. Each passage must stand in the body
 * exactly once, word for word; a fix may not be a rewrite in disguise (a long passage, or a replacement that
 * grows); and afterwards none of the quoted errors may still stand there. Everything outside the passages stays
 * byte for byte what it was. Pure.
 */
export function applyFixes(body: string, fixes: Fix[], errors: CheckError[]): string | null {
  if (!fixes.length || fixes.length > errors.length) return null
  let out = body
  for (const f of fixes) {
    if (f.find.length > MAX_FIND_CHARS || f.replace.length > f.find.length + MAX_GROWTH_CHARS) return null
    if (out.split(f.find).length - 1 !== 1) return null
    out = out.replace(f.find, () => f.replace)
  }
  // A cut can leave an empty paragraph or a doubled space behind.
  out = out.replace(/<p>\s*<\/p>/g, '').replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+<\/p>/g, '</p>').replace(/<p>[ \t]+/g, '<p>')
  if (!plainText(out).trim()) return null
  if (keepQuoted(errors, { title: '', teaser: '', body: out }).length) return null
  return out
}

/**
 * Repair a piece in place and check it again. Returns the repaired piece where the check passes it, else null (the
 * caller then does what it did before there was a repair). Never throws.
 */
export async function repairChecked<T extends CheckablePiece>(piece: T, errors: CheckError[], sources: CheckSources, usage: UsageRecorder): Promise<T | null> {
  if (!repairable(errors, piece)) return null
  try {
    const { data, response } = await runNewsletterJsonPrompt(
      REPAIR_KEY,
      {
        pieceKind: sources.pieceKind,
        author: sources.author,
        practice: sources.practice,
        title: piece.title,
        teaser: piece.teaser,
        body: piece.body,
        errors: errors.map((e) => `- '${e.quote.replace(/\s+/g, ' ')}': ${e.why}`).join('\n'),
        practiceFacts: sources.practiceFacts || '(none)',
        practiceOffers: sources.practiceOffers || '(none)',
        material: sources.material || '(none)',
        research: sources.research || '(none: the piece may state no figures and no scientific findings)',
        restrictions: sources.restrictions || '(none on record)',
      },
      { thinking: 'off', temperature: 0.3 },
    )
    await usage.record(response)
    const body = applyFixes(piece.body, readFixes(data), errors)
    if (body === null) {
      logger.warn({ kind: sources.pieceKind }, '[newsletter/check] the repair could not be applied to the piece')
      return null
    }
    const repaired = { ...piece, body }
    const again = await checkOnce(repaired, sources, usage)
    if (again.errors.length || again.problem) {
      logger.warn({ kind: sources.pieceKind, errors: again.errors }, '[newsletter/check] the repaired piece did not pass the check')
      return null
    }
    return repaired
  } catch (err) {
    logger.warn({ err }, '[newsletter/check] the repair could not be run')
    return null
  }
}

export interface WriteCheckedOptions {
  /**
   * Try a repair in place before the piece is written again, and once more on a second version that fails (see THE
   * REPAIR above). For pieces that are one text; the lists (tips, facts) take an item out instead.
   */
  repair?: boolean
}

/**
 * Write, check, and on a fail write once more and check again.
 *
 * `write(notes)` writes the piece from its brief; `notes` is '' for the first version and the errors of the first
 * version for the second. Returns the version to use and how the check went. A second version that fails is still
 * returned, marked as not passed: the caller holds or drops it.
 */
export async function writeChecked<T extends CheckablePiece>(
  write: (notes: string) => Promise<T>,
  sources: CheckSources,
  usage: UsageRecorder,
  opts: WriteCheckedOptions = {},
): Promise<{ piece: T; check: PieceCheck }> {
  const repair = !!opts.repair && (await repairOn())
  const first = await write('')
  const one = await checkOnce(first, sources, usage)
  if (!one.errors.length && !one.problem) return { piece: first, check: { passed: true, errors: [], attempts: 1 } }
  // One or two errors that sit in a sentence: that sentence is repaired and everything else stays.
  if (repair && !one.problem) {
    const mended = await repairChecked(first, one.errors, sources, usage)
    if (mended) return { piece: mended, check: { passed: true, errors: [], attempts: 1, repaired: one.errors } }
  }
  // A check that could not be run is run again on a second version only if it found something; otherwise once more on the same text.
  if (!one.errors.length) {
    const again = await checkOnce(first, sources, usage)
    return { piece: first, check: { passed: !again.errors.length && !again.problem, errors: again.errors, attempts: 1, ...(again.problem ? { problem: again.problem } : {}) } }
  }
  logger.warn({ kind: sources.pieceKind, errors: one.errors }, '[newsletter/check] first version turned down: writing again')
  const second = await write(checkNotes(one.errors))
  const two = await checkOnce(second, sources, usage)
  if (repair && two.errors.length && !two.problem) {
    const mended = await repairChecked(second, two.errors, sources, usage)
    if (mended) return { piece: mended, check: { passed: true, errors: [], attempts: 2, turnedDown: one.errors, repaired: two.errors } }
  }
  return { piece: second, check: { passed: !two.errors.length && !two.problem, errors: two.errors, attempts: 2, ...(two.problem ? { problem: two.problem } : {}), turnedDown: one.errors } }
}
