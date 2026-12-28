/**
 * The "Did you know" facts and the trivia question, written FROM THE ISSUE'S RESEARCH (Veit, 2026-12-16:
 * "yes, write from facts").
 *
 * Until now both were written from the model's own knowledge, with nothing behind them: one trivia draft told
 * subscribers that a head tilted forward by 60 degrees loads the neck with 60 pounds. The letter and the second
 * piece each rest on a research step that returns up to six sourced facts and use two or three of them; the rest
 * were thrown away. They now become the quick facts and the trivia, which then go through the same check as the
 * letter (piece-check.ts). An item the check still objects to in the second version is left out, and the items
 * it found nothing wrong with stay: a whole item goes, no sentence is ever patched.
 *
 * The section shows FOUR facts (Veit, 2026-12-17: "we should always have 4 facts to show ... whatever that
 * requires"). So an item the check took out is replaced: the writer is asked for as many new items as are missing,
 * from facts the issue has not used, and those go through the check as well, up to twice. Where the issue's
 * research holds too few facts for that, the topic is searched once more for facts it has not returned yet. What
 * never happens is a fact printed without the check: where four cannot be reached even so, the section shows the
 * ones that passed and the Errors page says why.
 *
 * On only where both prompt rows exist (nl_known_facts_system / nl_known_facts_user); otherwise the facts and the
 * trivia are written as before.
 */
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { sanitizeDashesText } from '../lib/text/dash-sanitizer'
import { logger } from '../lib/logger'
import type { UsageRecorder, VoiceVars } from './article'
import { runNewsletterWriterJson } from './llm'
import { advertisingRules, checkNotes, checkOn, checkOnce, errorsInWords, plainText, writeChecked, type CheckError, type CheckSources, type PieceCheck } from './piece-check'
import { researchNobodyTells, tells, triviaFact, withoutSpoilers } from './trivia-guard'

export const KNOWN_FACTS_SYSTEM_KEY = 'nl_known_facts_system'
export const KNOWN_FACTS_USER_KEY = 'nl_known_facts_user'

/** The 'Did You Know?' section shows this many facts. */
export const FACTS_WANTED = 4
/** How often the writer is asked for replacements for items the check took out. */
export const MAX_TOP_UPS = 2

export const TASK_BOTH = 'Write the two sections.'
/** The brief for replacements: `n` more items and no trivia. Pure. */
export const topUpTask = (n: number): string =>
  `Write ${n} more 'Did You Know?' item${n === 1 ? '' : 's'} and nothing else. ${n === 1 ? 'It rests' : 'Each rests'} on a fact from RESEARCH that nothing under ALREADY IN THIS ISSUE uses. Leave trivia_question and trivia_answer empty.`

/** The brief for a new trivia alone, when the first one's fact already stands elsewhere in the issue. */
export const TASK_TRIVIA_AGAIN = "Write only the trivia question and its answer, on a fact from RESEARCH that nothing under ALREADY IN THIS ISSUE states. Return \"facts\" as an empty list."

export const KNOWN_FACTS_SYSTEM_PROMPT = `You write two small sections of this week's email newsletter from {{practice}}, a business in the {{industry}} field, for these readers: {{who}}. The sections are 'Did You Know?' and the trivia question.

Everything you state comes from RESEARCH in the brief. You add no fact, figure or finding from your own knowledge.

DID YOU KNOW
- Four items, each built on one fact from RESEARCH, and each on a different fact. Write fewer only when RESEARCH holds fewer than four facts you can use under these rules.
- The brief may ask for a different number of items, or for items without the trivia. Then write exactly what it asks for.
- RESEARCH may come in two parts. Build the items and the trivia on the facts ON THIS WEEK'S TOPIC. Take a fact from the second part only when the first part has no usable fact left.
- Prefer facts that the pieces under ALREADY IN THIS ISSUE did not use. A fact they did use may appear only if you run out of others.
- Each item is at most 40 words, in everyday words a twelve-year-old would follow, and says the fact as RESEARCH states it: the same figure, the same strength, nothing rounded up.
- You may add what it means for the reader's day in a few plain words. Add no second fact and no promise of a result.
- Leave out any fact that cannot be told without breaking the ADVERTISING RULES in the brief: a fact about what a treatment does for the body is the usual case. Leave out as well any fact about how a treatment is run or at which setting: it may not hold for this practice's version. Use another fact instead, or write fewer items.

TRIVIA
- One question and its answer, built on one fact from RESEARCH. The question makes the reader guess; the answer gives the fact as RESEARCH states it and one plain sentence on why it matters.
- The answer is at most 60 words and does not mention this newsletter.

MECHANICS
- {{spelling}} English spelling. Inside the texts use single quotes where a quotation mark is needed, never double quotes. No em dashes or en dashes. No words in capitals.
- Name no studies, journals or institutions. No prices.

Output STRICT JSON only (no markdown fences, no commentary), with standard double quotes around every key and every value, in EXACTLY this shape:
{"facts": ["...", "..."], "trivia_question": "...", "trivia_answer": "..."}`

