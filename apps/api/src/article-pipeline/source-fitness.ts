/**
 * Source fitness (2026-11-24): judge the source before any fact is taken from it.
 *
 * Until now research verified one thing: the page contains the sentence. That
 * let a post-surgery case report define sciatica, a trial's plan report its
 * outcomes, an engineering review of sensor gloves explain morning stiffness,
 * and a review written to document the harms of spinal manipulation appear in
 * a chiropractor's article (Gemini read of the GEMINI2 bench). Every one of
 * those facts was "supported" by a verbatim quote.
 *
 * Three checks, cheapest first:
 *   1. the paper's publication type, from PubMed's own record (free): case
 *      reports, trial plans, letters and animal work never become sources;
 *   2. a source card, one small-model call on title + abstract: what the
 *      source is about, who it covers, its message, its stance toward the
 *      practice's own service, and whether it is about the same subject as the facts taken;
 *   3. per fact: is it the source's own finding, or a sentence in which the
 *      source reports what others found.
 *
 * Rulings (Veit, 2026-11-24): never cite a source critical of the practice's
 * own profession; a single study only for its own specific finding; common
 * knowledge links to an authority page or stays unlinked.
 */
import { logger } from '../lib/logger'
import { getSystemApiKey } from '../lib/system-keys'
import { meteredCost } from './llm/metered-cost'
import { sourceTier } from './citation-policy'
import { identifyUrl, ncbiQueue, NCBI_BASE, ncbiKey } from './source-verify'

const FIT_MODEL = process.env.SOURCE_FIT_MODEL || 'gemini-3.1-flash-lite'
/** The focus check is one narrow question; it may run on a different model than the card. */
const FOCUS_MODEL = process.env.SOURCE_FOCUS_MODEL || FIT_MODEL
/**
 * A paper's focus is judged by the larger model (2026-12-04). The fourth production versions cited a review of
 * polyphenols for "cardiovascular disease is more common in winter", a background sentence of its abstract: the
 * small model keeps that fact every time, the larger one drops it every time. Over the stored 497 facts the
 * larger model dropped almost the same number of paper facts as the small one (15 against 14) and kept every
 * fact it must keep. On pages it is the wrong tool (27 dropped against 2, many of them a page's own subject),
 * so pages stay with the small model.
 */
const FOCUS_MODEL_PAPERS = process.env.SOURCE_FOCUS_PAPER_MODEL || 'gemini-3.5-flash'
const UA = 'OmniplyCitations/1.0 (+https://omniply.io; mailto:ops@omniply.io)'
const TIMEOUT_MS = 30_000

// ── 1. What kind of document is it ───────────────────────────────────────────

/** paper = journal article; reference = clinical reference text (NCBI Bookshelf); page = an authority site's own page. */
export type SourceFamily = 'paper' | 'reference' | 'page'
/** synthesis = review, meta-analysis, guideline; study = a single piece of research. */
export type PaperClass = 'synthesis' | 'study'

export interface SourceMeta {
  url: string
  family: SourceFamily
  title: string
  pubTypes: string[]
  journal: string | null
  year: number | null
  pmid: string | null
}

