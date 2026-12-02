/**
 * Source verification (bench B15, 2026-11-09).
 *
 * B14 shipped a sciatica article whose "70% of herniations resorb" statistic
 * linked to a dermatology paper: the research step (Gemini) typed a PubMed id
 * from memory, step 12 typed a different wrong id for the same paper, and the
 * citation validator only checked that the URL was alive. A second claim was
 * attributed to the RACGP with the RACGP homepage as its "source", and the
 * inserter then attached the one RACGP page in the pool (a different
 * guideline) to it.
 *
 * This module makes the FACT the unit of citation and checks IDENTITY, not
 * liveness:
 *  - parseFactTags(): the step-7/8 feeds carry
 *      [Source: <institution or author>, <publisher>, <year>, <URL>]
 *    after each fact; the fact text and the tag are extracted together.
 *  - A root/homepage URL is not a source (dropped; the fact stays, unlinked).
 *  - PubMed / PMC / DOI URLs are resolved through the NCBI and Crossref APIs
 *    and the real title is compared with the fact by content-term overlap.
 *    Mismatch → repair by title search (PubMed first, Crossref second) → or
 *    the URL is dropped.
 *  - Other URLs: the page <title> is fetched and compared the same way;
 *    pages that block bots stay "unchecked" (liveness check still applies).
 *  - anchorFactSources(): deterministic linking of each verified source to
 *    the article sentence that states its fact, so the LLM inserter never
 *    guesses relevance for fact-backed links.
 *
 * Everything here is fail-soft: any network or parse failure leaves the fact
 * as it was (minus an unverifiable URL) and never throws.
 */
import { siteOf } from './voice/facts'
import { logger } from '../lib/logger'
import { fetchPageTitle, isCitable, sourceTier } from './citation-policy'

export interface FactTag {
  /** Plain text of the fact the tag belongs to (markdown stripped, ≤ 600 chars). */
  fact: string
  /** Raw inner text of the tag, without "[Source:" and "]". */
  inner: string
  institution: string
  publisher: string
  year: string
  url: string | null
  /** Offsets of the whole "[Source: …]" tag in the input text. */
  start: number
  end: number
  /** Offset where this fact's block begins (after the previous blank line or tag). */
  factStart: number
}

export type SourceStatus = 'verified' | 'repaired' | 'grounded' | 'retrieved' | 'unchecked' | 'dropped'

export interface FactSource {
  fact: string
  url: string
  title: string
  status: Exclude<SourceStatus, 'dropped'> | 'fill'
  /** B16 support check: the sentence of the source that states the fact (empty when unknown). */
  quote?: string
  verdict?: 'supported' | 'partial' | 'unsupported' | 'unknown'
}

/** B16: a grounding support = a span of the research text and the real pages Google retrieved for it. */
export interface GroundingSupportPages {
  text: string
  urls: string[]
}

export type SupportChecker = (fact: string, url: string) => Promise<{ verdict: 'supported' | 'partial' | 'unsupported' | 'unknown'; quote: string; cost: number }>

/** B21: a fact the retrieval researcher extracted from a page it chose, with the verbatim sentence. */
export interface RetrievedFactRecord {
  fact: string
  url: string
  title: string
  quote: string
}

export interface VerifyOptions {
  supports?: GroundingSupportPages[]
  /** When given, every surviving URL is checked for support and the rulings apply. */
  support?: SupportChecker
  /** B21: retrieval facts. Identity is by construction (the URL was attached by code to the page the
   * fact was read from), so the title gate and the LLM judge are skipped; the quote is checked
   * against the page text deterministically when the page is readable. */
  retrieved?: RetrievedFactRecord[]
  /** true = quote found in the page, false = not found, null = page unreadable. */
  quoteCheck?: (quote: string, url: string) => Promise<boolean | null>
  /** Account vertical: 'azavea' admits business/regulatory hosts (citation-policy BUSINESS_HOSTS). */
  vertical?: string | null
}

export interface VerifyResult {
  text: string
  sources: FactSource[]
  stats: {
    tags: number
    verified: number
    repaired: number
    grounded: number
    retrieved: number
    unchecked: number
    dropped: number
    root: number
    obs: number
    supportChecked: number
    unlinkedQualitative: number
    figureDropped: number
    supportCost: number
  }
}

const TAG_RE = /\[Source:\s*([^\]]*)\]/g
const IDENTIFIER_HOST_RE = /^https?:\/\/(www\.)?(pubmed\.ncbi\.nlm\.nih\.gov|pmc\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov\/pmc|doi\.org|dx\.doi\.org)/i
export const BOT_WALL_RE = /checking your browser|recaptcha|just a moment|access denied|attention required|are you a human|verify you are|403 forbidden|cloudflare/i

const STOP = new Set(
  'the a an and or of to in on for with by from at as is are was were be been being that this these those it its their there here than then into over under about after before between during without within while when where which who whom whose what why how all any each some most more less few many much very also only just not no yes can could may might will would shall should must do does did done have has had having per vs versus among around across along through toward towards upon via own same other another such both either neither one two three four five six seven eight nine ten first second third new old high low large small long short early late often usually rarely sometimes never always people person patient patients adults adult study studies trial trials review reviews analysis data results findings found reported showed shows show report year years'.split(/\s+/),
)

/** Content terms: lower-case, ≥ 4 letters, not stopwords, light plural strip. */
export function contentTerms(s: string): Set<string> {
  const out = new Set<string>()
  for (const w of s.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/[\s-]+/)) {
    if (w.length < 4 || STOP.has(w) || /^\d+$/.test(w)) continue
    out.add(w.endsWith('ies') ? w.slice(0, -3) + 'y' : w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)
  }
  return out
}

/** Overlap of a candidate title with a fact: shared content terms and the share of the title covered. */
export function termOverlap(title: string, fact: string): { shared: number; ratio: number; terms: string[] } {
  const t = contentTerms(title)
  const f = contentTerms(fact)
  const terms = [...t].filter((x) => f.has(x))
  return { shared: terms.length, ratio: t.size ? terms.length / t.size : 0, terms }
}

/** A title "covers" a fact when they share at least two content terms, or one that is a third of a short title. */
export function titleCoversFact(title: string, fact: string): boolean {
  const o = termOverlap(title, fact)
  return o.shared >= 2 || (o.shared === 1 && o.ratio >= 0.34)
}