export const KNOWN_FACTS_USER_PROMPT = `THIS WEEK'S TOPIC: {{topic}}

RESEARCH (the only source for everything you state):
{{research}}

ADVERTISING RULES (what this profession may not say in its marketing):
{{restrictions}}

ALREADY IN THIS ISSUE (so that you do not repeat it):
{{alreadySaid}}
{{checkNotes}}
{{task}} Output STRICT JSON only, in the shape the system instructions define.`

/** Both prompt rows exist and are active: the quick facts and the trivia are written from the research. */
export async function knownFactsOn(userId?: string | null): Promise<boolean> {
  const [sys, usr] = await Promise.all([
    resolvePromptByKey(KNOWN_FACTS_SYSTEM_KEY, { userId: userId ?? undefined }).catch(() => null),
    resolvePromptByKey(KNOWN_FACTS_USER_KEY, { userId: userId ?? undefined }).catch(() => null),
  ])
  return !!sys?.isActive && !!usr?.isActive
}

/** The research of the issue's pieces as one list, each fact once. Pure. */
export function pooledFacts(...research: Array<string | null | undefined>): string {
  const seen = new Set<string>()
  const out: string[] = []
  for (const block of research) {
    for (const line of String(block ?? '').split(/\r?\n/)) {
      const fact = line.replace(/^\s*[-*]\s*/, '').trim()
      const key = fact.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
      if (!fact || fact.startsWith('(') || seen.has(key)) continue
      seen.add(key)
      out.push(`- ${fact}`)
    }
  }
  return out.join('\n')
}

export interface KnownFacts {
  facts: string[]
  triviaQuestion: string | null
  triviaAnswer: string | null
  check?: PieceCheck
  /** Set when fewer than four facts could be shown: why, in one line for the Errors page. */
  short?: string
}

export interface KnownFactsInput {
  topic: string
  research: string
  /** The letter and the second piece as the reader gets them (HTML or text). */
  alreadySaid: string[]
  practice: string
  spelling: string
  /** The research of the issue's second article, as bare facts: used only when the facts on the newsletter's topic run out. */
  fallbackResearch?: string
  /**
   * Searches the issue's topic once more for facts beyond the ones given, and returns them as bare facts ('' when
   * it found none). Called at most once, and only when the issue's research is too thin for four facts.
   */
  moreResearch?: (alreadyHave: string) => Promise<string>
  /**
   * Other texts of the issue that stay as they are (teasers; on a regeneration, the facts and tips the issue
   * holds). Like the letter and the second piece, none of them may state the fact the trivia asks for
   * (trivia-guard.ts).
   */
  mustNotTell?: string[]
}

export const ON_TOPIC = "ON THIS WEEK'S TOPIC (build on these):"
export const OFF_TOPIC = "ON THE SECOND ARTICLE'S SUBJECT (only when the facts above run out):"

/**
 * The research as the writer and the check get it: the facts on the newsletter's topic, and under their own
 * heading the second article's facts that are not among them. One plain list where there is only one kind. Pure.
 */