export function sourceFamily(url: string): SourceFamily {
  if (/ncbi\.nlm\.nih\.gov\/books\//i.test(url)) return 'reference'
  if (identifyUrl(url)) return 'paper'
  return sourceTier(url) === 'primary' ? 'paper' : 'page'
}

/** PubMed publication types that never make a citable source for a patient article. */
const REJECT_PUB_TYPES: Record<string, string> = {
  'case reports': 'a case report',
  'clinical trial protocol': 'a trial plan, written before results existed',
  letter: 'a letter',
  comment: 'a comment on another paper',
  editorial: 'an editorial',
  news: 'a news item',
  'newspaper article': 'a news item',
  'retracted publication': 'retracted',
  'retraction of publication': 'a retraction notice',
  'published erratum': 'an erratum',
  preprint: 'a preprint, not peer reviewed',
  'personal narrative': 'a personal narrative',
  biography: 'a biography',
  'historical article': 'a historical article',
  interview: 'an interview',
}

const SYNTHESIS_PUB_TYPES = new Set(['meta-analysis', 'systematic review', 'review', 'practice guideline', 'guideline', 'consensus development conference', 'network meta-analysis', 'scoping review'])

/** PubMed files many reviews as plain journal articles; the title says what they are. */
const SYNTHESIS_TITLE_RE = /\b(?:systematic|scoping|narrative|umbrella|literature|integrative)\s+review\b|\bmeta-?analys[ie]s\b|\b(?:clinical\s+practice\s+)?guidelines?\b|\b(?:consensus|position)\s+statement\b|:\s*an?\s+(?:\w+\s+)?(?:review|overview)\b|\breview\s+of\s+the\s+(?:literature|evidence)\b/i
const PROTOCOL_TITLE_RE = /\b(?:study|trial|research|review)\s+protocol\b|\bprotocol\s+(?:for|of)\s+(?:a|an|the)\b|:\s*(?:a\s+|the\s+)?(?:study\s+)?protocol\b|\bprotocol$/i
const CASE_TITLE_RE = /\bcase\s+(?:report|series|study|presentation)\b|\ba\s+(?:rare\s+)?case\s+of\b|\breport\s+of\s+(?:a|an|one|two|three|\d+)\s+cases?\b|:\s*a\s+case\b/i
const ANIMAL_TITLE_RE = /\b(?:in\s+(?:rats?|mice|rabbits?|pigs?|dogs?|sheep)|rat\s+model|mouse\s+model|murine|porcine|canine|zebrafish|in\s+vitro|cell\s+culture|cadaver(?:ic)?)\b/i

/**
 * Publication type and title decide, with no model involved. Returns the class
 * of an acceptable paper, or the reason it cannot be a source.
 */
export function classifyPaper(pubTypes: string[], title: string): { cls: PaperClass; reject: string | null } {
  const types = pubTypes.map((t) => t.toLowerCase().trim())
  const cls: PaperClass = types.some((t) => SYNTHESIS_PUB_TYPES.has(t)) || SYNTHESIS_TITLE_RE.test(title) ? 'synthesis' : 'study'
  for (const t of types) if (REJECT_PUB_TYPES[t]) return { cls, reject: REJECT_PUB_TYPES[t] }
  if (PROTOCOL_TITLE_RE.test(title)) return { cls, reject: 'a trial plan, written before results existed' }
  if (CASE_TITLE_RE.test(title)) return { cls, reject: 'a case report' }
  if (ANIMAL_TITLE_RE.test(title)) return { cls, reject: 'animal or laboratory work' }
  return { cls, reject: null }
}

// ── 2. Whose statement is it ─────────────────────────────────────────────────

/**
 * The sentence reports what other work found: it carries a reference marker
 * ("[2, 4]", "(Smith et al., 2019)") or says so ("previous studies", "it is
 * believed"). In a single study that is its background, not its finding
 * (the SCOPiC plan: "It is believed that many patients ... within 12 weeks [2, 4].").
 */
const CITES_OTHERS_RE =
  /\[\s*\d{1,3}(?:\s*[,–-]\s*\d{1,3})*\s*\]|\(\s*[A-Z][A-Za-z'’-]+(?:\s+(?:et\s+al\.?|and|&)\s*[A-Z]?[A-Za-z'’-]*)?,?\s+(?:19|20)\d\d[a-z]?\s*\)|\bet\s+al\.?\b|\b(?:previous|prior|earlier|other|several|numerous|many)\s+(?:studies|reports|authors|investigators|trials|research)\b|\bit\s+(?:is|has\s+been)\s+(?:widely\s+|well\s+|generally\s+|commonly\s+)?(?:believed|accepted|reported|known|recognized|recognised|established|suggested|shown)\b|\b(?:has|have)\s+been\s+(?:reported|shown|described|suggested)\b/i

export function quoteCitesOthers(quote: string): boolean {
  return CITES_OTHERS_RE.test(quote)
}

// ── 3. The source card ───────────────────────────────────────────────────────

export type Stance = 'supportive' | 'neutral' | 'critical'