export function isRootUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return (u.pathname === '/' || u.pathname === '') && !u.search
  } catch {
    return true
  }
}

function stripMarkdown(s: string): string {
  return s
    .replace(/\*\*|__|`/g, '')
    .replace(/^\s*(?:[-*•]|\d+[.)])\s*/gm, '')
    .replace(/^#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Extract the facts and their source tags from a research-step output. */
export function parseFactTags(text: string): FactTag[] {
  const tags: FactTag[] = []
  let prevEnd = 0
  for (const m of text.matchAll(TAG_RE)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    // The fact is the text since the previous tag, trimmed to the last block (after a blank line or heading).
    let before = text.slice(prevEnd, start)
    let factStart = prevEnd
    for (const bm of before.matchAll(/\n\s*\n/g)) factStart = prevEnd + (bm.index ?? 0) + bm[0].length
    before = text.slice(factStart, start)
    // Drop a leading bold heading line ("**1. Title**") when a body line follows it.
    const lines = before.split('\n').map((l) => l.trim()).filter(Boolean)
    if (lines.length > 1 && /^\*\*.*\*\*$/.test(lines[0])) lines.shift()
    const fact = stripMarkdown(lines.join(' ')).slice(-600)
    const inner = m[1].trim()
    const urlMatch = inner.match(/https?:\/\/\S+/i)
    const url = urlMatch ? urlMatch[0].replace(/[),.;]+$/, '') : null
    const fields = inner
      .replace(/https?:\/\/\S+/i, '')
      .split(',')
      .map((f) => f.trim())
      .filter(Boolean)
    tags.push({
      fact,
      inner,
      institution: fields[0] ?? '',
      publisher: fields[1] ?? '',
      year: fields.find((f) => /^(19|20)\d\d$/.test(f)) ?? '',
      url,
      start,
      end,
      factStart,
    })
    prevEnd = end
  }
  return tags
}

// ── Identifier resolvers ──────────────────────────────────────────────────────

export const NCBI_BASE = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils'
const CROSSREF_BASE = 'https://api.crossref.org'
const TIMEOUT_MS = 8_000
const UA = 'OmniplyCitations/1.0 (+https://omniply.io; mailto:ops@omniply.io)'

// NCBI allows 3 requests/s without a key (10 with NCBI_API_KEY). Serialize.
let ncbiChain: Promise<unknown> = Promise.resolve()
const NCBI_GAP_MS = process.env.NCBI_API_KEY ? 120 : 400
export function ncbiQueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = ncbiChain.then(() => new Promise((r) => setTimeout(r, NCBI_GAP_MS))).then(fn)
  ncbiChain = run.catch(() => undefined)
  return run
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!res.ok) throw new Error(`${res.status} ${url}`)
  return res.json()
}

export function ncbiKey(): string {
  return process.env.NCBI_API_KEY ? `&api_key=${process.env.NCBI_API_KEY}` : ''
}

export function identifyUrl(url: string): { kind: 'pubmed' | 'pmc' | 'doi'; id: string } | null {
  try {
    const u = new URL(url)
    const host = u.hostname.replace(/^www\./, '')
    if (host === 'pubmed.ncbi.nlm.nih.gov') {
      const m = u.pathname.match(/^\/(\d{5,9})\/?$/)
      return m ? { kind: 'pubmed', id: m[1] } : null
    }
    if (host === 'pmc.ncbi.nlm.nih.gov' || (host === 'ncbi.nlm.nih.gov' && /\/pmc\//.test(u.pathname))) {
      const m = u.pathname.match(/PMC(\d+)/i)
      return m ? { kind: 'pmc', id: m[1] } : null
    }
    if (host === 'doi.org' || host === 'dx.doi.org') {
      const doi = decodeURIComponent(u.pathname.replace(/^\//, ''))
      return /^10\.\d{4,9}\//.test(doi) ? { kind: 'doi', id: doi } : null
    }
    return null
  } catch {
    return null
  }
}

export interface Resolvers {
  pubmedTitle: (id: string) => Promise<string | null>
  pmcTitle: (id: string) => Promise<string | null>
  doiTitle: (doi: string) => Promise<string | null>
  pubmedSearch: (query: string) => Promise<Array<{ id: string; title: string }>>
  pageTitle: (url: string) => Promise<string | null>
}

export const liveResolvers: Resolvers = {
  async pubmedTitle(id) {
    try {
      const j = (await ncbiQueue(() => getJson(`${NCBI_BASE}/esummary.fcgi?db=pubmed&id=${id}&retmode=json${ncbiKey()}`))) as { result?: Record<string, { title?: string }> }
      return j.result?.[id]?.title ?? null
    } catch {
      return null
    }
  },
  async pmcTitle(id) {
    try {
      const j = (await ncbiQueue(() => getJson(`${NCBI_BASE}/esummary.fcgi?db=pmc&id=${id}&retmode=json${ncbiKey()}`))) as { result?: Record<string, { title?: string }> }
      return j.result?.[id]?.title ?? null
    } catch {
      return null
    }
  },
  async doiTitle(doi) {
    try {
      const j = (await getJson(`${CROSSREF_BASE}/works/${encodeURIComponent(doi)}`)) as { message?: { title?: string[] } }
      return j.message?.title?.[0] ?? null
    } catch {
      return null
    }
  },
  async pubmedSearch(query) {
    try {
      const s = (await ncbiQueue(() => getJson(`${NCBI_BASE}/esearch.fcgi?db=pubmed&retmax=4&sort=relevance&retmode=json&term=${encodeURIComponent(query)}${ncbiKey()}`))) as { esearchresult?: { idlist?: string[] } }
      const ids = s.esearchresult?.idlist ?? []
      if (ids.length === 0) return []
      const j = (await ncbiQueue(() => getJson(`${NCBI_BASE}/esummary.fcgi?db=pubmed&id=${ids.join(',')}&retmode=json${ncbiKey()}`))) as { result?: Record<string, { title?: string }> }
      return ids.map((id) => ({ id, title: j.result?.[id]?.title ?? '' })).filter((x) => x.title)
    } catch {
      return []
    }
  },
  pageTitle: fetchPageTitle,
}

/** Build a search query from the fact: its most specific content terms. */
export function factQuery(fact: string, max = 8): string {
  return [...contentTerms(fact)].slice(0, max).join(' ')
}

/** Does this tag look like a paper (journal / author) rather than an institution page? */
export function looksLikePaper(tag: FactTag): boolean {
  const blob = `${tag.institution} ${tag.publisher}`
  if (tag.url && identifyUrl(tag.url)) return true
  return /\b(journal|j\.|lancet|bmj|jama|spine|medicine|review|surgery|therapy|research|science|plos|cochrane|et al|physiotherapy|rheumatology|orthop|neurolog|pain)\b/i.test(blob) && !/\b(college|association|department|institute of health|ministry|government|foundation|clinic|hospital|health publishing|healthdirect|nhs|cdc|who)\b/i.test(blob)
}

/** A repair must be unambiguous: the found title shares most of its content
 *  terms with the fact (not just the topic words). Live check 2026-11-09: a
 *  looser rule accepted a 1970s surgical book chapter for a resorption
 *  statistic because "herniated lumbar disc" matched, which is exactly the
 *  failure this module exists to stop. */
function repairAcceptable(title: string, fact: string): boolean {
  const o = termOverlap(title, fact)
  return o.shared >= 4 || (o.shared >= 3 && o.ratio >= 0.5)
}

/** PubMed only (medical facts; Crossref returns books and chapters that match on topic words). Two
 *  query widths: NCBI ANDs every term, so a long query often returns nothing. */
async function repairByTitle(tag: FactTag, r: Resolvers): Promise<{ url: string; title: string } | null> {
  for (const width of [6, 4]) {
    const q = factQuery(tag.fact, width)
    if (!q) return null
    const pm = await r.pubmedSearch(q)
    const best = pm
      .map((c) => ({ ...c, o: termOverlap(c.title, tag.fact) }))
      .sort((a, b) => b.o.shared - a.o.shared || b.o.ratio - a.o.ratio)[0]
    if (best && repairAcceptable(best.title, tag.fact)) {
      return { url: `https://pubmed.ncbi.nlm.nih.gov/${best.id}/`, title: best.title }
    }
    if (pm.length > 0) return null // results came back and none fit: do not widen into noise
  }
  return null
}

