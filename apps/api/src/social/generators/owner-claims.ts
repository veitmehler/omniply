/**
 * The check of a story arc against what the owner has told us (Veit, 2026-12-27: "we should not invent stories").
 *
 * A story post is written in the owner's first person from two sources: the owner's article and the owner's own
 * moments (the story bank and the interview pools). The writer is told never to invent beyond them, and every
 * number is checked in code (beat-figure-gate.ts). Nothing checked a sentence that says something about the owner
 * without a number: on the staging test of 2026-12-27 a hook slide read "It nearly cost me my practice", where the
 * owner's own account says revenue dipped for two months and came back double.
 *
 * How it goes (story-arc.ts):
 *  - ONE call reads all posts and slides of the arc against the owner's moments and the article, and names what
 *    neither holds, with the exact words.
 *  - An arc with a fault is written once more with the faults named.
 *  - What is still there after that is taken out, sentence by sentence. No model does that, so it cannot fail.
 *  - Where the check cannot be run, the arc stays as it was written: a check that did not run has found nothing.
 *
 * What stays allowed, by the compliance frame of 2026-09-03: the owner's opinions and advice, what the article
 * says, general observations, and an openly generic scene ("someone spends Saturday raking leaves").
 *
 * Off with STORY_OWNER_CHECK=off.
 */
import { getLLMAdapter } from '../../article-pipeline/llm/factory'
import type { LLMResponse } from '../../article-pipeline/llm/adapter'
import { cleanAndParseJSON } from '../../article-pipeline/output-cleaner'
import { logger } from '../../lib/logger'

export const OWNER_CLAIM_MODEL = process.env.STORY_OWNER_CHECK_MODEL || 'gemini-3.5-flash'

export const OWNER_CLAIM_SYSTEM =
  "You are the fact checker of a business's social media posts. You compare what a post says about its author with what the author has told us. You report only what you can quote from the post. You answer in JSON only."

export const OWNER_CLAIM_PROMPT = `The posts below are written in the first person, in the voice of the owner of a business in the {{industry}} field. A ghostwriter wrote them from two sources: the owner's own article, and the owner's own moments (what the owner has told us about their life and their business). The ghostwriter may not add anything about the owner that these two sources do not hold.

THE OWNER'S OWN MOMENTS (all we know about the owner's life and business):
{{ownerMaterial}}

THE OWNER'S ARTICLE ("{{articleTitle}}"):
{{articleMaterial}}

Report every sentence in a post or on a slide that states one of these, where NEITHER source holds it:
- "event": a specific thing the owner did, saw, decided, bought, said or was told, or a specific moment in the business (a particular day, year, visit, colleague or conversation).
- "result": a specific outcome for the owner or the business (money, growth, losses, numbers of clients, how close something came to failing).
- "stretched": a real moment told bigger or more exactly than the owner told it (a dip in revenue becomes "it nearly cost me my business"; "for a while" becomes "for years").
- "patient": a specific patient, client or customer presented as a real case.

NOT a fault, never report:
- what the article says, also where the owner refers to it as "my article" or "what I wrote";
- the owner's opinions, advice, beliefs and predictions;
- a general observation with no particular event ("many people who hurt their backs are fit", "I see this every winter");
- an openly generic scene ("someone spends Saturday raking leaves", "picture a parent waiting up for a text");
- a real moment told faithfully in other words, or with less detail than the owner gave;
- the lines that point at the next post ("Tonight: ...", "Tomorrow morning: ...") and an invitation to comment or read.

For every fault give the exact words that carry it ("quote", copied letter for letter from the post or slide, one sentence at most), its kind, and one short sentence saying what the sources do not hold ("why"). A post without a fault gets an empty list. Do not report style, tone, grammar or taste.

{{posts}}

Output STRICT JSON only (no markdown fences, no commentary), one entry per post in the order above, in exactly this shape:
{"posts": [{"n": 1, "faults": [{"kind": "event" | "result" | "stretched" | "patient", "quote": "exact words from the post or slide", "why": "one short sentence"}]}]}`