export interface SourceCard {
  about: string
  docType: string
  population: string
  conclusion: string
  stance: Stance
  /** What the facts taken are about, in the judge's words. */
  factsAbout: string
  /** The source is about the same condition, treatment or body system as the facts taken from it. */
  sameSubject: boolean
  /** The people and setting it covers are the practice's everyday clients. */
  readerMatch: boolean
  /** central: the fact is what the source is about, not something it mentions on the way to its real subject. */
  facts: Array<{ own: boolean; common: boolean; central: boolean }>
}

/** Document kinds a model may name that are never sources, whatever PubMed's record says. */
const REJECT_DOC_TYPES: Record<string, string> = {
  'case report': 'a case report',
  'study protocol': 'a trial plan, written before results existed',
  'laboratory or animal study': 'animal or laboratory work',
  'engineering or technology paper': 'an engineering paper, not a clinical source',
  'news, blog or opinion': 'opinion, not evidence',
}

export interface CardInput {
  /** The practice's profession as the account states it ("Chiropractor", "Wellness & Recovery"). */
  practice: string
  /** Where the practice is ("Australia, Queensland"), so another country's health system is recognised as one. */
  location?: string
  topic: string
  /** The article section(s) the source was found for, when known. */
  sections?: string[]
  meta: SourceMeta
  /** Abstract, or the opening of the page. */
  text: string | null
  facts: Array<{ fact: string; quote: string }>
}

export function cardPrompt(i: CardInput): string {
  const m = i.meta
  return (
    `You vet a source before a practice cites it in an article for its own clients.\n` +
    `Practice: ${i.practice || 'health practice'}${i.location ? `, in ${i.location}` : ''}.\n` +
    `Article: "${i.topic}".\n` +
    (i.sections?.length ? `Article section(s) this source was found for: ${i.sections.map((s) => `"${s}"`).join('; ')}.\n` : '') +
    `\nSOURCE\nTitle: ${m.title}\n` +
    (m.journal ? `Published in: ${m.journal}${m.year ? ` (${m.year})` : ''}\n` : '') +
    (m.pubTypes.length ? `Publication types: ${m.pubTypes.join(', ')}\n` : '') +
    `Address: ${m.url}\n` +
    (i.text ? `Abstract or opening:\n${i.text.slice(0, 3500)}\n` : '') +
    `\nFACTS TAKEN FROM IT (each with the sentence it rests on)\n` +
    i.facts.map((f, n) => `${n + 1}. ${f.fact}\n   sentence: "${f.quote}"`).join('\n') +
    `\n\nReturn ONLY this JSON object:\n` +
    `{"about": "<what the source is mainly about, at most 12 words>",\n` +
    ` "doc_type": "<one of: guideline | systematic review or meta-analysis | narrative review | clinical trial | observational study | case report | study protocol | laboratory or animal study | engineering or technology paper | patient information page | reference text | news, blog or opinion | other>",\n` +
    ` "population": "<who it studied or addresses, at most 8 words>",\n` +
    ` "facts_about": "<what the listed facts are about, at most 10 words>",\n` +
    ` "conclusion": "<its main message, at most 20 words>",\n` +
    ` "stance": "<supportive | neutral | critical>",\n` +
    ` "same_subject": <true|false>,\n` +
    ` "reader_match": <true|false>,\n` +
    ` "facts": [{"n": 1, "own": <true|false>, "common": <true|false>, "central": <true|false>}, ...one entry per fact]}\n\n` +
    `How to decide:\n` +
    `- stance is toward the practice's own profession and the care it offers, and it describes the source as a whole. "critical" means the source argues against this care, or was written to catalogue its harms, injuries or failures. One experiment showing that the care does not do one particular thing, or works by a different mechanism than people assume, is "neutral". A balanced page that lists both benefits and risks is "neutral".\n` +
    `- same_subject compares the facts with the SOURCE, never with the article. It is true when the source is about the same condition, treatment or body system as "facts_about", whether the source is broader or narrower: a review of low back pain is the same subject as a fact about sitting and back pain; a review of one warning sign is the same subject as facts about that warning sign. It is false only when the source was written about something else, such as a device, an app, a product, another disease or another profession's workplace, and the facts are incidental to it.\n` +
    `- reader_match is false only when the source's findings do not carry over to an ordinary adult reading this article: they come from children, from patients after surgery or in hospital care, from people with a specific disease the article is not about, or from a treatment of a different class, dose or pressure than a practice like this offers. Healthy adults, working adults and recreational or competitive athletes match. General patient guidance, warning signs and when-to-seek-care advice match by definition.\n` +
    `- own is true when the fact is the source's own finding, measurement, recommendation or statement of record. False when the sentence reports what other work found or what "is believed" (reference markers, "previous studies", "it is well accepted").\n` +
    `- common is true when the fact is general knowledge a clinician states without a study: a definition, a typical symptom, ordinary advice.\n` +
    `- central asks whether the fact lies inside the source's own subject. A reader who follows a link from this fact to this source should land on a page that covers it. It is true for any point the source makes while covering its own subject, even one of many and even when the abstract does not mention it: a mechanism explained in a review of that treatment, a safety finding in a review of that treatment, a figure a patient page gives about the body part or activity the page is about. It is false only when the fact is about a NEIGHBOURING thing the source touches in a sentence or two on the way to its real subject, or is a detail of how a study was run: a page about cold-water plunges that says in one line what heart rate variability is (false for that line); a review of a method used together with a second method, which opens by saying the first method works with ordinary exercise (false: that is another combination, and not what this review examined); a study of jump height that describes when its cuffs were taken off (false: a detail of its procedure).\n` +
    `- reader_match is also false when the facts describe how care is organised, paid for, packaged or regulated in a country other than the practice's own.`
  )
}