export function researchInParts(onTopic: string, other: string | null | undefined): string {
  const main = pooledFacts(onTopic)
  const rest = pooledFacts(main, other).split('\n').slice(main ? countFacts(main) : 0).join('\n').trim()
  if (!main) return rest
  return rest ? `${ON_TOPIC}\n${main}\n\n${OFF_TOPIC}\n${rest}` : main
}

/** How many facts a block of research holds. Pure. */
export const countFacts = (research: string): number => research.split(/\r?\n/).filter((line) => /^\s*[-*]\s*\S/.test(line)).length

/**
 * The facts a section shows after a regeneration: the new ones first, then the ones the client already had, each
 * once, up to four. A regeneration never leaves the client with fewer facts than before. Pure.
 */
export function fillFacts(fresh: string[], old: string[], wanted = FACTS_WANTED): string[] {
  const out: string[] = []
  for (const fact of [...fresh, ...old]) {
    if (out.length >= wanted) break
    if (fact?.trim() && !out.some((o) => sameFact(o, fact))) out.push(fact)
  }
  return out
}

/**
 * Two items that tell the same fact: the same words, one inside the other, or three quarters of the shorter one's
 * words in the longer. A replacement once came back as a fact the section already had with one sentence added, and the
 * section showed it twice. Pure.
 */
export function sameFact(a: string, b: string): boolean {
  const plain = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const [x, y] = [plain(a), plain(b)]
  if (!x || !y) return false
  if (x === y || x.includes(y) || y.includes(x)) return true
  // Words by their first five letters, so that 'injure' and 'injuries' count as one.
  const words = (t: string) => new Set(t.split(' ').filter((w) => w.length >= 4).map((w) => w.slice(0, 5)))
  const [small, large] = [words(x), words(y)].sort((p, q) => p.size - q.size)
  if (small.size < 4) return false
  let shared = 0
  for (const w of small) if (large.has(w)) shared++
  return shared / small.size >= 0.75
}

