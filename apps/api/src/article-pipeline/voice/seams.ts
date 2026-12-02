/**
 * Three seams an editor would catch (Veit, 2026-12-02, after the Gemini read of the second production versions).
 *
 *   label    "My myth to bust is that a session or two will fix you."
 *            The brief tells the writer which myth this article corrects. The writer printed the slot.
 *   aside    "…and you do the work. They are, ultimately, the ones who got themselves into this mess…"
 *            A line of the author's about the people she works with, dropped into a passage spoken to the reader.
 *   refrain  "the moving carrot", four times in one article.
 *            An image of the author's is hers once or twice. A third use is a slogan.
 *
 * Code finds the sentences; the author's own sentence fixer rewrites each one. A rewrite that still shows the
 * seam, or adds anything, is not used. A sentence with a link is never touched.
 */
import { DELETE_MARK, editAcceptable, htmlSentences, replaceSentences, type HtmlSentence } from './sentence-edits'

export type Seam = 'label' | 'aside' | 'refrain'

// ── label ────────────────────────────────────────────────────────────────────

const LABEL_RE =
  /\bmyth\s+to\s+(?:bust|debunk|correct)\b|\b(?:my|the|a|one)\s+myth\s+(?:i|we)(?:['’](?:d|ll)|\s+would|\s+will)?\s+(?:want\s+to\s+|like\s+to\s+|need\s+to\s+|have\s+to\s+)?(?:bust|correct|debunk|clear\s+up)\b|\bmy\s+(?:take|position|stance)\s+on\s+this(?:\s+(?:topic|one|subject))?\s+is\b/i

/** The sentence announces a slot of the brief instead of saying the thing. */
export const announcesLabel = (s: string): boolean => LABEL_RE.test(s)

const LABEL_REASON =
  'This sentence announces what it is about to do with a label from your notes (a myth to bust, a take, a position). Say the thing itself, straight, the way you would in conversation, without the announcement.'

// ── aside ────────────────────────────────────────────────────────────────────

const ADDRESSES_READER_RE = /\byou(?:r|rs|['’]re|['’]ll|['’]ve|['’]d)?\b/i
const STARTS_THEY_RE = /^["“']?they(?:['’](?:re|ve|ll|d))?\b/i
/** Only people do these: the "they" cannot be the tools or the muscles of the sentence before. */
const PEOPLE_ONLY_RE = /\bthemselves\b|\bthe\s+ones\s+who\b|\btheir\s+own\s+(?:lives?|bod(?:y|ies)|health|habits|choices|story|stories)\b/i
/** A plural of people in the sentence before: then "they" has someone to point to. */
const PEOPLE_BEFORE_RE =
  /\b(?:people|clients|guests|patients|athletes|members|others|folks|adults|kids|children|parents|women|men|practitioners|researchers|friends|colleagues|runners|swimmers|surfers|kiteboarders|foilers|entrepreneurs|professionals|owners|couples|families|those\s+who|many|most|some)\b/i

/** A sentence about "them" in a passage spoken to "you", with nobody before it for "they" to mean. */
export function asideAboutThem(sentence: string, before: string): boolean {
  return STARTS_THEY_RE.test(sentence.trim()) && PEOPLE_ONLY_RE.test(sentence) && ADDRESSES_READER_RE.test(before) && !PEOPLE_BEFORE_RE.test(before)
}

const ASIDE_REASON =
  'This sentence speaks about the people you work with as "they", in the middle of a passage where you are talking to the reader as "you". Say the same thing to the reader directly, as "you", keeping your own wording as far as you can.'
const stillAside = (s: string): boolean => STARTS_THEY_RE.test(s.trim()) || /\bthemselves\b/i.test(s)

// ── refrain ──────────────────────────────────────────────────────────────────

const USES_ALLOWED = 2
const MAX_REFRAIN_FIXES = 4
/** Too ordinary to be anybody's image, whatever the counts say. */
const ORDINARY = new Set(
  ('people person thing really because before through should little always something anything everything nothing another better without around during between enough almost already actually yourself itself myself himself herself someone anyone everyone minute moment morning evening tonight tomorrow session number reason answer question matter second couple either rather whether though simple simply probably usually often never ' +
    'change different difference notice message active action result problem health healthy energy system pattern habit routine balance signal stress recovery client patient doctor office project company career salary apartment calendar future present attention choice chance effort amount detail example course process practice program schedule weekend holiday season winter summer spring autumn family friend partner mother father sister brother country island beach ocean water coffee dinner breakfast kitchen bedroom window screen phone laptop email meeting travel flight airport hotel street building market money dollar price value promise').split(' '),
)
/** Verb and adverb endings: an image is a thing. */
const NOT_A_THING_RE = /(?:ed|ing|ly|ize|ise|ify)$/
const norm = (w: string): string => {
  const x = w.toLowerCase().replace(/['’]s$/, '')
  return x.length > 4 && x.endsWith('s') && !x.endsWith('ss') ? x.slice(0, -1) : x
}
const wordsOf = (text: string): string[] => (text.match(/[A-Za-z][A-Za-z'’-]{4,}/g) ?? []).map(norm)

/** Asks a model which candidate words are an image or catchphrase of the author's. Returns the confirmed words. */
export type ImageConfirmer = (prompt: string) => Promise<string>

export function confirmPrompt(author: string, candidates: Array<{ word: string; example: string }>): string {
  return (
    `An article was written in the voice of ${author}. The words below each appear in three or more sentences of it, and each also occurs in the author's own stories.\n` +
    `For each word decide whether it is an IMAGE or CATCHPHRASE of the author's: a metaphor, a picture or a pet expression carried over from their stories and used here as a figure of speech (a carrot that keeps moving, a sherpa, a cheesecake nobody should keep eating).\n` +
    `Answer no for an ordinary word, for a word that simply belongs to the subject of the article, and for the name of a service, a profession, a substance or a body part.\n\n` +
    `WORDS (each with one sentence from the article):\n` +
    candidates.map((c) => `- ${c.word}: "${c.example}"`).join('\n') +
    `\n\nReturn ONLY this JSON object: {"images": ["<word>", ...]} with the words that are images or catchphrases, exactly as listed. An empty list is a fine answer.`
  )
}

export function parseConfirmed(raw: string, candidates: string[]): string[] {
  const m = raw.match(/\{[\s\S]*\}/)
  if (!m) return []
  try {
    const list = (JSON.parse(m[0]) as { images?: unknown }).images
    return Array.isArray(list) ? candidates.filter((c) => list.some((x) => typeof x === 'string' && x.trim().toLowerCase() === c)) : []
  } catch {
    return []
  }
}

export interface RefrainContext {
  /** Where the author's images come from: her own stories and the phrases she is known for. Not her beliefs: a term of her philosophy is vocabulary, not a refrain. */
  ownWords: string
  /** What this article is about: its title, outline, chosen facts, keywords and the practice's services. A topic word is never a refrain. */
  topical: string
  author: string
  /** Code proposes, a model confirms: without a confirmer no refrain is touched. */
  confirm?: ImageConfirmer
}

/**
 * Words that are an image of the author's and come back too often: rare in her own material (so not her everyday
 * vocabulary), absent from the article's own subject matter, never a name, and used in three or more sentences.
 */
export function refrains(sentences: HtmlSentence[], ctx: RefrainContext): Array<{ word: string; hits: HtmlSentence[] }> {
  const own = new Map<string, number>()
  for (const w of wordsOf(ctx.ownWords)) own.set(w, (own.get(w) ?? 0) + 1)
  const topical = new Set(wordsOf(ctx.topical))
  const seen = new Map<string, HtmlSentence[]>()
  for (const s of sentences) {
    const inThis = new Set<string>()
    for (const m of s.text.matchAll(/[A-Za-z][A-Za-z'’-]{4,}/g)) {
      const raw = m[0]
      // A capital inside the sentence is a name; a capital on the first word says nothing.
      if (/^[A-Z]/.test(raw) && (m.index ?? 0) > 0) continue
      if (/['’]/.test(raw)) continue
      const w = norm(raw)
      if (w.length < 6 || ORDINARY.has(w) || NOT_A_THING_RE.test(w) || topical.has(w)) continue
      const n = own.get(w) ?? 0
      if (n < 1 || n > 3) continue
      inThis.add(w)
    }
    for (const w of inThis) seen.set(w, [...(seen.get(w) ?? []), s])
  }
  return [...seen.entries()].filter(([, hits]) => hits.length > USES_ALLOWED).map(([word, hits]) => ({ word, hits }))
}

const refrainReason = (word: string): string =>
  `You have already used "${word}" twice in this article. A third time turns an image of yours into a slogan. Say this sentence without it and keep the point. If nothing is left without it, output ${DELETE_MARK}.`

// ── all three ────────────────────────────────────────────────────────────────

export interface SeamHit {
  seam: Seam
  sentence: HtmlSentence
  reason: string
  still: (rewrite: string) => boolean
  /** The sentence may be dropped when nothing is left of it. */
  mayDrop: boolean
}

export async function findSeams(html: string, ctx?: RefrainContext): Promise<SeamHit[]> {
  const all = htmlSentences(html)
  const hits: SeamHit[] = []
  all.forEach((s, i) => {
    if (s.hasLink) return
    if (announcesLabel(s.text)) hits.push({ seam: 'label', sentence: s, reason: LABEL_REASON, still: announcesLabel, mayDrop: false })
    const before = i > 0 && all[i - 1].block === s.block ? all[i - 1].text : ''
    if (before && asideAboutThem(s.text, before)) hits.push({ seam: 'aside', sentence: s, reason: ASIDE_REASON, still: stillAside, mayDrop: false })
  })
  if (ctx?.confirm) {
    const candidates = refrains(all, ctx).slice(0, 10)
    let confirmed: string[] = []
    if (candidates.length) {
      try {
        confirmed = parseConfirmed(await ctx.confirm(confirmPrompt(ctx.author, candidates.map((c) => ({ word: c.word, example: c.hits[0].text.slice(0, 220) })))), candidates.map((c) => c.word))
      } catch {
        confirmed = []
      }
    }
    let budget = MAX_REFRAIN_FIXES
    for (const r of candidates.filter((c) => confirmed.includes(c.word))) {
      for (const s of r.hits.slice(USES_ALLOWED)) {
        if (budget <= 0) break
        if (s.hasLink || hits.some((h) => h.sentence.from === s.from)) continue
        const re = new RegExp(`\\b${r.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i')
        hits.push({ seam: 'refrain', sentence: s, reason: refrainReason(r.word), still: (t) => re.test(t), mayDrop: !s.opensSection })
        budget--
      }
    }
  }
  return hits
}

export type SeamRewriter = (sentence: string, reason: string, before: string) => Promise<{ text: string; cost: number }>

export interface SeamResult {
  html: string
  counts: Array<{ seam: Seam; found: number; fixed: number }>
  changes: Array<{ seam: Seam; before: string; after: string }>
  llmCalls: number
  cost: number
}

export async function trimSeams(html: string, rewrite: SeamRewriter, ctx?: RefrainContext): Promise<SeamResult> {
  const res: SeamResult = { html, counts: [], changes: [], llmCalls: 0, cost: 0 }
  const all = htmlSentences(html)
  const edits: Array<{ sentence: HtmlSentence; rewrite: string }> = []
  const tally = new Map<Seam, { found: number; fixed: number }>()
  for (const h of await findSeams(html, ctx)) {
    const t = tally.get(h.seam) ?? { found: 0, fixed: 0 }
    t.found++
    tally.set(h.seam, t)
    const i = all.findIndex((x) => x.from === h.sentence.from)
    const before = i > 0 && all[i - 1].block === h.sentence.block ? all[i - 1].text : ''
    try {
      const r = await rewrite(h.sentence.text, h.reason, before)
      res.llmCalls++
      res.cost += r.cost
      const text = r.text.trim().replace(/^["“]|["”]$/g, '')
      if (text === DELETE_MARK) {
        if (h.mayDrop) {
          edits.push({ sentence: h.sentence, rewrite: '' })
          res.changes.push({ seam: h.seam, before: h.sentence.text, after: '' })
          t.fixed++
        }
        continue
      }
      if (!h.still(text) && editAcceptable(h.sentence.text, text, 1.3)) {
        edits.push({ sentence: h.sentence, rewrite: text })
        res.changes.push({ seam: h.seam, before: h.sentence.text, after: text })
        t.fixed++
      }
    } catch {
      /* the sentence stays as written */
    }
  }
  res.counts = [...tally.entries()].map(([seam, v]) => ({ seam, ...v }))
  res.html = replaceSentences(html, edits).html
  return res
}