const asBool = (v: unknown): boolean => v === true || String(v).toLowerCase() === 'true'

export function parseCard(raw: string, factCount: number): SourceCard | null {
  const m = raw.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    const j = JSON.parse(m[0]) as Record<string, unknown>
    const stanceRaw = String(j.stance ?? '').toLowerCase().trim()
    const stance: Stance = stanceRaw === 'critical' ? 'critical' : stanceRaw === 'supportive' ? 'supportive' : 'neutral'
    const rows = Array.isArray(j.facts) ? (j.facts as Array<Record<string, unknown>>) : []
    const facts = Array.from({ length: factCount }, (_, i) => {
      const row = rows.find((r) => Number(r.n) === i + 1) ?? rows[i]
      // A fact the model did not rate is treated as the source's own, specific statement: the source-level checks still apply.
      // "central" defaults to true: a card written before the field existed, or a row without it, drops nothing on that ground.
      return row ? { own: asBool(row.own), common: asBool(row.common), central: row.central === undefined ? true : asBool(row.central) } : { own: true, common: false, central: true }
    })
    return {
      about: String(j.about ?? '').slice(0, 160),
      docType: String(j.doc_type ?? 'other').toLowerCase().trim(),
      population: String(j.population ?? '').slice(0, 120),
      conclusion: String(j.conclusion ?? '').slice(0, 240),
      stance,
      factsAbout: String(j.facts_about ?? '').slice(0, 120),
      sameSubject: asBool(j.same_subject),
      readerMatch: asBool(j.reader_match),
      facts,
    }
  } catch {
    return null
  }
}

// ── 3b. Is the fact what the source set out to cover ─────────────────────────

/**
 * The card's "central" answer shares one call with eight other questions, and on production it let through the
 * very cases it names (Veit's Gemini read, 2026-12-01): a review of discomfort during blood-flow-restriction
 * training linked for "it builds muscle", a review of that training combined with electrical stimulation linked
 * for what the training does alone, a page on cold plunges linked for what the parasympathetic system is. The
 * claims are true and the sources say them, in their opening lines. A reader who clicks lands on a source about
 * something else.
 *
 * So the question is asked again on its own: is this fact part of what the source set out to cover, or something
 * it states on the way there? A fact is linked to a source only when both answers say yes.
 */