function rebuildTag(tag: FactTag, url: string | null): string {
  const fields = [tag.institution, tag.publisher, tag.year].filter(Boolean)
  if (url) fields.push(url)
  return `[Source: ${fields.join(', ')}]`
}

/** Check one URL against a fact: identity for identifiers, page title otherwise. */
async function checkUrlForFact(
  url: string,
  tag: FactTag,
  r: Resolvers,
  ctx: Record<string, unknown>,
): Promise<{ ok: boolean; title: string; status: 'verified' | 'unchecked' }> {
  const ident = identifyUrl(url)
  if (ident) {
    const resolved = ident.kind === 'pubmed' ? await r.pubmedTitle(ident.id) : ident.kind === 'pmc' ? await r.pmcTitle(ident.id) : await r.doiTitle(ident.id)
    if (resolved && titleCoversFact(resolved, tag.fact)) return { ok: true, title: resolved, status: 'verified' }
    logger.info({ ...ctx, url, resolved: resolved?.slice(0, 90) ?? null, fact: tag.fact.slice(0, 90) }, '[source-verify] identifier does not match its fact')
    return { ok: false, title: '', status: 'unchecked' }
  }
  // A PubMed / PMC / DOI URL without an identifier (a search-results page, a
  // malformed id) is not a specific page and cannot be verified: reject.
  if (IDENTIFIER_HOST_RE.test(url)) {
    logger.info({ ...ctx, url }, '[source-verify] identifier host without an identifier (search page?)')
    return { ok: false, title: '', status: 'unchecked' }
  }
  const fetched = await r.pageTitle(url)
  // A bot wall is not a title: NCBI Bookshelf (StatPearls) answers with a
  // reCAPTCHA page, Cloudflare with "Just a moment". Treat as unchecked.
  const pageTitle = fetched !== null && BOT_WALL_RE.test(fetched) ? null : fetched
  if (pageTitle === null) return { ok: true, title: `${tag.institution}${tag.publisher ? `, ${tag.publisher}` : ''}`, status: 'unchecked' }
  if (titleCoversFact(pageTitle, tag.fact) || titleCoversFact(pageTitle, `${tag.institution} ${tag.publisher}`)) return { ok: true, title: pageTitle, status: 'verified' }
  logger.info({ ...ctx, url, pageTitle: pageTitle.slice(0, 90), fact: tag.fact.slice(0, 90) }, '[source-verify] page title does not match its fact')
  return { ok: false, title: '', status: 'unchecked' }
}

/** Pages Google retrieved for the span that carries this fact (B16). */
export function groundedCandidates(tag: FactTag, supports: GroundingSupportPages[]): string[] {
  const out: string[] = []
  for (const sp of supports) {
    const o = termOverlap(sp.text, tag.fact)
    if (o.shared >= 3 || (o.shared >= 2 && o.ratio >= 0.5)) for (const u of sp.urls) if (u && !out.includes(u)) out.push(u)
  }
  return out
}

/** B21: the retrieval record for a tag (same URL, same fact up to whitespace/case). */
function findRetrieved(tag: FactTag, recs?: RetrievedFactRecord[]): RetrievedFactRecord | undefined {
  if (!recs?.length || !tag.url) return undefined
  const u = tag.url.trim().replace(/\/$/, '')
  const f = tag.fact.toLowerCase().replace(/\s+/g, ' ').trim()
  return recs.find((r) => r.url.trim().replace(/\/$/, '') === u && r.fact.toLowerCase().replace(/\s+/g, ' ').trim() === f)
}

/**
 * Verify every source tag in a research output. Returns the rewritten text
 * (verified, grounded or repaired URLs kept, unverifiable URLs removed,
 * unsupported figure facts removed) and the fact→source pairs the inserter
 * may link.
 */
