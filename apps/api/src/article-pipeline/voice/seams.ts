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
 * Two more after the read of the cleaned second versions (Veit, 2026-12-02 late):
 *
 *   unsourced  "The thinking is that the metabolic stress of a session nudges the body to release growth hormone…"
 *              Science that no researched fact carries, wrapped as something that is thought, pictured or
 *              expected. The writer was told to say a thin point as something she thinks; she did, with a
 *              mechanism. The mechanism goes; a conviction or an experience of hers stays. Such an explanation
 *              runs over several sentences ("So it recruits…", "Nitric oxide follows from there."), so the
 *              unit is the paragraph, and it is done first: the other seams are looked for in what is left.
 *   asked      "How do you get more deep sleep? You protect the first half of the night."
 *              A question posed inside a paragraph and answered by the next sentence, the way a list of
 *              frequently asked questions does it. The two become one statement. A question people search for
 *              is recognized by code; any other is confirmed by a model, so that a question the author puts
 *              to the reader about the reader's own life stays hers. A heading may still ask.
 *
 * Code finds the sentences; the author's own sentence fixer rewrites each one. A rewrite that still shows the
 * seam, or adds anything, is not used. A sentence with a link is never touched.
 */
import { nearestFacts, restatesFact, wordsNoFactHas } from './facts'
import { DELETE_MARK, editAcceptable, htmlSentences, replaceSentences, type HtmlSentence } from './sentence-edits'

export type Seam = 'label' | 'aside' | 'refrain' | 'unsourced' | 'asked'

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

// ── unsourced ────────────────────────────────────────────────────────────────

const HEDGE_FRAME_RE = new RegExp(
  [
    String.raw`\bthe\s+(?:current\s+|working\s+|prevailing\s+|leading\s+|general\s+|best\s+)?(?:thinking|idea|theory|hypothesis|belief|logic)\s+(?:here\s+|behind\s+(?:it|this|that)\s+)?(?:is|goes)\b`,
    String.raw`\b(?:is|are|was|were)\s+(?:thought|believed|said|supposed|understood)\s+to\b`,
    String.raw`\bit(?:['’]s|\s+is)\s+(?:thought|believed|understood)\b`,
    String.raw`\bI\s+picture\b`,
    String.raw`\bI(?:['’]d|\s+would)\s+expect\b`,
    String.raw`\bI\s+(?:suspect|imagine)\b`,
    String.raw`\bmy\s+(?:guess|hunch)\s+is\b`,
    String.raw`\bin\s+theory\b`,
    String.raw`\bpresumably\b`,
  ].join('|'),
  'i',
)

/** The sentence offers its content as something that is thought, pictured or expected. */
export const hedgeFramed = (s: string): boolean => HEDGE_FRAME_RE.test(s)

const MAX_UNSOURCED_FIXES = 4

export interface EvidenceContext {
  author: string
  /** Every researched fact of the job, core and reserve. */
  facts: Array<{ text: string }>
  /** The questions research found people searching for. */
  questions: string[]
  /** Code proposes, a model confirms: without a confirmer no hedged sentence is touched, and only a searched question is. */
  confirm?: (prompt: string) => Promise<string>
}

/** Hedged sentences that do not restate a researched fact: the candidates a model then looks at. */
export function hedgedWithoutFact(sentences: HtmlSentence[], facts: Array<{ text: string }>): HtmlSentence[] {
  return sentences.filter((s) => !s.hasLink && hedgeFramed(s.text) && !restatesFact(s.text, facts, 0.6))
}

