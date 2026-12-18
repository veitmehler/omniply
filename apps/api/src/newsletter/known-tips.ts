/**
 * The four tips, written FROM THE ISSUE'S RESEARCH and checked (Veit, 2026-12-17: "4. yes").
 *
 * The tips were the last section a reader takes as advice that was still written from the model's own knowledge,
 * with nothing behind it and no check: one told the readers of a recovery center to "expect a pressure test" at a
 * first session, which nothing in the practice's notes says. They are now written like the 'Did You Know?' facts
 * (known-facts.ts): the writer gets research and the advertising rules, a tip states no figure or finding the
 * research does not hold, and the four go through the same check as the letter (piece-check.ts). A tip the check
 * still objects to in the second version is left out and the others stay: a whole tip goes, no sentence is ever
 * patched.
 *
 * The tips are on the NEWSLETTER'S OWN TOPIC (Veit, 2026-12-17: "they should generally relate to the topic at
 * hand, not the article topic, but the actual newsletter topic"). A first version drew on the research of both
 * pieces and forbade every word about the practice: on an issue about one of the practice's services the tips
 * then wandered off to the second article's subject (an issue on strength training with cuffs got tips on
 * walking breaks). So the writer now gets the research of the letter only, which is written on the newsletter's
 * topic, and the practice's own notes on what it offers, the same ones the letter is given: a tip may say about a
 * visit or a session what those notes say, and nothing else.
 *
 * A tip NEVER SELLS (Veit, 2026-12-18: "no selling in tips"). With the practice's notes in hand, the writer of a
 * first production issue closed the list with "Call 507-483-5331 or book online if stiffness lingers... Ask for the
 * free 10-minute posture screen". Three things keep that out: the brief forbids it, the notes reach this writer
 * without any sentence that carries a phone number, a web address or an e-mail address (what it never reads, it
 * cannot print), and a tip that carries one anyway is left out in code. "Free" is taken out of the notes for every
 * writer (practice-services.ts).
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
- Four tips, all of them on THIS WEEK'S TOPIC in the brief. A reader who saw only the four tips could name the topic. A tip on general health that would fit any week does not belong here.
- Each tip is one thing the reader can do: today, or before, during or after the thing the topic is about. It is at most 25 words, in everyday words a twelve-year-old would follow, and specific: it says what to do, and when or where.
- Prefer tips that rest on a fact from RESEARCH in the brief. Plain common sense that nobody would look up is fine too. A tip states no figure, finding or effect on the body that RESEARCH does not contain. A number you simply choose as advice (two minutes, three times a day) is fine.
- A tip must be doable exactly as written, in the place and moment it names.
- Where the topic is something the practice offers, the tips help the reader get ready for it, get more out of it, or carry it into the days in between. What a visit or a session involves, what to wear or bring, and what happens there come only from WHAT THE PRACTICE OFFERS in the brief, in the words of those notes. Where the notes are silent, the tip is silent too: nothing about a visit, a session, equipment or settings comes from RESEARCH or from your own knowledge.
- Promise no result. A tip says what to do, never what it will cure, fix, prevent or relieve. Follow the ADVERTISING RULES in the brief.
- A tip never sells. It is something the reader does on their own. It does not tell the reader to call, book, schedule, come in, or ask the practice for a service, a screening or an offer, and it names no phone number, no web address and no offer. Other sections of this newsletter invite the reader in; the tips do not.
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

WHAT THE PRACTICE OFFERS (its own notes, and the only source for anything about a visit or a session):
{{practiceOffers}}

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
  /** The research on the newsletter's own topic (the letter's), as bare facts; '' where it found none. */
  research: string
  /** What the practice offers and how a visit goes, in its own notes without anything about money; '' where it has none. */
  practiceOffers: string
  /** What the reader already gets in this issue on its topic: the letter (HTML or text) and the quick facts. */
  alreadySaid: string[]
  practice: string
  spelling: string
}

