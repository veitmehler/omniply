/**
 * The four tips, written FROM THE ISSUE'S RESEARCH and checked (Veit, 2026-12-17: "4. yes").
 *
 * The tips were the last section a reader takes as advice that was still written from the model's own knowledge,
 * with nothing behind it and no check: one told the readers of a recovery center to "expect a pressure test" at a
 * first session, which nothing in the practice's notes says. They are now written like the 'Did You Know?' facts
 * (known-facts.ts): the writer gets the issue's research and the advertising rules, a tip states no figure or
 * finding the research does not hold and nothing about the practice, and the four go through the same check as
 * the letter (piece-check.ts). A tip the check still objects to in the second version is left out and the others
 * stay: a whole tip goes, no sentence is ever patched.
 *
 * A tip is advice, so it does not need a fact behind it: common sense passes (set a timer, put the phone in
 * another room). An issue whose research found nothing still gets its tips; they then state no fact at all.
 *
 * On only where both prompt rows exist (nl_known_tips_system / nl_known_tips_user); otherwise the tips are written
 * as before.
 */
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { sanitizeDashesText } from '../lib/text/dash-sanitizer'
import type { UsageRecorder, VoiceVars } from './article'
import { withoutObjected } from './known-facts'
import { runNewsletterWriterJson } from './llm'
import { advertisingRules, checkOn, plainText, writeChecked, type PieceCheck } from './piece-check'

export const KNOWN_TIPS_SYSTEM_KEY = 'nl_known_tips_system'
export const KNOWN_TIPS_USER_KEY = 'nl_known_tips_user'

export const KNOWN_TIPS_SYSTEM_PROMPT = `You write the 'Tips' section of this week's email newsletter from {{practice}}, a business in the {{industry}} field, for these readers: {{who}}.

THE TIPS
- Four tips on this week's topic. Each is one thing the reader can do today, at home or at work, with what they already have.
- Each tip is at most 25 words, in everyday words a twelve-year-old would follow, and specific: it says what to do, and when or where.
- A tip may rest on a fact from RESEARCH in the brief, or on plain common sense that nobody would look up. It states no figure, finding or effect on the body that RESEARCH does not contain. A number you simply choose as advice (two minutes, three times a day) is fine.
- A tip must be doable exactly as written, in the place and moment it names.
- Say nothing about the practice: not what it offers, not what happens at a visit or a session, not how a treatment is run or what it does. The tips are about the reader's own day.
- Promise no result. A tip says what to do, never what it will cure, fix, prevent or relieve. Follow the ADVERTISING RULES in the brief.
- Do not repeat what the pieces under ALREADY IN THIS ISSUE tell the reader to do. Four different tips, with different openings.
- If you cannot write four tips that keep these rules, write fewer.

VOICE
Write the way this practice talks: {{writingStyle}}

MECHANICS
- {{spelling}} English spelling. Inside the texts use single quotes where a quotation mark is needed, never double quotes. No em dashes or en dashes. No words in capitals.
- Name no studies, journals or institutions. No prices.

Output STRICT JSON only (no markdown fences, no commentary), with standard double quotes around every key and every value, in EXACTLY this shape:
{"tips": ["...", "...", "...", "..."]}`

export const KNOWN_TIPS_USER_PROMPT = `THIS WEEK'S TOPIC: {{topic}}
ANGLES: {{angles}}

RESEARCH (the only source for any fact, figure or finding you state):
{{research}}

ADVERTISING RULES (what this profession may not say in its marketing):
{{restrictions}}

ALREADY IN THIS ISSUE (so that you do not repeat it):
{{alreadySaid}}
{{checkNotes}}
Write the tips. Output STRICT JSON only, in the shape the system instructions define.`