export function unsourcedPrompt(author: string, candidates: Array<{ sentence: string; facts: string[] }>): string {
  return (
    `An article was written in the voice of ${author}. Each numbered sentence below is worded as something that is thought, pictured or expected. Under each are the researched facts closest to it; there may be none.\n` +
    `Answer two questions about each sentence.\n` +
    `"science": does the sentence explain how the body or a treatment works, or say what happens inside the body, or report what research shows (a mechanism, a physiological effect, a finding)? Answer false when it is the author's own experience with the people they work with, an opinion, advice, a comparison, or an expectation about how the reader will feel or what the reader will do.\n` +
    `"supported": does one of the facts listed under the sentence state the same mechanism, effect or finding? A fact about the same subject that says something else does not support it. With no fact listed, answer false.\n\n` +
    candidates.map((c, i) => `${i + 1}. "${c.sentence}"\n${c.facts.length ? c.facts.map((f) => `   fact: ${f}`).join('\n') : '   (no fact comes close)'}`).join('\n') +
    `\n\nReturn ONLY this JSON object, with one entry per sentence: {"sentences": [{"n": <number>, "science": true|false, "supported": true|false}, ...]}`
  )
}

/** The sentences that state science no listed fact supports. An entry that is missing or unclear counts as supported. */
export function parseUnsourced(raw: string, n: number): number[] {
  const m = raw.match(/\{[\s\S]*\}/)
  if (!m) return []
  try {
    const list = (JSON.parse(m[0]) as { sentences?: unknown }).sentences
    if (!Array.isArray(list)) return []
    const out = new Set<number>()
    for (const x of list as Array<Record<string, unknown>>) {
      const k = Number(x?.n)
      if (Number.isInteger(k) && k >= 1 && k <= n && x.science === true && x.supported === false) out.add(k - 1)
    }
    return [...out]
  } catch {
    return []
  }
}

const unsourcedReason = (starts: string[]): string =>
  `This is a passage, not one sentence. In it you explain how the body or a treatment works, or what research shows, and that explanation is not among the facts you were given for this article. It begins at ${starts.map((x) => `"${x}…"`).join(' and at ')}. Presenting it as something that is thought, pictured or expected does not make it yours to say. Take the explanation out, together with every sentence that only introduces it or only builds on it. Keep the other sentences in the words they have now: what you think, what you see in the people you work with, what the reader can do. Add nothing. If nothing is left, output ${DELETE_MARK}.`

/** A paragraph this long is not handed over whole; the passage then starts at the explanation. */
const MAX_PASSAGE_SENTENCES = 8

/** The explanation is still there when the frame is, or when most of the words no fact carries came back. */
export function stillUnsourced(original: string, facts: Array<{ text: string }>): (rewrite: string) => boolean {
  const novel = wordsNoFactHas(original, facts)
  return (rewrite) => {
    if (hedgeFramed(rewrite)) return true
    if (novel.length < 2) return false
    const kept = new Set(wordsNoFactHas(rewrite, facts))
    return novel.filter((w) => kept.has(w)).length / novel.length > 0.5
  }
}

// ── asked ────────────────────────────────────────────────────────────────────