export function focusPrompt(meta: SourceMeta, text: string | null, facts: Array<{ fact: string; quote: string }>): string {
  return (
    `A fact in an article will be linked to a source. A reader who clicks the link expects the source to be ABOUT that fact.\n` +
    `\nSOURCE\nTitle: ${meta.title}\n` +
    (meta.pubTypes.length ? `Publication types: ${meta.pubTypes.join(', ')}\n` : '') +
    `Kind: ${meta.family === 'paper' ? 'journal paper' : meta.family === 'reference' ? 'clinical reference text' : 'page of a health organization'}\n` +
    (text ? `Abstract or opening:\n${text.slice(0, 3500)}\n` : '') +
    `\nFACTS (each with the sentence of the source it rests on)\n` +
    facts.map((f, n) => `${n + 1}. ${f.fact}\n   sentence: "${f.quote}"`).join('\n') +
    `\n\nFor each fact answer one question: would a reader who clicks from this fact land on a source that is about it?\n` +
    `Answer true unless you are sure of the opposite. Most facts taken from a source are in focus.\n` +
    `- TRUE: anything the source says about its own subject, the one in its title. That includes the definition of that subject, how it works, its symptoms, causes, risks, advice, figures and warnings, and for a paper its results, conclusions and recommendations. A page titled with a body part, a condition, a habit or a treatment is in focus for every fact about that body part, condition, habit or treatment. A review is in focus for what it reports about the question in its title.\n` +
    `- FALSE, case one: the fact is about a DIFFERENT thing than the title names, which the source only explains in a clause or a line on the way. A page about cold-water plunges that says in passing what the parasympathetic nervous system is: false for that line (the page is about cold plunges, not about the nervous system).\n` +
    `- FALSE, case two, journal papers only: the paper asks a NARROWER question than the fact, and the fact is the general statement it opens with. A review of discomfort during a training method is not the source for the statement that the method builds muscle. A review of a method combined with a second method is not the source for what the first method does on its own.\n` +
    `- FALSE, case three: the source is about another condition or another kind of person altogether than the fact as it stands (a paper on relapse in addiction used for a statement about everyday self-care).\n` +
    `- A general title ("Current trends in…", "An overview of…", "Basics of…") makes everything the source reports about that field true.\n` +
    `\nReturn ONLY this JSON object: {"facts": [{"n": 1, "focus": <true|false>}, ...one entry per fact]}`
  )
}

/** One answer per fact; a fact the model did not rate counts as in focus, so a failed answer drops nothing. */
export function parseFocus(raw: string, factCount: number): boolean[] {
  const all = Array.from({ length: factCount }, () => true)
  const m = raw.match(/\{[\s\S]*\}/)
  if (!m) return all
  try {
    const rows = (JSON.parse(m[0]) as { facts?: Array<Record<string, unknown>> }).facts
    if (!Array.isArray(rows)) return all
    // Rows are matched by their number; only an answer without numbers is read by position.
    const numbered = rows.some((r) => Number.isFinite(Number(r.n)) && r.n !== undefined && r.n !== null)
    return all.map((_, i) => {
      const row = numbered ? rows.find((r) => Number(r.n) === i + 1) : rows[i]
      return row && row.focus !== undefined ? asBool(row.focus) : true
    })
  } catch {
    return all
  }
}

export const NOT_IN_FOCUS = 'background in this source, not what it set out to cover'

// ── 4. The verdicts ──────────────────────────────────────────────────────────

/** Whether the source may be cited at all. null = yes. */
export function sourceRejection(meta: SourceMeta, card: SourceCard | null): string | null {
  if (meta.family === 'paper') {
    const typed = classifyPaper(meta.pubTypes, meta.title)
    if (typed.reject) return typed.reject
  }
  if (!card) return null // the judge failed: the deterministic checks stand alone
  if (meta.family === 'paper' && REJECT_DOC_TYPES[card.docType]) return REJECT_DOC_TYPES[card.docType]
  if (card.stance === 'critical') return "critical of the practice's own profession"
  if (!card.sameSubject) return `about something else (${card.about || 'another subject'})`
  if (!card.readerMatch) return `covers a different group or treatment (${card.population || 'another population'})`
  return null
}

export type FactUse = 'cite' | 'cite-as-finding' | 'drop'

/**
 * What a fact from an accepted source may be used for.
 *  - a single study: only its own finding, written as that finding
 *  - a review, guideline, reference text or authority page: its statements,
 *    common knowledge included
 */