export async function verifyFactSources(
  text: string,
  ctx: Record<string, unknown> = {},
  r: Resolvers = liveResolvers,
  opts: VerifyOptions = {},
): Promise<VerifyResult> {
  const stats: VerifyResult['stats'] = { tags: 0, verified: 0, repaired: 0, grounded: 0, retrieved: 0, unchecked: 0, dropped: 0, root: 0, obs: 0, supportChecked: 0, unlinkedQualitative: 0, figureDropped: 0, supportCost: 0 }
  const sources: FactSource[] = []
  if (!text) return { text, sources, stats }
  let tags: FactTag[]
  try {
    tags = parseFactTags(text)
  } catch {
    return { text, sources, stats }
  }
  stats.tags = tags.length
  if (tags.length === 0) return { text, sources, stats }

  const edits: Array<{ start: number; end: number; replacement: string }> = []
  for (const tag of tags) {
    if (/^\s*OBS\b/i.test(tag.inner) || /\[OBS\]/.test(tag.inner)) {
      stats.obs++
      continue
    }
    let url: string | null = null
    let title = ''
    let status: SourceStatus = 'dropped'
    let retrievedQuote = ''

    // 0. B21: a retrieval fact — the page is the one it was read from. Keep it on its own
    //    provenance; only a quote demonstrably absent from a readable page fails it.
    const rec = tag.url ? findRetrieved(tag, opts.retrieved) : undefined
    if (rec && isCitable(rec.url, opts.vertical)) {
      url = rec.url
      title = rec.title
      status = 'retrieved'
      retrievedQuote = rec.quote
    }

    // 1. The model's own URL, if it survives identity.
    if (!url && tag.url && isRootUrl(tag.url)) stats.root++
    if (!url && tag.url && !isRootUrl(tag.url) && isCitable(tag.url, opts.vertical)) {
      try {
        const c = await checkUrlForFact(tag.url, tag, r, ctx)
        if (c.ok) {
          url = tag.url
          title = c.title
          status = c.status
        }
      } catch (err) {
        logger.warn({ ...ctx, url: tag.url, err }, '[source-verify] resolver failed, treating as unchecked')
        url = tag.url
        title = tag.institution
        status = 'unchecked'
      }
    }

    // 2. Pages Google actually retrieved for this span (grounding supports).
    if (!url && opts.supports?.length) {
      for (const cand of groundedCandidates(tag, opts.supports)) {
        if (isRootUrl(cand) || !isCitable(cand, opts.vertical)) continue
        try {
          const c = await checkUrlForFact(cand, tag, r, ctx)
          if (c.ok) {
            url = cand
            title = c.title
            status = 'grounded'
            break
          }
        } catch {
          /* next candidate */
        }
      }
    }

    // 3. Title search on PubMed for any fact still without a source (strict match; B18: no longer
    //    limited to paper-like tags — this is the fact-driven fill).
    if (!url) {
      try {
        const fixed = await repairByTitle(tag, r)
        if (fixed) {
          url = fixed.url
          title = fixed.title
          status = 'repaired'
          logger.info({ ...ctx, url, title: title.slice(0, 90), fact: tag.fact.slice(0, 90) }, '[source-verify] source repaired by title search')
        }
      } catch (err) {
        logger.warn({ ...ctx, err }, '[source-verify] repair search failed')
      }
    }

    // 4. Support check and the rulings: qualitative loses the link, figure is dropped.
    let removeFact = false
    let quote = ''
    let verdict: FactSource['verdict'] | undefined
    if (url && status === 'retrieved') {
      quote = retrievedQuote
      verdict = 'unknown'
      if (opts.quoteCheck && retrievedQuote) {
        const found = await opts.quoteCheck(retrievedQuote, url)
        if (found === true) verdict = 'supported'
        if (found === false) {
          const figure = isFigureFactLocal(tag.fact)
          logger.info({ ...ctx, url, figure, fact: tag.fact.slice(0, 90) }, '[source-verify] retrieval quote not found in its page')
          if (figure) {
            removeFact = true
            stats.figureDropped++
          } else {
            url = null
            stats.unlinkedQualitative++
          }
        }
      }
    } else if (url && opts.support) {
      const figure = isFigureFactLocal(tag.fact)
      const sup = await opts.support(tag.fact, url)
      stats.supportChecked++
      stats.supportCost += sup.cost
      verdict = sup.verdict
      quote = sup.quote
      // B18 rule for sources nobody could read: keep only an authority-tier page that
      // grounding supplied (Google retrieved it for this very fact); drop otherwise.
      const unreadable = sup.verdict === 'unknown' && !(status === 'grounded' && sourceTier(url, opts.vertical) !== 'rejected')
      const fails = sup.verdict === 'unsupported' || (figure && sup.verdict === 'partial') || unreadable
      if (fails) {
        logger.info({ ...ctx, url, verdict: sup.verdict, figure, fact: tag.fact.slice(0, 90) }, '[source-verify] source does not support its fact')
        if (figure) {
          removeFact = true
          stats.figureDropped++
        } else {
          url = null
          stats.unlinkedQualitative++
        }
      }
    }

    if (removeFact) {
      edits.push({ start: tag.factStart, end: tag.end, replacement: '' })
      continue
    }
    if (url && status !== 'dropped') {
      sources.push({ fact: tag.fact, url, title, status, quote, verdict })
      stats[status]++
    } else {
      status = 'dropped'
      stats.dropped++
    }
    const replacement = rebuildTag(tag, url && status !== 'dropped' ? url : null)
    if (replacement !== text.slice(tag.start, tag.end)) edits.push({ start: tag.start, end: tag.end, replacement })
  }

  let out = text
  for (let i = edits.length - 1; i >= 0; i--) {
    const e = edits[i]
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end)
  }
  out = out.replace(/\n{3,}/g, '\n\n')
  return { text: out, sources, stats }
}

const NUMBER_WORDS_RE =
  /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|half|third|quarter|double|twice|threefold|fourfold)\b/i

/** A fact that carries a quantity (digits other than a lone year, a percentage, a number word). */
export function isFigureFactLocal(fact: string): boolean {
  const digits = fact.match(/\d+(?:[.,]\d+)?/g) ?? []
  if (digits.some((d) => !/^(19|20)\d\d$/.test(d))) return true
  if (/%|percent|per cent/i.test(fact)) return true
  return NUMBER_WORDS_RE.test(fact)
}