const MAX_ASKED_FIXES = 6
/** Question words and helpers: they make a question, they do not say what it is about. */
const QUESTION_WORDS = new Set(
  'what when where which who whom whose why how does do did is are was were can could should would will shall may might must have has had there this that these those your you with from about into than then them they their much many long often actually really most more best good'.split(' '),
)
const aboutWords = (s: string): Set<string> => new Set((s.toLowerCase().replace(/[‘’]/g, "'").match(/[a-z][a-z'-]{2,}/g) ?? []).map((w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)).filter((w) => !QUESTION_WORDS.has(w)))

/** Every question in the research outputs: the searched questions (step 6) and the headings their facts were gathered under (step 7). */
export function searchedQuestions(...outputs: Array<string | undefined>): string[] {
  const out = new Map<string, string>()
  for (const o of outputs) {
    for (const m of (o ?? '').matchAll(/[A-Z][^?\n.!:|*]{6,160}\?/g)) {
      const q = m[0].trim()
      if (q.split(/\s+/).length >= 3) out.set(q.toLowerCase(), q)
    }
  }
  return [...out.values()]
}

/** The searched question this sentence poses, if any: a question whose subject words are those of a searched one. */
export function posesSearched(sentence: string, questions: string[]): string | null {
  const t = sentence.trim().replace(/["”’)]+$/, '')
  if (!t.endsWith('?')) return null
  const a = aboutWords(t)
  if (a.size < 2) return null
  let best: { q: string; n: number } | null = null
  for (const q of questions) {
    const b = aboutWords(q)
    if (b.size < 2) continue
    let n = 0
    for (const w of a) if (b.has(w)) n++
    // Most of what the sentence asks about is in the searched question, or the searched question is in it nearly whole.
    if (n >= 2 && (n / a.size >= 0.6 || (n >= 3 && n / b.size >= 0.8)) && (!best || n > best.n)) best = { q, n }
  }
  return best?.q ?? null
}

export function answeredPrompt(author: string, candidates: Array<{ question: string; next: string }>): string {
  return (
    `An article was written in the voice of ${author}. Each numbered item is a question from a paragraph of it, followed by the sentence that comes right after it.\n` +
    `For each decide whether the question is an INFORMATIONAL question that the next sentence answers, the way a list of frequently asked questions poses a question and answers it: how something works, how long it takes, whether it helps, what to do.\n` +
    `Answer no for a question the author puts to the reader about the reader's own life, feelings, habits or choices, for a question left open for the reader to think about, and for a question the next sentence does not answer.\n\n` +
    candidates.map((c, i) => `${i + 1}. "${c.question}" -> "${c.next}"`).join('\n') +
    `\n\nReturn ONLY this JSON object: {"answered": [<number>, ...]} with the numbers of the informational questions answered on the spot. An empty list is a fine answer.`
  )
}

export function parseAnswered(raw: string, n: number): number[] {
  const m = raw.match(/\{[\s\S]*\}/)
  if (!m) return []
  try {
    const list = (JSON.parse(m[0]) as { answered?: unknown }).answered
    return Array.isArray(list) ? [...new Set(list.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x >= 1 && x <= n))].map((x) => x - 1) : []
  } catch {
    return []
  }
}

const ASKED_PAIR_REASON =
  'These are two sentences: a question, and the sentence that answers it, the way a list of frequently asked questions does it. Return the answer without the question. If the answer already says what it is about, return it exactly as it is. Otherwise change it as little as you can: keep its words and its meaning, and add only the few words it needs to say what it is about once the question is gone. Add no opinion, no experience, no reason and no claim that the answer does not already make.'

/** A sentence that is a question from its first word, not one that quotes or lists questions ("Then ask any provider two things: …?"). */
const OPENS_AS_QUESTION_RE = /^["“']?(?:(?:and|so|but|then|now|ok(?:ay)?),?\s+)?(?:how|what|why|when|where|which|who|whose|can|could|does|do|did|is|are|was|were|will|would|should|shall|has|have|isn['’]t|aren['’]t|doesn['’]t|don['’]t|won['’]t|can['’]t|couldn['’]t|shouldn['’]t)\b/i
const firstPerson = (s: string): boolean => /\bI\b|\bus\b/.test(s) || /\b(?:my|me|we|our|ours)\b/i.test(s)
const stem4 = (w: string): string => w.slice(0, 4)

/**
 * The statement must be the answer that was there: no "I" or "we" where the pair had none (a finding must not
 * become the author's experience), and no more than two words that neither the question nor the answer had.
 */
export function answerKept(pair: string, rewrite: string, mayAdd = 2): boolean {
  if (firstPerson(rewrite) && !firstPerson(pair)) return false
  const had = new Set((pair.toLowerCase().match(/[a-z]{4,}/g) ?? []).map(stem4))
  const added = new Set((rewrite.toLowerCase().match(/[a-z]{4,}/g) ?? []).map(stem4).filter((w) => !had.has(w)))
  return added.size <= mayAdd
}
const ASKED_ALONE_REASON =
  'This sentence poses a question people type into a search engine, in the middle of your own paragraph. Say what it is about as a short statement that leads into what follows, without asking anything.'
const stillAsks = (s: string): boolean => s.includes('?')
/** An answer that says what it is about without the question before it: a full sentence that does not open by pointing back. */
const LEANS_BACK_RE = /^["“']?(?:it|its|it['’]s|that|that['’]s|this|these|those|they|yes|no|not|longer|shorter|sooner|later|more|less|because|by|with|only|sometimes|usually|often|rarely|depends|both|neither|either|and|but|so|then)\b/i
export const standsAlone = (answer: string): boolean => answer.trim().split(/\s+/).length >= 6 && !LEANS_BACK_RE.test(answer.trim())
/** The statement is the answer plus the few words that say what it is about: a rewrite that grows past that has added a thought. */
const ANSWER_MAY_GROW_BY = 6
export const answerGrew = (answer: string, rewrite: string): boolean => rewrite.trim().split(/\s+/).length > answer.trim().split(/\s+/).length + ANSWER_MAY_GROW_BY

// ── all of them ──────────────────────────────────────────────────────────────

export interface SeamHit {
  seam: Seam
  sentence: HtmlSentence
  reason: string
  still: (rewrite: string) => boolean
  /** The sentence may be dropped when nothing is left of it. */
  mayDrop: boolean
  /** What came back is only the sentence that introduced the removed part: then nothing is left either. */
  onlyLeadIn?: (rewrite: string) => boolean
  /** When the rewrite is refused: take this sentence out and leave the rest as written. */
  dropInstead?: HtmlSentence
}

const sameWords = (s: string): string => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()

export async function findSeams(html: string, ctx?: RefrainContext, evidence?: EvidenceContext, pass: 'all' | 'unsourced' | 'rest' = 'all'): Promise<SeamHit[]> {
  const all = htmlSentences(html)
  const hits: SeamHit[] = []
  if (evidence && pass !== 'rest') hits.push(...(await findUnsourced(html, all, evidence)))
  if (pass === 'unsourced') return hits
  if (evidence) hits.push(...(await findAsked(html, all, evidence, hits)))
  const taken = (s: HtmlSentence): boolean => hits.some((h) => h.sentence.from <= s.from && s.to <= h.sentence.to)
  all.forEach((s, i) => {
    if (taken(s)) return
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
        if (s.hasLink || taken(s)) continue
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
  /** Rewrites that were not used, and why: for reading a run afterwards. */
  refused: Array<{ seam: Seam; before: string; after: string; why: string }>
  llmCalls: number
  cost: number
}

async function findUnsourced(html: string, all: HtmlSentence[], ev: EvidenceContext): Promise<SeamHit[]> {
  if (!ev.confirm || !ev.facts.length) return []
  const candidates = hedgedWithoutFact(all, ev.facts).slice(0, 8)
  if (!candidates.length) return []
  let confirmed: number[] = []
  try {
    confirmed = parseUnsourced(await ev.confirm(unsourcedPrompt(ev.author, candidates.map((s) => ({ sentence: s.text, facts: nearestFacts(s.text, ev.facts).map((f) => f.text.slice(0, 300)) })))), candidates.length)
  } catch {
    confirmed = []
  }
  // A sentence the splitter cut inside an abbreviation ("10 p." + "m.") is not rewritten.
  const plain = (s: HtmlSentence): boolean => !s.hasLink && !/<(?!\/?(?:strong|em|b|i)\b)/i.test(html.slice(s.from, s.to)) && !/^[A-Za-z0-9]/.test(html.slice(s.to, s.to + 1))
  const markupBetween = (list: HtmlSentence[]): boolean => /<[^>]+>/.test(html.slice(list[0].from, list[list.length - 1].to).replace(/<\/?(?:strong|em|b|i)>/gi, ''))
  const byBlock = new Map<number, HtmlSentence[]>()
  for (const i of confirmed) byBlock.set(candidates[i].block, [...(byBlock.get(candidates[i].block) ?? []), candidates[i]])
  const hits: SeamHit[] = []
  for (const [block, flagged] of [...byBlock.entries()].slice(0, MAX_UNSOURCED_FIXES)) {
    const inBlock = all.filter((s) => s.block === block)
    const first = flagged[0]
    // The whole paragraph when it can be handed over whole; otherwise from the explanation to the paragraph's end
    // or to the first sentence that cannot be rewritten (a link, markup).
    // A last sentence the splitter cut inside an abbreviation stays out and stays as it is.
    let passage = inBlock.length > 1 && !plain(inBlock[inBlock.length - 1]) && inBlock[inBlock.length - 1].from > flagged[flagged.length - 1].from ? inBlock.slice(0, -1) : inBlock
    if (passage.length > MAX_PASSAGE_SENTENCES || !passage.every(plain) || markupBetween(passage)) {
      passage = []
      for (const s of inBlock.filter((x) => x.from >= first.from)) {
        if (!plain(s) || passage.length >= MAX_PASSAGE_SENTENCES) break
        passage.push(s)
      }
      if (passage.length > 1 && markupBetween(passage)) passage = [first]
    }
    if (!passage.length) continue
    // What stood right before the explanation: if that is all that comes back, it was only its introduction.
    const k = passage.findIndex((s) => s.from === first.from)
    const leadIn = k > 0 ? sameWords(passage[k - 1].text) : ''
    const text = passage.map((s) => s.text).join(' ')
    const starts = flagged.filter((f) => passage.some((s) => s.from === f.from)).map((f) => f.text.split(/\s+/).slice(0, 7).join(' '))
    if (!starts.length) continue
    const gone = flagged.map((f) => stillUnsourced(f.text, ev.facts))
    hits.push({
      seam: 'unsourced',
      sentence: { text, block, from: passage[0].from, to: passage[passage.length - 1].to, hasLink: false, opensSection: passage[0].opensSection },
      reason: unsourcedReason(starts),
      // The explanation is gone, and what is left is what was there: nothing new, no "I" that was not there.
      still: (t) => gone.some((g) => g(t)) || !answerKept(text, t, 3),
      mayDrop: !passage[0].opensSection,
      onlyLeadIn: (t) => !!leadIn && sameWords(t) === leadIn,
    })
  }
  return hits
}

/**
 * A question posed in a paragraph and answered on the spot. A searched question is taken by code; any other
 * question with its answer right behind it goes to the model, which says whether it is that kind of question.
 * Question and answer are rewritten as one statement.
 */
async function findAsked(html: string, all: HtmlSentence[], ev: EvidenceContext, already: SeamHit[]): Promise<SeamHit[]> {
  const plain = (s: HtmlSentence): boolean => !s.hasLink && !/<(?!\/?(?:strong|em|b|i)\b)/i.test(html.slice(s.from, s.to)) && !/^[A-Za-z0-9]/.test(html.slice(s.to, s.to + 1))
  const free = (s: HtmlSentence): boolean => !already.some((h) => h.sentence.from <= s.from && s.to <= h.sentence.to)
  const found: Array<{ s: HtmlSentence; next: HtmlSentence | null; searched: boolean }> = []
  for (let i = 0; i < all.length; i++) {
    const s = all[i]
    if (!s.text.trim().replace(/["”’)]+$/, '').endsWith('?') || !OPENS_AS_QUESTION_RE.test(s.text.trim()) || !plain(s) || !free(s)) continue
    // A question set in bold at the head of its paragraph is a heading in all but name; headings may ask.
    if (/^<(?:strong|b)>/i.test(html.slice(s.from, s.to))) continue
    const n = all[i + 1]
    const next = n && n.block === s.block && plain(n) && free(n) && !n.text.trim().endsWith('?') && !/<[^>]+>/.test(html.slice(s.to, n.from)) ? n : null
    const searched = !!posesSearched(s.text, ev.questions)
    if (searched || next) found.push({ s, next, searched })
  }
  const unsure = found.filter((f) => !f.searched).slice(0, 12)
  let confirmed: number[] = []
  if (unsure.length && ev.confirm) {
    try {
      confirmed = parseAnswered(await ev.confirm(answeredPrompt(ev.author, unsure.map((f) => ({ question: f.s.text, next: (f.next?.text ?? '').slice(0, 240) })))), unsure.length)
    } catch {
      confirmed = []
    }
  }
  const keep = new Set([...found.filter((f) => f.searched), ...confirmed.map((i) => unsure[i])])
  return found
    .filter((f) => keep.has(f))
    .slice(0, MAX_ASKED_FIXES)
    .map((f) => {
      if (!f.next) return { seam: 'asked' as const, sentence: f.s, reason: ASKED_ALONE_REASON, still: stillAsks, mayDrop: false }
      const pair = `${f.s.text} ${f.next.text}`
      return {
        seam: 'asked' as const,
        sentence: { text: pair, block: f.s.block, from: f.s.from, to: f.next.to, hasLink: false, opensSection: f.s.opensSection },
        reason: ASKED_PAIR_REASON,
        // Still a question, or no longer the answer that was there.
        still: (t: string) => stillAsks(t) || !answerKept(pair, t) || answerGrew(f.next!.text, t),
        mayDrop: false,
        // A refused rewrite still leaves the question standing; where the answer carries itself, the question alone goes.
        dropInstead: standsAlone(f.next.text) ? f.s : undefined,
      }
    })
}

export async function trimSeams(html: string, rewrite: SeamRewriter, ctx?: RefrainContext, evidence?: EvidenceContext): Promise<SeamResult> {
  const res: SeamResult = { html, counts: [], changes: [], refused: [], llmCalls: 0, cost: 0 }
  const tally = new Map<Seam, { found: number; fixed: number }>()
  const pass = async (current: string, hits: SeamHit[]): Promise<string> => {
    const all = htmlSentences(current)
    const edits: Array<{ sentence: HtmlSentence; rewrite: string }> = []
    for (const h of hits) {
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
        if (text === DELETE_MARK || h.onlyLeadIn?.(text)) {
          if (h.mayDrop) {
            edits.push({ sentence: h.sentence, rewrite: '' })
            res.changes.push({ seam: h.seam, before: h.sentence.text, after: '' })
            t.fixed++
          } else res.refused.push({ seam: h.seam, before: h.sentence.text, after: text, why: 'this sentence may not be dropped' })
          continue
        }
        // A passage only gets shorter; a sentence may grow a little.
        const fits = editAcceptable(h.sentence.text, text, h.seam === 'unsourced' ? 1 : 1.3)
        if (!h.still(text) && fits) {
          edits.push({ sentence: h.sentence, rewrite: text })
          res.changes.push({ seam: h.seam, before: h.sentence.text, after: text })
          t.fixed++
        } else {
          res.refused.push({ seam: h.seam, before: h.sentence.text, after: text, why: fits ? 'the seam is still there, or something was added' : 'a figure, a link, a stronger claim or too many words were added' })
          if (h.dropInstead) {
            edits.push({ sentence: h.dropInstead, rewrite: '' })
            res.changes.push({ seam: h.seam, before: h.dropInstead.text, after: '' })
            t.fixed++
          }
        }
      } catch {
        /* the sentence stays as written */
      }
    }
    return replaceSentences(current, edits).html
  }
  // An explanation no fact carries goes first, as a passage; everything else is looked for in what is left.
  let current = html
  if (evidence) current = await pass(current, await findSeams(current, undefined, evidence, 'unsourced'))
  current = await pass(current, await findSeams(current, ctx, evidence, 'rest'))
  res.counts = [...tally.entries()].map(([seam, v]) => ({ seam, ...v }))
  res.html = current
  return res
}