/** Publication types that say a paper reports its own measurements on its own group of people. */
const STUDY_PUB_TYPES = new Set([
  'clinical trial', 'randomized controlled trial', 'controlled clinical trial', 'pragmatic clinical trial', 'equivalence trial', 'adaptive clinical trial',
  'clinical trial, phase i', 'clinical trial, phase ii', 'clinical trial, phase iii', 'clinical trial, phase iv', 'clinical study', 'observational study',
  'comparative study', 'multicenter study', 'evaluation study', 'validation study', 'twin study',
])
const STUDY_DOC_RE = /\b(?:clinical trial|trial|observational study|cohort|cross-sectional|case-control|survey)\b/i
const SYNTHESIS_DOC_RE = /\b(?:review|meta-analysis|guideline|overview|commentary|consensus|position statement)\b/i

/**
 * Is this paper one study, a synthesis, or not known? PubMed files many papers as a plain "Journal Article",
 * and a paper that is not marked as a review used to count as a single study. Fifth production versions
 * (2026-12-04): an expert-opinion review of training guidelines, filed as "Journal Article", came to the writer
 * as "(One study, in athletes and individuals in rehabilitation.)", and the article spoke three times of a
 * "study group" that never existed. A paper is now a single study only on evidence: a publication type that
 * says so, or the source card's own reading of its abstract. What the card reads as a review is a review.
 */
export function paperKind(meta: SourceMeta, card: SourceCard | null): 'study' | 'synthesis' | 'unknown' {
  if (classifyPaper(meta.pubTypes, meta.title).cls === 'synthesis') return 'synthesis'
  if (meta.pubTypes.some((t) => STUDY_PUB_TYPES.has(t.toLowerCase().trim()))) return 'study'
  const doc = card?.docType ?? ''
  if (SYNTHESIS_DOC_RE.test(doc)) return 'synthesis'
  if (STUDY_DOC_RE.test(doc)) return 'study'
  return 'unknown'
}

export function factUse(meta: SourceMeta, card: SourceCard | null, index: number, quote: string): { use: FactUse; reason: string | null } {
  const kind = meta.family === 'paper' ? paperKind(meta, card) : 'synthesis'
  // A paper of unknown kind is held to a study's limits (only what it found itself), without being called one.
  const isStudy = kind !== 'synthesis'
  const row = card?.facts[index]
  // Whatever the source is, a fact it only mentions in passing is not cited to it (bench 5: a definition of heart
  // rate variability linked to a page on cold plunges; a review's opening sentence cited as the review's finding).
  if (row && !row.central) return { use: 'drop', reason: 'mentioned in passing, not what the source is about' }
  if (!isStudy) return { use: 'cite', reason: null }
  if (quoteCitesOthers(quote) || (row && !row.own)) return { use: 'drop', reason: 'the study is reporting what others found' }
  if (row?.common) return { use: 'drop', reason: 'common knowledge, not this study’s finding' }
  // Only a paper known to be one study carries "(One study, in …)" to the writer.
  return { use: kind === 'study' ? 'cite-as-finding' : 'cite', reason: null }
}

// ── 5. Live lookups ──────────────────────────────────────────────────────────

export interface FitnessDeps {
  /** PubMed's record for a paper address: types, title, journal, year. null = not a PubMed paper or lookup failed. */
  paperRecord: (url: string) => Promise<{ pmid: string; title: string; pubTypes: string[]; journal: string | null; year: number | null } | null>
  abstract: (pmid: string) => Promise<string | null>
  judge: (prompt: string) => Promise<{ text: string; cost: number; tokens: { input: number; output: number } }>
  /** The focus question, asked on its own. Without it the focus check does not run. */
  focus?: (prompt: string, kind?: SourceMeta['family']) => Promise<{ text: string; cost: number; tokens: { input: number; output: number } }>
}

/** NCBI answers 429 under load; a paper's record decides whether it is cited, so try three times. */
async function getJson(url: string): Promise<unknown> {
  let last: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await ncbiQueue(() => fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) }))
      if (res.ok) return await res.json()
      last = new Error(`${res.status} ${url}`)
    } catch (err) {
      last = err
    }
    await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)))
  }
  throw last
}