export type OwnerClaimKind = 'event' | 'result' | 'stretched' | 'patient'
const KINDS: OwnerClaimKind[] = ['event', 'result', 'stretched', 'patient']

export interface OwnerClaimFault {
  kind: OwnerClaimKind
  quote: string
  why: string
}

/** The part of a story beat the check reads and repairs. */
export interface ClaimBeat {
  postText: string
  slides: string[]
}

/** How much of the article the check is shown; the arc's writer saw at most 24,000 characters of it. */
const ARTICLE_CHARS = 24_000
const NOTHING_KNOWN = "(none: we know nothing about the owner's life or business, so the posts may not tell anything specific about either)"

const loose = (s: string): string =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[‘’`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
const core = (q: string): string => loose(q).replace(/^["'.\s]+|["'.!?\s]+$/g, '')

export function ownerClaimCheckOn(): boolean {
  return (process.env.STORY_OWNER_CHECK ?? '').trim().toLowerCase() !== 'off'
}

/** The posts as the check reads them. Pure. */
export function ownerClaimBlock(beats: ClaimBeat[]): string {
  return beats
    .map((b, i) => `POST ${i + 1}\nPost text:\n${b.postText}\nSlides:\n${b.slides.map((s, j) => `[${j + 1}] ${s}`).join('\n')}`)
    .join('\n\n---\n\n')
}

/** What the check answered, as faults of the known kinds, one list per post in order. Null = unreadable. Pure. */
export function readOwnerClaimFaults(data: unknown, count: number): OwnerClaimFault[][] | null {
  const list = (data as { posts?: unknown } | null)?.posts
  if (!Array.isArray(list)) return null
  const out: OwnerClaimFault[][] = Array.from({ length: count }, () => [])
  list.forEach((entry, i) => {
    const e = entry as { n?: unknown; faults?: unknown } | null
    const at = typeof e?.n === 'number' && e.n >= 1 && e.n <= count ? e.n - 1 : i
    if (at >= count || !Array.isArray(e?.faults)) return
    for (const f of e.faults as Array<{ kind?: unknown; quote?: unknown; why?: unknown }>) {
      if (typeof f?.kind !== 'string' || !KINDS.includes(f.kind as OwnerClaimKind)) continue
      if (typeof f.quote !== 'string' || !f.quote.trim()) continue
      out[at].push({ kind: f.kind as OwnerClaimKind, quote: f.quote.trim().slice(0, 400), why: typeof f.why === 'string' ? f.why.trim().slice(0, 240) : '' })
    }
  })
  return out
}

/**
 * Only faults whose quote really stands in the post or on one of its slides: a check that cannot point at the
 * words has found nothing, and nothing is rewritten or removed for a sentence that is not there. Pure.
 */
export function keepOwnerClaimFaults(faults: OwnerClaimFault[], beat: ClaimBeat): OwnerClaimFault[] {
  const text = loose([beat.postText, ...beat.slides].join('\n'))
  return faults.filter((f) => {
    const q = core(f.quote)
    return q.length >= 8 && text.includes(q)
  })
}

const KIND_WORDS: Record<OwnerClaimKind, string> = {
  event: 'This tells an event from the owner’s life or business that the owner never told us.',
  result: 'This states an outcome for the owner or the business that the owner never told us.',
  stretched: 'This tells a real moment bigger or more exactly than the owner told it.',
  patient: 'This presents a specific patient or client as a real case.',
}

/** The faults as they are said to the writer for the second version. Pure. */
export function ownerClaimFaultsInWords(found: OwnerClaimFault[][]): string {
  return found
    .flatMap((faults, i) => faults.map((f) => `- Post ${i + 1}: you wrote "${f.quote}". ${KIND_WORDS[f.kind]}${f.why ? ` (${f.why})` : ''}`))
    .join('\n')
}

/** A text without the sentences that carry one of the quotes; line breaks kept. Pure. */
export function withoutClaimSentences(text: string, quotes: string[]): string {
  const qs = quotes.map(core).filter((q) => q.length >= 8)
  if (!qs.length) return text
  return text
    .split('\n')
    .map((line) => {
      if (!line.trim()) return line
      const kept = line.split(/(?<=[.!?])\s+/).filter((seg) => {
        const s = core(seg)
        if (!s) return true
        // The sentence holds the quoted words, or is itself a piece of a quote that ran over two sentences.
        return !qs.some((q) => s.includes(q) || (s.length >= 12 && q.includes(s)))
      })
      return kept.join(' ')
    })
    .filter((line, i, arr) => line.trim().length > 0 || (i > 0 && arr[i - 1].trim().length > 0))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const firstSentence = (text: string): string => (text.split('\n').find((l) => l.trim()) ?? '').match(/^.*?[.!?](?=\s|$)/)?.[0] ?? (text.split('\n').find((l) => l.trim()) ?? '')

/**
 * Take the flagged sentences out of the posts and their slides, in place. A slide that is left empty goes, except
 * the first one (the hook), which takes the post's own first sentence instead. A post that would be left with
 * almost nothing keeps its text: an arc must not lose a post to this. Returns how many sentences went. Pure but
 * for the beats it changes.
 */
export function removeOwnerClaims(beats: ClaimBeat[], found: OwnerClaimFault[][]): number {
  let removed = 0
  beats.forEach((b, i) => {
    const quotes = (found[i] ?? []).map((f) => f.quote)
    if (!quotes.length) return
    const post = withoutClaimSentences(b.postText, quotes)
    if (post !== b.postText && post.length >= 60) {
      removed++
      b.postText = post
    }
    const slides: string[] = []
    b.slides.forEach((s, j) => {
      const cleaned = withoutClaimSentences(s, quotes)
      if (cleaned !== s) removed++
      if (cleaned.trim()) slides.push(cleaned)
      else if (j === 0) slides.push(firstSentence(b.postText))
    })
    b.slides = slides
  })
  return removed
}

export interface OwnerClaimInput {
  beats: ClaimBeat[]
  /** Everything the owner told us: the story bank or onboarding moments, and the interview pools. */
  ownerMaterial: string
  articleTitle: string
  articleMaterial: string
  industry: string
  onResponse?: (r: LLMResponse) => Promise<void> | void
}

/**
 * One call over the arc. One list of faults per post, in order; null where the check could not be run or read:
 * nothing was found then, and nothing may be concluded. Never throws.
 */
export async function checkOwnerClaims(input: OwnerClaimInput): Promise<OwnerClaimFault[][] | null> {
  if (!input.beats.length) return []
  try {
    const userPrompt = OWNER_CLAIM_PROMPT.replace(/\{\{industry\}\}/g, input.industry || 'health and wellness')
      .replace(/\{\{ownerMaterial\}\}/g, () => input.ownerMaterial.trim() || NOTHING_KNOWN)
      .replace(/\{\{articleTitle\}\}/g, () => input.articleTitle)
      .replace(/\{\{articleMaterial\}\}/g, () => input.articleMaterial.slice(0, ARTICLE_CHARS))
      .replace(/\{\{posts\}\}/g, () => ownerClaimBlock(input.beats))
    const response = await getLLMAdapter('gemini').call({ systemPrompt: OWNER_CLAIM_SYSTEM, userPrompt, model: OWNER_CLAIM_MODEL, maxTokens: 4000, jsonMode: true })
    await input.onResponse?.(response)
    const { data } = cleanAndParseJSON(response.content)
    const read = readOwnerClaimFaults(data, input.beats.length)
    if (!read) return null
    return read.map((faults, i) => keepOwnerClaimFaults(faults, input.beats[i]))
  } catch (err) {
    logger.warn({ err }, '[story-arc] the owner-claim check could not be run')
    return null
  }
}