const loose = (t: string): string => t.toLowerCase().replace(/[‘’`´]/g, "'").replace(/\s+/g, ' ').trim()

/**
 * What is left of the two sections once every item the check objected to is taken out: a fact that carries one
 * of the quoted passages goes, and so does the trivia when the passage stands in its question or its answer. Pure.
 */
export function withoutObjected(facts: string[], question: string, answer: string, errors: CheckError[]): { facts: string[]; question: string; answer: string } {
  const quotes = errors.map((e) => loose(e.quote).replace(/[.…,;:!?]+$/, '')).filter((q) => q.length >= 3)
  const hit = (text: string) => quotes.some((q) => loose(text).includes(q) || q.includes(loose(text).replace(/[.…,;:!?]+$/, '')))
  const triviaHit = !!question && (hit(question) || hit(answer))
  return { facts: facts.filter((f) => !hit(f)), question: triviaHit ? '' : question, answer: triviaHit ? '' : answer }
}

/**
 * Write the quick facts and the trivia from the research, and bring the facts to four. Throws when there is nothing
 * to write them from, when the writer gives no usable answer, when the check could not be run, or when nothing is
 * left after the items the check objected to are taken out: the caller leaves the sections out and notes why.
 */
export async function generateKnownFacts(input: KnownFactsInput, voice: VoiceVars, usage: UsageRecorder): Promise<KnownFacts> {
  // The facts on the newsletter's topic; a second search adds to these. `research` is what the writer and the check read.
  let onTopic = input.research.trim()
  let research = researchInParts(onTopic, input.fallbackResearch)
  let searchedAgain = false
  /** One more search of the topic, for facts the issue does not have yet. Never throws. */
  const searchAgain = async (): Promise<void> => {
    if (searchedAgain || !input.moreResearch) return
    searchedAgain = true
    try {
      onTopic = pooledFacts(onTopic, await input.moreResearch(onTopic))
      research = researchInParts(onTopic, input.fallbackResearch)
    } catch (err) {
      logger.warn({ err, topic: input.topic }, '[newsletter/known-facts] the second search for facts failed')
    }
  }
  // Four facts and a trivia question need five facts to rest on.
  if (countFacts(research) < FACTS_WANTED + 1) await searchAgain()
  if (!research.trim()) throw new Error('the research of this issue found no fact that holds, so none is printed')

  const rules = await advertisingRules(voice.industry)
  const saidByPieces = input.alreadySaid.map((t) => plainText(t)).filter(Boolean)
  const write = async (notes: string, task = TASK_BOTH, alsoSaid: string[] = [], from: string = research) => {
    const out = await runNewsletterWriterJson<{ facts?: unknown; trivia_question?: string; trivia_answer?: string }>(KNOWN_FACTS_SYSTEM_KEY, KNOWN_FACTS_USER_KEY, {
      practice: input.practice,
      industry: voice.industry,
      who: voice.targetAudience,
      spelling: input.spelling,
      topic: input.topic,
      research: from,
      alreadySaid: [...saidByPieces, ...alsoSaid].filter(Boolean).join('\n\n').slice(0, 9000) || '(nothing yet)',
      restrictions: rules || '(none on record)',
      checkNotes: notes,
      task,
    })
    await usage.record(out.response)
    const raw = Array.isArray(out.data.facts) ? out.data.facts.filter((f): f is string => typeof f === 'string' && !!f.trim()).slice(0, FACTS_WANTED) : []
    const facts = await Promise.all(raw.map((f) => sanitizeDashesText(f.trim(), { surface: 'nl_facts' })))
    const question = out.data.trivia_question?.trim() ? await sanitizeDashesText(out.data.trivia_question.trim(), { surface: 'nl_trivia' }) : ''
    const answer = out.data.trivia_answer?.trim() ? await sanitizeDashesText(out.data.trivia_answer.trim(), { surface: 'nl_trivia' }) : ''
    return { title: '', teaser: '', body: asList(facts, question, answer), facts, question, answer }
  }
  const result = (facts: string[], question: string, answer: string, check?: PieceCheck, short?: string): KnownFacts => ({
    facts,
    triviaQuestion: question && answer ? question : null,
    triviaAnswer: question && answer ? answer : null,
    ...(check ? { check } : {}),
    ...(short ? { short } : {}),
  })
  if (!(await checkOn())) {
    const piece = await write('')
    // Without the check the guard still holds: no item states the trivia's fact, and a trivia the issue already
    // gives away is left out (trivia-guard.ts).
    const fact = piece.question && piece.answer ? triviaFact(research, piece.answer) : null
    const given = !!fact && [...saidByPieces, ...(input.mustNotTell ?? []).map((t) => plainText(t))].some((t) => tells(t, fact))
    return given ? result(piece.facts, '', '') : result(withoutSpoilers(piece.facts, fact).kept, piece.question, piece.answer)
  }
  const sources = (): CheckSources => ({
    pieceKind: "the 'Did You Know?' items and one trivia question with its answer, for the practice's email newsletter; each may state only what RESEARCH states, and nothing about the practice",
    author: 'the practice',
    practice: input.practice,
    practiceFacts: '',
    practiceOffers: '',
    material: '',
    voiceCard: '',
    signatureLine: '',
    research,
    restrictions: rules,
  })
  const { piece, check } = await writeChecked((notes) => write(notes), sources(), usage)
  const why = check.problem ?? check.errors.map((e) => `'${e.quote.slice(0, 120)}': ${e.why}`).join(' | ').slice(0, 900)
  const failed = `did not pass the check after ${check.attempts} version${check.attempts === 1 ? '' : 's'}: ${why}`
  // A check that could not be run has cleared nothing.
  if (!check.passed && check.problem) throw new Error(failed)
  const passed = check.passed ? { facts: piece.facts, question: piece.question, answer: piece.answer } : withoutObjected(piece.facts, piece.question, piece.answer, check.errors)
  // No fact twice, also where the writer told one in two items.
  const kept = { ...passed, facts: fillFacts(passed.facts, []) }
  const turnedDown: CheckError[] = [...(check.turnedDown ?? []), ...(check.passed ? [] : check.errors)]

  // Nothing in the issue gives the trivia away (trivia-guard.ts). Where the letter, the second piece or another
  // text that stays already states the trivia's fact, the trivia is written once more on a fact nobody states,
  // and left out if that does not work either.
  const others = [...saidByPieces, ...(input.mustNotTell ?? []).map((t) => plainText(t)).filter(Boolean)]
  let secret = kept.question && kept.answer ? triviaFact(research, kept.answer) : null
  if (secret && others.some((t) => tells(t, secret!))) {
    logger.info({ topic: input.topic, fact: secret.slice(0, 160) }, '[newsletter/known-facts] the trivia\'s fact already stands in the issue: one new trivia')
    kept.question = ''
    kept.answer = ''
    secret = null
    const free = researchNobodyTells(research, others, kept.facts)
    if (countFacts(free) > 0) {
      try {
        const again = await write(checkNotes(turnedDown), TASK_TRIVIA_AGAIN, kept.facts, free)
        const candidate = again.question && again.answer ? triviaFact(free, again.answer) : null
        if (candidate && !others.some((t) => tells(t, candidate))) {
          const verdict = await checkOnce({ title: '', teaser: '', body: asList([], again.question, again.answer) }, sources(), usage)
          if (!verdict.problem && !verdict.errors.length) {
            kept.question = again.question
            kept.answer = again.answer
            secret = candidate
          } else turnedDown.push(...verdict.errors)
        }
      } catch (err) {
        logger.warn({ err, topic: input.topic }, '[newsletter/known-facts] the writer gave no second trivia')
      }
    }
  }
  // A 'Did You Know?' item that states the trivia's fact goes; the top-ups below fill its place from other facts.
  const spoilers = withoutSpoilers(kept.facts, secret)
  if (spoilers.out.length) logger.info({ topic: input.topic, items: spoilers.out.length }, '[newsletter/known-facts] an item that gave the trivia away was taken out')
  kept.facts = spoilers.kept
  const withoutSecret = (): string => (secret ? researchNobodyTells(research, [], [secret]) : research)

  // Replacements for what is missing, each through the check, until there are four.
  let facts = kept.facts
  let rounds = 0
  while (facts.length < FACTS_WANTED && rounds < MAX_TOP_UPS) {
    rounds++
    // The first try uses the facts the issue has; before the second, the topic is searched once more.
    if (rounds === 2) await searchAgain()
    const need = FACTS_WANTED - facts.length
    let more: Awaited<ReturnType<typeof write>>
    try {
      more = await write(checkNotes(turnedDown), topUpTask(need), [...facts, kept.question, kept.answer], withoutSecret())
    } catch (err) {
      logger.warn({ err, topic: input.topic }, '[newsletter/known-facts] the writer gave no replacement facts')
      break
    }
    const fresh = withoutSpoilers(fillFacts(facts, more.facts, FACTS_WANTED).slice(facts.length), secret).kept
    if (!fresh.length) continue
    const verdict = await checkOnce({ title: '', teaser: '', body: asList(fresh, '', '') }, sources(), usage)
    if (verdict.problem) break
    facts = [...facts, ...withoutObjected(fresh, '', '', verdict.errors).facts]
    turnedDown.push(...verdict.errors)
  }
  if (!facts.length && !kept.question) throw new Error(failed)
  const short =
    facts.length < FACTS_WANTED
      ? `${facts.length} of ${FACTS_WANTED} facts passed the check after ${rounds} round${rounds === 1 ? '' : 's'} of replacements${searchedAgain ? ' and a second search' : ''}${turnedDown.length ? `: ${errorsInWords(turnedDown.slice(-6))}` : ''}`
      : undefined
  return result(facts, kept.question, kept.answer, check, short)
}

/** The shape the check reads: the facts as a list, then the question and its answer. Pure. */
function asList(facts: string[], question: string, answer: string): string {
  return `<ul>${facts.map((f) => `<li>${f}</li>`).join('')}</ul>${question ? `<p>${question}</p><p>${answer}</p>` : ''}`
}