/** Both prompt rows exist and are active: the tips are written from the research and checked. */
export async function knownTipsOn(userId?: string | null): Promise<boolean> {
  const [sys, usr] = await Promise.all([
    resolvePromptByKey(KNOWN_TIPS_SYSTEM_KEY, { userId: userId ?? undefined }).catch(() => null),
    resolvePromptByKey(KNOWN_TIPS_USER_KEY, { userId: userId ?? undefined }).catch(() => null),
  ])
  return !!sys?.isActive && !!usr?.isActive
}

export interface KnownTips {
  tips: string[]
  check?: PieceCheck
}

export interface KnownTipsInput {
  topic: string
  /** The topic's angles, as the calendar holds them. */
  angles: string[]
  /** The issue's research as bare facts; '' where it found none. */
  research: string
  /** What the reader already gets in this issue: the two pieces (HTML or text) and the quick facts. */
  alreadySaid: string[]
  practice: string
  spelling: string
}

export const NO_RESEARCH = '(The research for this issue found no fact. Write common-sense tips only, and state no figure and no finding.)'

/**
 * Write the tips from the research. Throws when the writer gives no usable answer, when the check could not be
 * run, or when nothing is left after the tips the check objected to are taken out: the caller leaves the section
 * out and notes why.
 */
export async function generateKnownTips(input: KnownTipsInput, voice: VoiceVars, usage: UsageRecorder): Promise<KnownTips> {
  const said = input.alreadySaid.map((t) => plainText(t)).filter(Boolean).join('\n\n').slice(0, 9000)
  const rules = await advertisingRules(voice.industry)
  const write = async (notes: string) => {
    const out = await runNewsletterWriterJson<{ tips?: unknown }>(KNOWN_TIPS_SYSTEM_KEY, KNOWN_TIPS_USER_KEY, {
      practice: input.practice,
      industry: voice.industry,
      who: voice.targetAudience,
      writingStyle: voice.writingStyle,
      spelling: input.spelling,
      topic: input.topic,
      angles: input.angles.map((a) => a?.trim()).filter(Boolean).join(' | ') || '(none given)',
      research: input.research.trim() || NO_RESEARCH,
      alreadySaid: said || '(nothing yet)',
      restrictions: rules || '(none on record)',
      checkNotes: notes,
    })
    await usage.record(out.response)
    const raw = Array.isArray(out.data.tips) ? out.data.tips.filter((t): t is string => typeof t === 'string' && !!t.trim()).slice(0, 4) : []
    if (!raw.length) throw new Error('the writer gave no tips')
    const tips = await Promise.all(raw.map((t) => sanitizeDashesText(t.trim(), { surface: 'nl_tips' })))
    // The shape the check reads: the tips as a list.
    return { title: '', teaser: '', body: `<ul>${tips.map((t) => `<li>${t}</li>`).join('')}</ul>`, tips }
  }
  if (!(await checkOn())) return { tips: (await write('')).tips }
  const { piece, check } = await writeChecked(
    write,
    {
      pieceKind:
        "the short 'Tips' list of the practice's email newsletter: up to four things the reader can do today. A tip may rest on RESEARCH or on plain common sense; it may state nothing about the practice, and no figure or finding that RESEARCH does not contain",
      author: 'the practice',
      practice: input.practice,
      practiceFacts: '',
      practiceOffers: '',
      material: '',
      voiceCard: '',
      signatureLine: '',
      research: input.research,
      restrictions: rules,
    },
    usage,
  )
  if (check.passed) return { tips: piece.tips, check }
  const why = check.problem ?? check.errors.map((e) => `'${e.quote.slice(0, 120)}': ${e.why}`).join(' | ').slice(0, 900)
  const failed = `did not pass the check after ${check.attempts} version${check.attempts === 1 ? '' : 's'}: ${why}`
  // A check that could not be run has cleared nothing.
  if (check.problem) throw new Error(failed)
  const left = withoutObjected(piece.tips, '', '', check.errors).facts
  if (!left.length) throw new Error(failed)
  return { tips: left, check }
}
