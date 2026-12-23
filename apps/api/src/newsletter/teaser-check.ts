/**
 * The check of an issue's teasers before the issue reaches the client (Veit, 2026-12-22: "how would you propose we
 * check the teasers?"; 2026-12-23: "when we rewrite, we need to mention what was wrong in order to not make the same
 * mistake again, because we need to have the teasers in the newsletter issues" and, for a teaser that still fails,
 * "give it a fallback, please").
 *
 * A teaser sits under the title of somebody else's article and is written in the owner's voice. Until now one thing
 * was checked per teaser: the industry's advertising restrictions (pl_verify in generate.ts). Nothing looked for a
 * teaser that speaks as if the practice had written the article, says something about the practice or a price, or
 * points the reader at something the page does not hold.
 *
 * How it goes:
 *  - ONE call reads all teasers of the issue against their pages and names faults it can quote.
 *  - A teaser with a fault is written again with the fault named, at most twice, and read again each time.
 *  - A teaser that still fails is replaced by the fallback: the angle as its line, one plain sentence on what the
 *    article gives its reader (written when the page was checked, teaser-source.ts: `gives`), and a plain last
 *    line. No model writes it, so it cannot fail, and the issue never loses a teaser to the check.
 *  - Where the check cannot be run, the teasers stay as they were written: a check that did not run has found
 *    nothing.
 *
 * On only where its prompt row exists (nl_teaser_check).
 */
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { logger } from '../lib/logger'
import { runNewsletterJsonPrompt } from './llm'
import type { LLMResponse } from '../article-pipeline/llm/adapter'

export const TEASER_CHECK_KEY = 'nl_teaser_check'

export const TEASER_CHECK_SYSTEM = 'You are the editor who reads the teasers of an email newsletter before it is sent. You report only faults you can quote from the teaser. You answer in JSON only.'

export const TEASER_CHECK_PROMPT = `A business in the {{industry}} field sends an email newsletter. Each teaser below sits under the title of an article on SOMEBODY ELSE'S website and exists to make the reader click through to it. The teaser is written in the voice of the owner of the business, who has read the article. The article is not the owner's.

Read each teaser against the page it links to and report these faults, and only these:
- "source_voice": the teaser speaks as if the business or its owner wrote, researched or published the article, or speaks as the website's own staff ('our study', 'we tested', 'in our clinic we found', 'our team explains'). The owner speaking as a READER of the article is NOT this ('here is what surprised me', 'I am still not sure which part is to blame').
- "health_promise": the teaser promises the reader a result for their health ('this will end your back pain', 'prevents injury', 'heals', 'you will sleep better'). Saying what the article looks at or claims is NOT this ('the article looks at what research found about stretching').
- "practice": the teaser says something about the business itself: its services, its visits, its staff, its results, or an invitation to book, call or come in.
- "price": the teaser names a price, a fee, a discount or the word 'free' for something the business sells.
- "not_on_page": the teaser points the reader at something specific (a number, a named tip, a study, a claim, a count of steps) that the page text below does not hold or contradicts. Only where you are sure: the page text shown is the START of the page, so a general pointer ('the article explains why') is NOT this, and neither is a detail that may stand further down a long page.

For every fault give the exact words from the teaser that carry it ("quote", copied letter for letter, at most 20 words) and one short sentence saying what is wrong ("why"). A teaser without a fault gets an empty list. Do not report style, length, grammar, taste or a missing detail.

{{teasers}}

Output STRICT JSON only (no markdown fences, no commentary), one entry per teaser in the order above, in exactly this shape:
{"teasers": [{"n": 1, "faults": [{"kind": "source_voice" | "health_promise" | "practice" | "price" | "not_on_page", "quote": "exact words from the teaser", "why": "one short sentence"}]}]}`

export type TeaserFaultKind = 'source_voice' | 'health_promise' | 'practice' | 'price' | 'not_on_page'
const KINDS: TeaserFaultKind[] = ['source_voice', 'health_promise', 'practice', 'price', 'not_on_page']

export interface TeaserFault {
  kind: TeaserFaultKind
  quote: string
  why: string
}

/** What is kept on a teaser about its check (stored with the issue; the newsletter itself never prints it). */
export interface TeaserCheckNote {
  passed: boolean
  /** How often the teaser was written again with its faults named. */
  rewrites: number
  /** The teaser is the plain fallback: it failed the check after two rewrites. */
  fallback?: true
  /** The faults of the last version that was read, where it did not pass. */
  faults?: TeaserFault[]
}