interface Esummary {
  result?: Record<string, { title?: string; pubtype?: string[]; fulljournalname?: string; source?: string; pubdate?: string; articleids?: Array<{ idtype?: string; value?: string }> }>
}

async function lookupPaperRecord(url: string): ReturnType<FitnessDeps['paperRecord']> {
  const id = identifyUrl(url)
  if (!id || id.kind === 'doi') return null
  try {
    let pmid = id.kind === 'pubmed' ? id.id : null
    if (id.kind === 'pmc') {
      const j = (await getJson(`${NCBI_BASE}/esummary.fcgi?db=pmc&id=${id.id}&retmode=json${ncbiKey()}`)) as Esummary
      pmid = j.result?.[id.id]?.articleids?.find((a) => a.idtype === 'pmid')?.value ?? null
      if (!pmid || pmid === '0') {
        const title = j.result?.[id.id]?.title
        return title ? { pmid: '', title, pubTypes: [], journal: j.result?.[id.id]?.fulljournalname ?? j.result?.[id.id]?.source ?? null, year: null } : null
      }
    }
    if (!pmid) return null
    const j = (await getJson(`${NCBI_BASE}/esummary.fcgi?db=pubmed&id=${pmid}&retmode=json${ncbiKey()}`)) as Esummary
    const r = j.result?.[pmid]
    if (!r?.title) return null
    const year = Number((r.pubdate ?? '').slice(0, 4))
    return { pmid, title: r.title, pubTypes: r.pubtype ?? [], journal: r.fulljournalname ?? r.source ?? null, year: Number.isFinite(year) && year > 1900 ? year : null }
  } catch (err) {
    logger.warn({ url, err }, '[source-fitness] paper record lookup failed')
    return null
  }
}

/** A paper is looked up once per process: the type check and the source card ask for the same record. */
const recordCache = new Map<string, ReturnType<FitnessDeps['paperRecord']>>()

