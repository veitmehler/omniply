/**
 * The "Did you know" facts and the trivia question, written FROM THE ISSUE'S RESEARCH (Veit, 2026-12-16:
 * "yes, write from facts").
 *
 * Until now both were written from the model's own knowledge, with nothing behind them: one trivia draft told
 * subscribers that a head tilted forward by 60 degrees loads the neck with 60 pounds. The letter and the second
 * piece each rest on a research step that returns up to six sourced facts and use two or three of them; the rest
 * were thrown away. They now become the quick facts and the trivia, which then go through the same check as the
 * letter (piece-check.ts). Where the research found nothing, or the check fails twice, the two sections are left
 * out with their reason on the Errors page: no fact rather than a doubtful one.
 *
 * On only where both prompt rows exist (nl_known_facts_system / nl_known_facts_user); otherwise the facts and the
 * trivia are written as before.
 */
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { sanitizeDashesText } from '../lib/text/dash-sanitizer'
import type { UsageRecorder, VoiceVars } from './article'
import { runNewsletterWriterJson } from './llm'
import { advertisingRules, checkOn, plainText, writeChecked, type PieceCheck } from './piece-check'

export const KNOWN_FACTS_SYSTEM_KEY = 'nl_known_facts_system'
export const KNOWN_FACTS_USER_KEY = 'nl_known_facts_user'

export const KNOWN_FACTS_SYSTEM_PROMPT = `You write two small sections of this week's email newsletter from {{practice}}, a business in the {{industry}} field, for these readers: {{who}}. The sections are 'Did You Know?' and the trivia question.

Everything you state comes from RESEARCH in the brief. You add no fact, figure or finding from your own knowledge.

DID YOU KNOW
- Up to four items, each built on one fact from RESEARCH, and each on a different fact. With fewer usable facts, write fewer items.
- Prefer facts that the pieces under ALREADY IN THIS ISSUE did not use. A fact they did use may appear only if you run out of others.
- Each item is at most 40 words, in everyday words a twelve-year-old would follow, and says the fact as RESEARCH states it: the same figure, the same strength, nothing rounded up.
- You may add what it means for the reader's day in a few plain words. Add no second fact and no promise of a result.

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

ALREADY IN THIS ISSUE (so that you do not repeat it):
{{alreadySaid}}
{{checkNotes}}
Write the two sections. Output STRICT JSON only, in the shape the system instructions define.`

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
}

export interface KnownFactsInput {
  topic: string
  research: string
  /** The letter and the second piece as the reader gets them (HTML or text). */
  alreadySaid: string[]
  practice: string
  spelling: string
}

/**
 * Write the quick facts and the trivia from the research. Throws when there is nothing to write them from, when
 * the writer gives no usable answer, or when both versions fail the check: the caller leaves the two sections out
 * and notes why.
 */
export async function generateKnownFacts(input: KnownFactsInput, voice: VoiceVars, usage: UsageRecorder): Promise<KnownFacts> {
  if (!input.research.trim()) throw new Error('the research of this issue found no fact that holds, so none is printed')
  const said = input.alreadySaid.map((t) => plainText(t)).filter(Boolean).join('\n\n').slice(0, 9000)
  const write = async (notes: string) => {
    const out = await runNewsletterWriterJson<{ facts?: unknown; trivia_question?: string; trivia_answer?: string }>(KNOWN_FACTS_SYSTEM_KEY, KNOWN_FACTS_USER_KEY, {
      practice: input.practice,
      industry: voice.industry,
      who: voice.targetAudience,
      spelling: input.spelling,
      topic: input.topic,
      research: input.research,
      alreadySaid: said || '(nothing yet)',
      checkNotes: notes,
    })
    await usage.record(out.response)
    const raw = Array.isArray(out.data.facts) ? out.data.facts.filter((f): f is string => typeof f === 'string' && !!f.trim()).slice(0, 4) : []
    const facts = await Promise.all(raw.map((f) => sanitizeDashesText(f.trim(), { surface: 'nl_facts' })))
    const question = out.data.trivia_question?.trim() ? await sanitizeDashesText(out.data.trivia_question.trim(), { surface: 'nl_trivia' }) : ''
    const answer = out.data.trivia_answer?.trim() ? await sanitizeDashesText(out.data.trivia_answer.trim(), { surface: 'nl_trivia' }) : ''
    // The shape the check reads: the facts as a list, then the question and its answer.
    const body = `<ul>${facts.map((f) => `<li>${f}</li>`).join('')}</ul>${question ? `<p>${question}</p><p>${answer}</p>` : ''}`
    return { title: '', teaser: '', body, facts, question, answer }
  }
  const result = (piece: Awaited<ReturnType<typeof write>>, check?: PieceCheck): KnownFacts => ({
    facts: piece.facts,
    triviaQuestion: piece.question && piece.answer ? piece.question : null,
    triviaAnswer: piece.question && piece.answer ? piece.answer : null,
    ...(check ? { check } : {}),
  })
  if (!(await checkOn())) return result(await write(''))
  const { piece, check } = await writeChecked(
    write,
    {
      pieceKind: "the 'Did You Know?' items and one trivia question with its answer, for the practice's email newsletter; each may state only what RESEARCH states, and nothing about the practice",
      author: 'the practice',
      practice: input.practice,
      practiceFacts: '',
      practiceOffers: '',
      material: '',
      voiceCard: '',
      signatureLine: '',
      research: input.research,
      restrictions: await advertisingRules(voice.industry),
    },
    usage,
  )
  if (!check.passed) {
    const why = check.problem ?? check.errors.map((e) => `'${e.quote.slice(0, 120)}': ${e.why}`).join(' | ').slice(0, 900)
    throw new Error(`did not pass the check after ${check.attempts} version${check.attempts === 1 ? '' : 's'}: ${why}`)
  }
  return result(piece, check)
}