/** The words of a teaser as the reader sees them. */
export interface TeaserText {
  title: string
  body: string
  cta: string
}

/** The page a teaser links to, as far as the check and the fallback need it. */
export interface TeaserPage {
  bullet: string
  headline: string | null
  extract: string
  /** One sentence on what the article gives its reader, from the page check (teaser-source.ts). */
  gives?: string
}

export const MAX_TEASER_REWRITES = 2
/** How much of each page the check is shown. Three pages have to fit one call of a small model. */
const PAGE_CHARS = 5000

const plain = (html: string): string => String(html ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;|&lsquo;/g, "'").replace(/\s+/g, ' ').trim()
const loose = (s: string): string => plain(s).toLowerCase().replace(/[‘’`]/g, "'").replace(/[“”]/g, '"')

/** The teasers as the check reads them. Pure. */
export function teaserBlock(items: Array<{ teaser: TeaserText; page: TeaserPage }>): string {
  return items
    .map(
      ({ teaser, page }, i) =>
        `TEASER ${i + 1}\nArticle title: ${page.headline ?? '(none)'}\nWhat the article gives its reader: ${page.gives?.trim() || '(not noted)'}\nTeaser line: ${plain(teaser.title)}\nTeaser text: ${plain(teaser.body)}\nTeaser last line: ${plain(teaser.cta)}\nPage text (start of the page):\n${page.extract.slice(0, PAGE_CHARS)}`,
    )
    .join('\n\n---\n\n')
}

/** What the check answered, as faults of the known kinds, one list per teaser in order. Null = unreadable. Pure. */
export function readTeaserFaults(data: unknown, count: number): TeaserFault[][] | null {
  const list = (data as { teasers?: unknown } | null)?.teasers
  if (!Array.isArray(list)) return null
  const out: TeaserFault[][] = Array.from({ length: count }, () => [])
  list.forEach((entry, i) => {
    const e = entry as { n?: unknown; faults?: unknown } | null
    const at = typeof e?.n === 'number' && e.n >= 1 && e.n <= count ? e.n - 1 : i
    if (at >= count || !Array.isArray(e?.faults)) return
    for (const f of e.faults as Array<{ kind?: unknown; quote?: unknown; why?: unknown }>) {
      if (typeof f?.kind !== 'string' || !KINDS.includes(f.kind as TeaserFaultKind)) continue
      if (typeof f.quote !== 'string' || !f.quote.trim()) continue
      out[at].push({ kind: f.kind as TeaserFaultKind, quote: f.quote.trim().slice(0, 240), why: typeof f.why === 'string' ? f.why.trim().slice(0, 240) : '' })
    }
  })
  return out
}

/**
 * Only faults whose quote really stands in the teaser: a check that cannot point at the words has found nothing,
 * and a teaser is not rewritten for a sentence it does not contain. Pure.
 */
export function keepTeaserFaults(faults: TeaserFault[], teaser: TeaserText): TeaserFault[] {
  const text = loose(`${teaser.title} ${teaser.body} ${teaser.cta}`)
  return faults.filter((f) => {
    const q = loose(f.quote).replace(/^["'.\s]+|["'.\s]+$/g, '')
    return q.length >= 3 && text.includes(q)
  })
}

const KIND_WORDS: Record<TeaserFaultKind, string> = {
  source_voice: 'It speaks as if you or your business had written or researched the article. You are a reader of it.',
  health_promise: 'It promises the reader a result for their health.',
  practice: 'It says something about the business itself. A teaser is about the article only.',
  price: 'It names a price, a fee, a discount or something free.',
  not_on_page: 'It points the reader at something the article does not hold.',
}

/** The faults as they are said to the writer for the next version. Pure. */
export function teaserFaultsInWords(faults: TeaserFault[]): string {
  return faults.map((f) => `- You wrote "${f.quote}". ${KIND_WORDS[f.kind]}${f.why ? ` (${f.why})` : ''}`).join('\n')
}

const upperFirst = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s)
const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * The teaser no model writes: the angle as its line, one plain sentence on what the article gives its reader, and
 * a plain last line. Used where a teaser still fails after its rewrites, so that the issue keeps its teaser. Pure.
 */
export function fallbackTeaser(page: TeaserPage): TeaserText {
  const gives = (page.gives ?? '').replace(/\s+/g, ' ').trim()
  const sentence = gives || `This article is about ${page.bullet.trim().replace(/[.!?]+$/, '').replace(/^./, (c) => c.toLowerCase())}.`
  return { title: upperFirst(page.bullet.trim()), body: `<p>${escapeHtml(/[.!?]$/.test(sentence) ? sentence : `${sentence}.`)}</p>`, cta: '<p>Read the full article.</p>' }
}

/** The check is on: its prompt row exists and is active. */
export async function teaserCheckOn(): Promise<boolean> {
  const row = await resolvePromptByKey(TEASER_CHECK_KEY, {}).catch(() => null)
  return !!row?.isActive
}

/**
 * One call over the given teasers. Null where the check could not be run or read: nothing was found then, and
 * nothing may be concluded. Never throws.
 */
export async function checkTeasers(
  items: Array<{ teaser: TeaserText; page: TeaserPage }>,
  industry: string,
  onResponse?: (r: LLMResponse) => Promise<void> | void,
): Promise<TeaserFault[][] | null> {
  if (!items.length) return []
  try {
    const { data, response } = await runNewsletterJsonPrompt(TEASER_CHECK_KEY, { industry: industry || 'health and wellness', teasers: teaserBlock(items) })
    await onResponse?.(response)
    const read = readTeaserFaults(data, items.length)
    if (!read) return null
    return read.map((faults, i) => keepTeaserFaults(faults, items[i].teaser))
  } catch (err) {
    logger.warn({ err }, '[newsletter/teaser-check] the teaser check could not be run')
    return null
  }
}

export interface SettleInput<T extends TeaserText> {
  items: Array<{ teaser: T; page: TeaserPage }>
  /** Reads the given teasers; null = could not be run. */
  check: (items: Array<{ teaser: T; page: TeaserPage }>) => Promise<TeaserFault[][] | null>
  /** Writes one teaser again with its faults named; null = the writer gave nothing. */
  rewrite: (item: { teaser: T; page: TeaserPage }, faults: TeaserFault[], index: number) => Promise<T | null>
  /** Turns the fallback's words into a teaser of the caller's shape. */
  fallback: (item: { teaser: T; page: TeaserPage }, words: TeaserText, index: number) => T
}

/**
 * Check, rewrite with the faults named (at most MAX_TEASER_REWRITES times), fall back. Every teaser that came in
 * comes out, in order: none is ever dropped here. The note says what happened; null = the check never ran on it.
 */
export async function settleTeasers<T extends TeaserText>(input: SettleInput<T>): Promise<Array<{ teaser: T; note: TeaserCheckNote | null }>> {
  const out: Array<{ teaser: T; note: TeaserCheckNote | null }> = input.items.map((it) => ({ teaser: it.teaser, note: null }))
  const first = await input.check(input.items)
  if (!first) return out
  let open = new Map<number, TeaserFault[]>()
  first.forEach((faults, i) => {
    if (faults.length) open.set(i, faults)
    else out[i].note = { passed: true, rewrites: 0 }
  })
  for (let round = 1; round <= MAX_TEASER_REWRITES && open.size; round++) {
    const rewritten: number[] = []
    await Promise.all(
      [...open.entries()].map(async ([i, faults]) => {
        const next = await input.rewrite({ teaser: out[i].teaser, page: input.items[i].page }, faults, i).catch(() => null)
        if (next) {
          out[i].teaser = next
          rewritten.push(i)
        }
      }),
    )
    rewritten.sort((a, b) => a - b)
    if (!rewritten.length) break
    const again = await input.check(rewritten.map((i) => ({ teaser: out[i].teaser, page: input.items[i].page })))
    if (!again) {
      // The new versions could not be read. Each was written with its fault named, so it stays; the note says
      // that nobody has read it.
      for (const i of rewritten) {
        out[i].note = { passed: false, rewrites: round, faults: [] }
        open.delete(i)
      }
      break
    }
    const still = new Map<number, TeaserFault[]>()
    for (const [i, faults] of open) {
      const at = rewritten.indexOf(i)
      if (at === -1) still.set(i, faults) // the writer gave nothing this round: the old faults stand
      else if (again[at].length) still.set(i, again[at])
      else out[i].note = { passed: true, rewrites: round }
    }
    open = still
  }
  for (const [i, faults] of open) {
    const item = { teaser: out[i].teaser, page: input.items[i].page }
    out[i] = { teaser: input.fallback(item, fallbackTeaser(input.items[i].page), i), note: { passed: false, rewrites: MAX_TEASER_REWRITES, fallback: true, faults } }
  }
  return out
}