export const liveFitnessDeps: FitnessDeps = {
  paperRecord(url) {
    const hit = recordCache.get(url)
    if (hit) return hit
    if (recordCache.size > 2000) recordCache.clear()
    const p = lookupPaperRecord(url).then((r) => {
      if (!r) recordCache.delete(url) // a failed lookup is retried next time
      return r
    })
    recordCache.set(url, p)
    return p
  },
  async abstract(pmid) {
    if (!pmid) return null
    try {
      const res = await ncbiQueue(() => fetch(`${NCBI_BASE}/efetch.fcgi?db=pubmed&id=${pmid}&rettype=abstract&retmode=text${ncbiKey()}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(TIMEOUT_MS) }))
      if (!res.ok) return null
      const t = (await res.text()).replace(/\s+/g, ' ').trim()
      return t.length > 80 ? t : null
    } catch {
      return null
    }
  },
  judge: (prompt) => askGemini(FIT_MODEL, prompt, 900),
  // Room for a model that thinks before it answers: a cut-off answer would read as "everything is in focus".
  focus: (prompt, kind) => askGemini(kind === 'paper' ? FOCUS_MODEL_PAPERS : FOCUS_MODEL, prompt, 4000),
}

async function askGemini(model: string, prompt: string, maxOutputTokens: number): Promise<{ text: string; cost: number; tokens: { input: number; output: number } }> {
  const key = await getSystemApiKey('gemini')
  if (!key) throw new Error('No Gemini key')
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens, temperature: 0, responseMimeType: 'application/json' } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Gemini ${res.status}`)
  const j = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; cachedContentTokenCount?: number } }
  const text = (j.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('')
  const input = j.usageMetadata?.promptTokenCount ?? 0
  const output = (j.usageMetadata?.candidatesTokenCount ?? 0) + (j.usageMetadata?.thoughtsTokenCount ?? 0)
  return { text, cost: meteredCost('gemini', model, input, output, 0, j.usageMetadata?.cachedContentTokenCount ?? 0), tokens: { input, output } }
}

// ── 6. One source, start to finish ───────────────────────────────────────────

export interface Assessment {
  meta: SourceMeta
  card: SourceCard | null
  /** null = the source may be cited. */
  rejected: string | null
  facts: Array<{ use: FactUse; reason: string | null }>
  /** The focus answer per fact, when the check ran. */
  focus?: boolean[]
  cost: number
  tokens: { input: number; output: number }
}

export async function assessSource(
  input: { url: string; title: string; practice: string; location?: string; topic: string; sections?: string[]; facts: Array<{ fact: string; quote: string }>; text?: string | null },
  deps: FitnessDeps = liveFitnessDeps,
): Promise<Assessment> {
  const family = sourceFamily(input.url)
  const rec = family === 'paper' ? await deps.paperRecord(input.url) : null
  const meta: SourceMeta = { url: input.url, family, title: rec?.title || input.title, pubTypes: rec?.pubTypes ?? [], journal: rec?.journal ?? null, year: rec?.year ?? null, pmid: rec?.pmid || null }
  const dropAll = (reason: string): Assessment => ({ meta, card: null, rejected: reason, facts: input.facts.map(() => ({ use: 'drop' as const, reason })), cost: 0, tokens: { input: 0, output: 0 } })

  // PubMed holds a record for every PubMed and PMC address. Without it the paper's type is unknown, so it is not cited.
  const listed = identifyUrl(input.url)
  if (listed && listed.kind !== 'doi' && !rec) return dropAll('could not be vetted')

  // The type check costs nothing: a case report never reaches the model.
  if (family === 'paper') {
    const typed = classifyPaper(meta.pubTypes, meta.title)
    if (typed.reject) return dropAll(typed.reject)
  }

  // A search snippet is too little to judge a paper by: read its abstract unless the caller already holds real text.
  const held = input.text && input.text.length > 400 ? input.text : null
  const text = held ?? (meta.pmid ? await deps.abstract(meta.pmid) : null) ?? input.text ?? null
  let card: SourceCard | null = null
  let cost = 0
  const tokens = { input: 0, output: 0 }
  // The focus question runs beside the card; whatever it costs is counted, whatever fails drops nothing.
  // A reader who clicks a link sees the page's title, so a page of a health organization is judged by its title
  // alone. Shown the page's opening as well, the model called everything the page mentions its subject: the
  // third production versions (2026-12-03) linked "the parasympathetic nervous system is your rest-and-digest
  // side" to a page on stopping heart palpitations, although this question, asked on the title, rejects it. The
  // check had been tuned and measured on titles only (the replay holds no page text). A paper keeps its abstract:
  // its title alone does not say what it found.
  const focusText = meta.family === 'paper' ? text : null
  const focusRun = deps.focus
    ? deps.focus(focusPrompt(meta, focusText, input.facts), meta.family).catch((err) => {
        logger.warn({ url: input.url, err }, '[source-fitness] focus check failed')
        return null
      })
    : Promise.resolve(null)
  try {
    const r = await deps.judge(cardPrompt({ practice: input.practice, location: input.location, topic: input.topic, sections: input.sections, meta, text, facts: input.facts }))
    cost = r.cost
    tokens.input = r.tokens.input
    tokens.output = r.tokens.output
    card = parseCard(r.text, input.facts.length)
    if (!card) logger.warn({ url: input.url, raw: r.text.slice(0, 200) }, '[source-fitness] card unparseable')
  } catch (err) {
    logger.warn({ url: input.url, err }, '[source-fitness] judge failed')
  }
  const f = await focusRun
  if (f) {
    cost += f.cost
    tokens.input += f.tokens.input
    tokens.output += f.tokens.output
  }
  const focus = f ? parseFocus(f.text, input.facts.length) : undefined
  // A paper nobody could vet is not cited; a page on an approved authority site is.
  if (!card && family === 'paper') return { ...dropAll('could not be vetted'), cost, tokens }

  const rejected = sourceRejection(meta, card)
  if (rejected) return { meta, card, rejected, facts: input.facts.map(() => ({ use: 'drop' as const, reason: rejected })), focus, cost, tokens }
  const facts = input.facts.map((fact, i) => {
    const use = factUse(meta, card, i, fact.quote)
    return use.use !== 'drop' && focus && !focus[i] ? { use: 'drop' as const, reason: NOT_IN_FOCUS } : use
  })
  return { meta, card, rejected: null, facts, focus, cost, tokens }
}