/** Identity check for step-12 curated pairs (title claimed by the model vs the real page). */
export async function verifyCuratedIdentity<T extends { title: string; url: string }>(
  pairs: T[],
  ctx: Record<string, unknown> = {},
  r: Resolvers = liveResolvers,
): Promise<{ kept: T[]; rejected: Array<T & { reason: string }> }> {
  const kept: T[] = []
  const rejected: Array<T & { reason: string }> = []
  for (const p of pairs) {
    if (isRootUrl(p.url)) {
      rejected.push({ ...p, reason: 'root url' })
      continue
    }
    const ident = identifyUrl(p.url)
    if (!ident) {
      kept.push(p)
      continue
    }
    try {
      const resolved = ident.kind === 'pubmed' ? await r.pubmedTitle(ident.id) : ident.kind === 'pmc' ? await r.pmcTitle(ident.id) : await r.doiTitle(ident.id)
      if (!resolved) {
        kept.push(p)
        continue
      }
      const o = termOverlap(resolved, p.title)
      if (o.shared >= 3 || o.ratio >= 0.5) kept.push({ ...p, title: resolved })
      else {
        rejected.push({ ...p, reason: `resolves to "${resolved.slice(0, 80)}"` })
        logger.info({ ...ctx, url: p.url, claimed: p.title.slice(0, 80), resolved: resolved.slice(0, 80) }, '[source-verify] curated identifier does not match its title')
      }
    } catch {
      kept.push(p)
    }
  }
  return { kept, rejected }
}

// ── Deterministic fact anchoring ─────────────────────────────────────────────

const MIN_ANCHOR_SHARED = 3
/** Share of a fact's distinctive weight the sentence must carry (Gemini read 2026-11-13). */
export const MIN_ANCHOR_COVERAGE = 0.5

/** Distinctive words of the fact the sentence must repeat, whatever their weight. */
const MIN_ANCHOR_DISTINCTIVE = 2
/** Share of all the fact's content words a sentence must carry to be linked on a shared figure without a judge. */
export const MIN_ANCHOR_SHARE_WITH_FIGURE = 0.25
/** Below this share a pair is not even proposed to the judge. */
const MIN_ANCHOR_SHARE_PROPOSAL = 0.2

/**
 * The figures a sentence states ("9.2", "150", "48", "72"); thousands separators removed.
 * A digit that is part of a name is not a figure: "L5", "B12", "COVID-19".
 */
export function figuresOf(s: string): Set<string> {
  return new Set(s.replace(/(\d),(?=\d{3}\b)/g, '$1').match(/(?<![A-Za-z\d])(?<![A-Za-z]-)\d+(?:\.\d+)?/g) ?? [])
}

/** Crude stem so a paraphrase still matches: "herniated"/"herniation", "resorb"/"resorption". */
export function stemTerm(t: string): string {
  return t.length > 5 ? t.slice(0, 5) : t
}

/**
 * Link each fact source to the article sentence that states its fact. Only
 * plain sentences (no inline markup) inside <p> or <li> are candidates; one
 * link per sentence, one per URL. Returns the HTML and the URLs placed.
 *
 * Gemini read of the Argon bench (2026-11-13): three links in one article sat
 * on sentences their paper never made ("dead butt syndrome" carried the disc
 * herniation paper) because the old score counted every shared word alike and
 * took sources in pool order. Now every term is weighted by how rare it is
 * across the facts and the article's sentences (topic words like back, pain,
 * lower weigh little), a sentence must carry at least half of a fact's
 * distinctive weight, and the (fact, sentence) pairs are taken best first
 * across the whole pool, so a URL with several facts lands on its best match.
 * The parts: anchorSentences → anchorPairs → (a judge) → placeAnchors.
 */

interface AnchorSentence {
  start: number
  end: number
  text: string
  terms: Set<string>
}

export interface AnchorPair {
  /** Index into the sources. */
  si: number
  sentence: AnchorSentence
  coverage: number
  shared: number
  /** Share of all the fact's content words the sentence carries. */
  share: number
  sameFigure: boolean
  /** Passes the word-matching rule on its own; the rest are proposals a judge must confirm. */
  strict: boolean
}

/** Candidate sentences with absolute offsets: plain sentences inside <p> or <li>. */
function anchorSentences(html: string): AnchorSentence[] {
  const cands: AnchorSentence[] = []
  const blockRe = /<(p|li)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi
  let bm: RegExpExecArray | null
  while ((bm = blockRe.exec(html)) !== null) {
    const inner = bm[2]
    if (/<[a-z/!]/i.test(inner)) continue // already marked up (links, bold, glosses)
    const innerStart = bm.index + bm[0].indexOf(inner)
    // A period between digits ("47.2%") is not a sentence end (Argon 2026-11-12:
    // the link started at "2% of insurers" because the split fell inside the figure).
    const sentRe = /(?:[^.!?]|(?<=\d)\.(?=\d))+[.!?]+(?=\s|$)|(?:[^.!?]|(?<=\d)\.(?=\d))+$/g
    let sm: RegExpExecArray | null
    while ((sm = sentRe.exec(inner)) !== null) {
      const raw = sm[0]
      const lead = raw.length - raw.trimStart().length
      const trail = raw.length - raw.trimEnd().length
      const text = raw.trim()
      if (text.split(/\s+/).length < 6) continue
      cands.push({ start: innerStart + sm.index + lead, end: innerStart + sm.index + raw.length - trail, text, terms: new Set([...contentTerms(text)].map(stemTerm)) })
    }
  }
  return cands
}

/**
 * Every (fact, sentence) pair worth considering, best first.
 *
 * Bench of 2026-11-24: words the article never uses used to weigh as much as
 * its rarest word and stayed in the score, so a writer who restated a fact in
 * plain words could not reach the threshold (the hyperbaric article stated
 * "9.2% of treatments" and got none of its 23 sources linked). No sentence can
 * match a word the article does not contain, so those words leave the
 * distinctive set, and three guards take their place:
 *   - the sentence repeats at least two of the fact's distinctive words;
 *   - it carries a fair share of ALL the fact's words, absent ones included;
 *   - a fact and a sentence that both state figures share at least one
 *     ("5% per decade" never lands on a sentence about "10% per decade").
 * A pair is `strict` when it would be safe to link with no judge at all (see
 * below). Every other pair that clears the guards is a proposal: close wording can still be a different claim (a
 * long-COVID finding against a sentence on concussion), so a judge decides.
 */