/** A phone number (nine digits or more in one run of digits, spaces, dots, dashes and brackets), a web address or an e-mail address. */
export function carriesContact(text: string): boolean {
  if (/\bhttps?:\/\/\S+|\bwww\.\S+|[\w.+-]+@[\w-]+\.[a-z]{2,}|\b[\w-]+\.(?:com|org|net|io|co|health|clinic|care)\b/i.test(text)) return true
  for (const m of text.matchAll(/\+?\(?\d[\d\s().-]{7,}\d/g)) if (m[0].replace(/\D/g, '').length >= 9) return true
  return false
}

/** The practice's notes without the sentences that say how to reach or book it: the tips writer has no use for them. Pure. */
export function withoutContact(notes: string): string {
  return String(notes ?? '')
    .split(/\r?\n/)
    .map((line) => {
      if (!carriesContact(line)) return line
      const bullet = (line.match(/^\s*(?:[-*•]|\d+[.)])\s+/) ?? [''])[0]
      const sentences = line.slice(bullet.length).split(/(?<=[.!?])\s+/).filter((sentence) => !carriesContact(sentence))
      const kept = sentences.join(' ').trim()
      // What is left of such a line must still say something: "Questions?" alone does not, and neither does a
      // question of the practice's own list whose answer was the phone number ("How can I schedule an appointment?").
      const onlyQuestions = sentences.every((sentence) => /\?\s*$/.test(sentence))
      return kept.split(/\s+/).length >= 4 && !onlyQuestions ? `${bullet}${kept}` : null
    })
    .filter((line): line is string => line !== null)
    .join('\n')
    .trim()
}

export const NO_NOTES = '(no notes on record: say nothing about a visit, a session or a service)'
export const NO_RESEARCH = '(The research for this issue found no fact. Write common-sense tips only, and state no figure and no finding.)'

/**
 * Write the tips from the research. Throws when the writer gives no usable answer, when the check could not be
 * run, or when nothing is left after the tips the check objected to are taken out: the caller leaves the section
 * out and notes why.
 */
export async function generateKnownTips(input: KnownTipsInput, voice: VoiceVars, usage: UsageRecorder): Promise<KnownTips> {
  const said = input.alreadySaid.map((t) => plainText(t)).filter(Boolean).join('\n\n').slice(0, 9000)
  const rules = await advertisingRules(voice.industry)
  const practiceOffers = withoutContact(input.practiceOffers)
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
      practiceOffers: practiceOffers || NO_NOTES,
      alreadySaid: said || '(nothing yet)',
      restrictions: rules || '(none on record)',
      checkNotes: notes,
    })
    await usage.record(out.response)
    const raw = Array.isArray(out.data.tips) ? out.data.tips.filter((t): t is string => typeof t === 'string' && !!t.trim()).slice(0, 4) : []
    if (!raw.length) throw new Error('the writer gave no tips')
    // A tip that names a phone number or an address is an advertisement, whatever else it says: it is left out.
    const own = raw.filter((t) => !carriesContact(t))
    if (!own.length) throw new Error('the writer gave no tip without a phone number or an address')
    const tips = await Promise.all(own.map((t) => sanitizeDashesText(t.trim(), { surface: 'nl_tips' })))
    // The shape the check reads: the tips as a list.
    return { title: '', teaser: '', body: `<ul>${tips.map((t) => `<li>${t}</li>`).join('')}</ul>`, tips }
  }
  if (!(await checkOn())) return { tips: (await write('')).tips }
  const { piece, check } = await writeChecked(
    write,
    {
      // The check reads the list on its own, so it is told the week's topic: without it, it took every tip that
      // speaks from inside the topic ("on the road home", "while you unpack") for something nobody had introduced,
      // and an issue on coming back from a trip was left with one tip (staging, 2026-12-18).
      pieceKind: `the short 'Tips' list of the practice's email newsletter: up to four things the reader can do, on this week's topic. The reader knows that topic from the rest of the issue: '${input.topic.replace(/\s+/g, ' ').trim()}'. A tip may speak from inside it without introducing it (the trip, the session, the season the topic names). A tip may rest on RESEARCH or on plain common sense; about a visit or a session it may say only what WHAT THE PRACTICE OFFERS says; it may state no figure or finding that RESEARCH does not contain`,
      author: 'the practice',
      practice: input.practice,
      practiceFacts: '',
      practiceOffers,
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