export function anchorPairs(html: string, sources: FactSource[]): AnchorPair[] {
  const cands = anchorSentences(html)
  const factTermsOf = sources.map((s) => new Set([...contentTerms(s.fact)].map(stemTerm)))

  // Term rarity across the article's sentences: a word half the article uses
  // (the topic itself) carries almost no weight.
  const df = new Map<string, number>()
  for (const c of cands) for (const t of c.terms) df.set(t, (df.get(t) ?? 0) + 1)
  const weight = (t: string) => Math.log(1 + Math.max(1, cands.length) / (df.get(t) ?? 1))

  const pairs: AnchorPair[] = []
  sources.forEach((s, si) => {
    const factTerms = factTermsOf[si]
    const present = [...factTerms].filter((t) => df.has(t))
    if (present.length < MIN_ANCHOR_SHARED) return
    const weights = present.map(weight).sort((a, b) => a - b)
    const median = weights[Math.floor(weights.length / 2)]
    const distinctive = present.filter((t) => weight(t) >= median)
    const total = distinctive.reduce((acc, t) => acc + weight(t), 0)
    if (total === 0) return
    // The same measure over every word of the fact, absent ones at full weight (the 2026-11-13 rule).
    const fullWeights = [...factTerms].map(weight).sort((a, b) => a - b)
    const fullMedian = fullWeights[Math.floor(fullWeights.length / 2)]
    const fullDistinctive = [...factTerms].filter((t) => weight(t) >= fullMedian)
    const fullTotal = fullDistinctive.reduce((acc, t) => acc + weight(t), 0)
    const factFigures = figuresOf(s.fact)
    for (const c of cands) {
      const shared = present.filter((t) => c.terms.has(t)).length
      if (shared < MIN_ANCHOR_SHARED) continue
      const sentenceFigures = figuresOf(c.text)
      const sameFigure = [...factFigures].some((f) => sentenceFigures.has(f))
      if (factFigures.size > 0 && sentenceFigures.size > 0 && !sameFigure) continue
      const share = shared / factTerms.size
      if (share < MIN_ANCHOR_SHARE_PROPOSAL) continue
      const matched = distinctive.filter((t) => c.terms.has(t))
      const coverage = matched.reduce((acc, t) => acc + weight(t), 0) / total
      // Strict = safe to link with no judge. Either the rule of 2026-11-13 holds (the sentence carries half
      // the fact's distinctive weight with the words the article never uses counted in full), or both state
      // the same figure and the sentence repeats the fact's distinctive words.
      const fullCoverage = fullTotal > 0 ? fullDistinctive.filter((t) => c.terms.has(t)).reduce((acc, t) => acc + weight(t), 0) / fullTotal : 0
      const strict = fullCoverage >= MIN_ANCHOR_COVERAGE || (sameFigure && matched.length >= MIN_ANCHOR_DISTINCTIVE && coverage >= MIN_ANCHOR_COVERAGE && share >= MIN_ANCHOR_SHARE_WITH_FIGURE)
      pairs.push({ si, sentence: c, coverage, shared, share, sameFigure, strict })
    }
  })
  return pairs.sort((a, b) => Number(b.sameFigure) - Number(a.sameFigure) || b.share * (0.5 + b.coverage) - a.share * (0.5 + a.coverage) || b.shared - a.shared || a.si - b.si)
}

/** The most citation links one article carries (Veit, 2026-11-25). A ceiling, not a target. */
export const MAX_ARTICLE_LINKS = 12

/**
 * At most two links to one site in an article (Veit, 2026-11-25: "we don't need to link to the same
 * authority site over and over again, we should have variety"). A site's subdomains count together.
 */
export const MAX_LINKS_PER_SITE = 2

/** A paper index lists publications from thousands of journals; each paper is its own source, so the limit does not pool them. */
const PAPER_INDEX_RE = /(^|\.)ncbi\.nlm\.nih\.gov$|^(dx\.)?doi\.org$|(^|\.)europepmc\.org$/i

const siteOfUrl = (url: string): string => {
  try {
    const host = new URL(url).hostname
    return PAPER_INDEX_RE.test(host) ? url : siteOf(host)
  } catch {
    return ''
  }
}

/**
 * A sentence in which the author speaks about their own work ("I check...", "We start with...",
 * "In my practice..."). It is their statement, not a finding, and it never carries a citation link:
 * a link there reads as if a hospital website vouched for what this practice does.
 */
export function isOwnPracticeSentence(text: string): boolean {
  return /^\s*(?:["“(]\s*)?(?:I|I'm|I’m|I've|I’ve|I'd|I’d|I'll|I’ll|We|We're|We’re|We've|We’ve|We'd|We’d|We'll|We’ll|My|Our|(?:In|At|Here at|Here in) (?:my|our)\b)(?=[\s,'’])/.test(text)
}

/** Which <h2> section a position in the article falls in (0 = before the first heading). */
function sectionAt(html: string, pos: number): number {
  let n = 0
  const re = /<h2\b/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null && m.index < pos) n++
  return n
}

/**
 * When more links are confirmed than the article may carry, keep these:
 *   1. sentences that state a figure, because a number without a source is
 *      what a reader notices first;
 *   2. then one link in every section before any section gets a second;
 *   3. then the strongest matches (the order the pairs arrive in).
 */
export function capAnchors(html: string, chosen: AnchorPair[], slots: number): AnchorPair[] {
  if (slots <= 0) return []
  if (chosen.length <= slots) return chosen
  return rankAnchors(html, chosen).slice(0, slots)
}

/** All the pairs in the order the cap would keep them: figures first, spread over the sections, then by strength. */
export function rankAnchors(html: string, chosen: AnchorPair[]): AnchorPair[] {
  const slots = chosen.length
  const perSection = new Map<number, number>()
  const section = (p: AnchorPair) => sectionAt(html, p.sentence.start)
  const kept: AnchorPair[] = []
  // Take from `pool` the pair whose section holds the fewest links so far; ties go to the stronger match.
  const spread = (pool: AnchorPair[]) => {
    const rest = [...pool]
    while (kept.length < slots && rest.length > 0) {
      let best = 0
      for (let i = 1; i < rest.length; i++) if ((perSection.get(section(rest[i])) ?? 0) < (perSection.get(section(rest[best])) ?? 0)) best = i
      const [p] = rest.splice(best, 1)
      perSection.set(section(p), (perSection.get(section(p)) ?? 0) + 1)
      kept.push(p)
    }
  }
  spread(chosen.filter((p) => figuresOf(p.sentence.text).size > 0))
  spread(chosen.filter((p) => figuresOf(p.sentence.text).size === 0))
  return kept
}

/**
 * Place links for the given pairs, best first: one link per sentence, one per
 * URL, and no more than `cap` external links in the article, counting the
 * ones it already carries.
 */
/** Words a linked clause does not start on. */
const LEADING_CONNECTIVE_RE = /^(?:and|but|so|or|yet|because|while|whereas|which|that|then|though|although)\s+/i

/**
 * The part of a sentence that carries the fact (Veit, 2026-12-02). A link used to wrap the whole sentence, so a
 * Harvard page on alcohol and sleep stood behind "Folk wisdom blames the liver, and I'd look at the usual suspects
 * first: alcohol, which can cause awakenings, trouble falling back asleep and less REM; a late, heavy dinner; and a
 * mind that hasn't been let off the hook." The source backs the clause about alcohol, not the liver and not the
 * dinner. In a sentence of three or more clauses the link now covers the shortest run of clauses that holds the
 * fact's words; a short or two-part sentence is linked whole, as before.
 */
export function factSpan(sentence: string, fact: string): { start: number; end: number } {
  const whole = { start: 0, end: sentence.length }
  const parts: Array<{ start: number; end: number }> = []
  let from = 0
  for (const m of sentence.matchAll(/[,;:]\s+|\s[–—]\s/g)) {
    parts.push({ start: from, end: m.index ?? 0 })
    from = (m.index ?? 0) + m[0].length
  }
  parts.push({ start: from, end: sentence.length })
  if (parts.length < 3) return whole
  const factTerms = new Set([...contentTerms(fact)].map(stemTerm))
  const carried = (a: number, b: number): number => {
    const t = new Set([...contentTerms(sentence.slice(parts[a].start, parts[b].end))].map(stemTerm))
    let n = 0
    for (const w of factTerms) if (t.has(w)) n++
    return n
  }
  const all = carried(0, parts.length - 1)
  if (all < 2) return whole
  // Everything the sentence shares with the fact, so the link never leaves out what the fact is about
  // ("alcohol, which can cause awakenings…", not "can cause awakenings…").
  const need = all
  let best: { start: number; end: number } | null = null
  for (let a = 0; a < parts.length; a++) {
    for (let b = a; b < parts.length; b++) {
      if (carried(a, b) < need) continue
      const span = { start: parts[a].start, end: parts[b].end }
      if (!best || span.end - span.start < best.end - best.start) best = span
      break // a longer run from the same start only adds clauses
    }
  }
  if (!best) return whole
  const lead = sentence.slice(best.start, best.end).match(LEADING_CONNECTIVE_RE)
  if (lead) best = { start: best.start + lead[0].length, end: best.end }
  const text = sentence.slice(best.start, best.end)
  // A link of two or three words reads as a stray keyword, and one that is nearly the whole sentence gains nothing.
  if (text.trim().split(/\s+/).length < 4 || best.end - best.start > sentence.length * 0.8) return whole
  return best
}

export function placeAnchors(html: string, sources: FactSource[], pairs: AnchorPair[], cap: number = MAX_ARTICLE_LINKS): { html: string; placed: string[]; unplaced: FactSource[] } {
  const usedUrls = new Set<string>()
  const usedSpans: Array<[number, number]> = []
  const chosen: AnchorPair[] = []
  for (const p of pairs) {
    const s = sources[p.si]
    if (usedUrls.has(s.url)) continue
    if (isOwnPracticeSentence(p.sentence.text)) continue
    if (usedSpans.some(([a, b]) => p.sentence.start < b && p.sentence.end > a)) continue
    usedSpans.push([p.sentence.start, p.sentence.end])
    usedUrls.add(s.url)
    chosen.push(p)
  }
  const existingLinks = [...html.matchAll(/<a\b[^>]*href="(https?:\/\/[^"]+)"/gi)].map((m) => m[1])
  // The cap picks which links stay; the site limit is applied to its choice in order, and a link it
  // refuses frees the slot for the next one.
  const perSite = new Map<string, number>()
  for (const u of existingLinks) perSite.set(siteOfUrl(u), (perSite.get(siteOfUrl(u)) ?? 0) + 1)
  const slots = cap - existingLinks.length
  const kept: AnchorPair[] = []
  for (const p of rankAnchors(html, chosen)) {
    if (kept.length >= slots) break
    const site = siteOfUrl(sources[p.si].url)
    if (site && (perSite.get(site) ?? 0) >= MAX_LINKS_PER_SITE) continue
    if (site) perSite.set(site, (perSite.get(site) ?? 0) + 1)
    kept.push(p)
  }

  const placed = kept.map((p) => sources[p.si].url)
  const placedUrls = new Set(placed)
  const unplaced = sources.filter((s) => !placedUrls.has(s.url))
  const edits = kept.map((p) => ({ start: p.sentence.start, end: p.sentence.end, url: sources[p.si].url, fact: sources[p.si].fact })).sort((a, b) => b.start - a.start)
  let out = html
  for (const e of edits) {
    const sentence = out.slice(e.start, e.end)
    // The link covers the clause that carries the fact; in a short sentence that is the sentence.
    const span = factSpan(sentence, e.fact)
    const linked = sentence.slice(span.start, span.end)
    // Leave the final punctuation outside the link.
    const m = linked.match(/^([\s\S]*?)([.!?]+)$/)
    const body = m ? m[1] : linked
    const punct = m ? m[2] : ''
    out = out.slice(0, e.start) + sentence.slice(0, span.start) + `<a href="${e.url}" target="_blank" rel="noopener noreferrer">${body}</a>${punct}` + sentence.slice(span.end) + out.slice(e.end)
  }
  return { html: out, placed, unplaced }
}

/** Word matching alone: only the pairs that clear the full thresholds. The fallback when no judge is available. */
export function anchorFactSources(html: string, sources: FactSource[]): { html: string; placed: string[]; unplaced: FactSource[] } {
  return placeAnchors(html, sources, anchorPairs(html, sources).filter((p) => p.strict))
}

/** Asked about each proposed pair: does this sentence state this fact? One answer per pair, in order. */
export type AnchorJudge = (pairs: Array<{ fact: string; sentence: string }>) => Promise<boolean[]>

/** Proposals a fact may put to the judge. */
const MAX_PROPOSALS_PER_FACT = 2
/** Pairs that may be asked again on their own after a "no". */
const MAX_SECOND_LOOKS = 12

/**
 * Word matching proposes, a judge confirms (2026-11-24). Each fact puts its
 * two best sentences forward; a link is placed only where the judge says the
 * sentence states that fact. If the judge cannot be reached, the strict word
 * rule stands in, so an outage costs links but never adds a wrong one.
 */
export async function anchorFactSourcesJudged(html: string, sources: FactSource[], judge: AnchorJudge): Promise<{ html: string; placed: string[]; unplaced: FactSource[]; proposed: number; confirmed: number; judged: boolean }> {
  const all = anchorPairs(html, sources)
  const perFact = new Map<number, number>()
  const proposals = all.filter((p) => {
    const n = perFact.get(p.si) ?? 0
    if (n >= MAX_PROPOSALS_PER_FACT) return false
    perFact.set(p.si, n + 1)
    return true
  })
  if (proposals.length === 0) return { ...placeAnchors(html, sources, []), proposed: 0, confirmed: 0, judged: true }
  let verdicts: boolean[]
  try {
    verdicts = await judge(proposals.map((p) => ({ fact: sources[p.si].fact, sentence: p.sentence.text })))
    if (verdicts.length !== proposals.length) throw new Error(`judge answered ${verdicts.length} of ${proposals.length} pairs`)
  } catch {
    const strict = proposals.filter((p) => p.strict)
    return { ...placeAnchors(html, sources, strict), proposed: proposals.length, confirmed: strict.length, judged: false }
  }
  // A second look, one pair at a time, where the word rule alone would have linked and the judge said no:
  // the two disagree, and a pair asked on its own gets the model's full attention.
  const doubted = proposals.map((p, i) => ({ p, i })).filter(({ p, i }) => p.strict && !verdicts[i])
  for (const { p, i } of doubted.slice(0, MAX_SECOND_LOOKS)) {
    try {
      const [again] = await judge([{ fact: sources[p.si].fact, sentence: p.sentence.text }])
      if (again === true) verdicts[i] = true
    } catch {
      /* the first answer stands */
    }
  }
  const confirmed = proposals.filter((_, i) => verdicts[i])
  return { ...placeAnchors(html, sources, confirmed), proposed: proposals.length, confirmed: confirmed.length, judged: true }
}

// ── B16: verified-source floor ────────────────────────────────────────────────

export const SOURCE_FLOOR = 6

/** Heading words that carry no retrieval value on PubMed. */
const CONVERSATIONAL = new Set(['hurting','hurt','fast','stop','actually','really','worth','getting','checked','mean','means','help','helps','feel','feeling','make','makes','worse','better','home','alone','managing','time','first','hours','days','days','week','weeks'])

/**
 * When fewer than SOURCE_FLOOR verified sources survive, look for reviews,
 * meta-analyses and guidelines per section heading on PubMed. Fill sources
 * carry the heading as their "fact": they may appear in the references list
 * and be linked where a sentence already states the matter; they never add
 * new claims to the prose (ruling 2026-11-09).
 */
export async function pubmedFill(
  headings: string[],
  topic: string,
  needed: number,
  r: Resolvers = liveResolvers,
  ctx: Record<string, unknown> = {},
): Promise<FactSource[]> {
  const out: FactSource[] = []
  const seen = new Set<string>()
  const topicTerms = [...contentTerms(topic)].filter((t) => !CONVERSATIONAL.has(t)).slice(0, 2)
  for (const h of headings) {
    if (out.length >= needed) break
    // Live check 2026-11-09: conversational heading words ("hurting", "fast",
    // "stop") AND-ed together return nothing on PubMed. Query = topic's two
    // key terms + the heading's specific terms, narrowing until there are hits.
    const headTerms = [...contentTerms(h)].filter((t) => !topicTerms.includes(t) && !CONVERSATIONAL.has(t))
    let hits: Array<{ id: string; title: string }> = []
    for (const width of [2, 1, 0]) {
      const terms = [...topicTerms, ...headTerms.slice(0, width)]
      if (terms.length < 2) continue
      const q = `${terms.join(' ')} AND (review[pt] OR meta-analysis[pt] OR guideline[pt] OR systematic review[pt]) AND ("last 10 years"[dp])`
      try {
        hits = await r.pubmedSearch(q)
      } catch (err) {
        logger.warn({ ...ctx, heading: h, err }, '[source-verify] fill search failed')
        break
      }
      if (hits.length > 0) break
    }
    for (const hit of hits) {
      const url = `https://pubmed.ncbi.nlm.nih.gov/${hit.id}/`
      if (seen.has(url)) continue
      const o = termOverlap(hit.title, `${h} ${topic}`)
      if (o.shared < 3) continue
      seen.add(url)
      out.push({ fact: `${h}. ${hit.title}`, url, title: hit.title, status: 'fill' })
      if (out.length >= needed) break
    }
  }
  if (out.length) logger.info({ ...ctx, added: out.length, headings: headings.length }, '[source-verify] pubmed fill added sources')
  return out
}

/** B16: fact sources on record (verified at steps 7/8 as step 121, PubMed fill as 122), falling back to tag parsing for older jobs. */
export function loadFactSources(completedSteps: Map<number, string>): FactSource[] {
  const out: FactSource[] = []
  for (const n of [121, 122]) {
    try {
      const list = JSON.parse(completedSteps.get(n) ?? '[]') as FactSource[]
      for (const f of list) if (f?.url && !out.some((o) => o.url === f.url && o.fact === f.fact)) out.push(f)
    } catch {
      /* ignore */
    }
  }
  if (out.length === 0) {
    for (const n of [8, 7]) {
      for (const t of parseFactTags(completedSteps.get(n) ?? '')) {
        if (t.url && !out.some((o) => o.url === t.url)) out.push({ fact: t.fact, url: t.url, title: `${t.institution}${t.publisher ? `, ${t.publisher}` : ''}`, status: 'unchecked' })
      }
    }
  }
  return out
}
