/**
 * Automated article quality gate (replaces the manual "paste into Gemini" check).
 *
 *   1. Gemini 3.1 Pro evaluates the finished Phase A body like a senior content
 *      reviewer and states a verdict in plain prose.
 *   2. GPT-4o-mini reads that prose and returns a STRUCTURED pass/revise/fail
 *      decision. Framing favors PASS — only substantive problems fail.
 *   3. A deterministic validator checks the JSON-LD schema markup.
 *
 * Orchestration (enqueue → approve | rewrite | needs_review) lives in the
 * handler; this module holds the model calls + the pure, testable helpers.
 */
import { prisma } from '@omniply/shared'
import { getLLMAdapter } from './llm/factory'
import { sanitizeDashes } from '../lib/text/dash-sanitizer'
import { logger } from '../lib/logger'
import { voiceForJob } from './voice/run'

// The available "Gemini 3.1 Pro" model id on the generativelanguage API is the
// preview alias (plain `gemini-3.1-pro` 404s); it's the same model the article
// prompts use.
const GEMINI_MODEL = 'gemini-3.1-pro-preview'
const JUDGE_MODEL = 'gpt-4o-mini'

export type Verdict = 'pass' | 'revise' | 'fail'

export interface QualityVerdict {
  verdict: Verdict
  severity: 'none' | 'minor' | 'major'
  reasons: string[]
  geminiSummary: string
}

const EVAL_SYSTEM = `You are a senior content-quality reviewer assessing an article the way Google's helpful-content and E-E-A-T guidelines would. Judge depth, originality, accuracy, helpfulness to a real reader, structure, and readability.

State your OVERALL verdict in the very first sentence (e.g. "This is a high-quality, helpful article." or "This article needs significant improvement before publishing."). Then briefly note key strengths and any concrete issues. Be fair: a strong article with only minor polish suggestions is still high quality. Keep it under ~200 words.`

const JUDGE_SYSTEM = `You read a senior editor's evaluation of an article and decide whether it can PASS to publishing or needs revision. The evaluation usually states the overall verdict in its FIRST sentence — weight that heavily.

Rules:
- If the reviewer is overall positive and offers only minor, optional, or "nice to have" polish suggestions, return "pass". Minor suggestions must NOT cause a failure.
- Return "revise" only for SUBSTANTIVE problems: factual errors, thin/shallow or padded content, off-topic sections, missing key information, or poor structure that hurts the reader.
- Return "fail" only for severe problems that make the article unusable as-is.

Output STRICT JSON only, no prose:
{"verdict":"pass"|"revise"|"fail","severity":"none"|"minor"|"major","reasons":["short reason", ...]}
For "pass" use severity "none" or "minor" and an empty or short reasons array.`

const ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  ndash: '–', mdash: '—', hellip: '…', deg: '°', times: '×', frac12: '½',
}
const decodeEntities = (t: string): string =>
  t
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z0-9]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m)

/** The words inside a fragment of HTML, on one line. */
const inline = (html: string): string => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()

/**
 * The article as text for the evaluator, with its structure kept: headings,
 * lists, paragraphs, tables, emphasis, links and diagrams, in Markdown.
 *
 * Until 2026-11-30 every tag was replaced by a space and the article reached
 * the evaluator as one unbroken line, while its instructions ask it to judge
 * "structure and readability". It answered "a massive wall of text that
 * needs H2/H3 headings and bulleted lists" on articles that had both (bench
 * 5: the same article failed 3 of 5 times flat and passed 3 of 3 with its
 * structure). The evaluator must read what the reader will see.
 */
export function htmlToText(html: string): string {
  let t = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|svg|noscript)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
  // A diagram is a Markdown image whose text says what it shows; the evaluator
  // cannot see the picture. (A bare "[Diagram: …]" line was read as a
  // placeholder left in the article: "replace with actual graphics".)
  let figures = 0
  t = t.replace(/<figure[^>]*>([\s\S]*?)<\/figure>/gi, (_m, inner: string) => {
    const cap = inline((inner.match(/<figcaption[^>]*>([\s\S]*?)<\/figcaption>/i) ?? [])[1] ?? '')
    const alt = ((inner.match(/<img[^>]*\salt="([^"]*)"/i) ?? [])[1] ?? '').trim()
    return `\n\n![${(cap || alt || 'Diagram').replace(/[\[\]]/g, '')}](diagram-${++figures}.svg)\n\n`
  })
  t = t.replace(/<img[^>]*\salt="([^"]+)"[^>]*>/gi, (_m, alt: string) => ` ![${alt.trim().replace(/[\[\]]/g, '')}](image) `)
  // Tables: one line per row, cells divided by a bar.
  t = t.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_m, row: string) => {
    const cells = [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => inline(c[1] ?? ''))
    return cells.length ? `\n| ${cells.join(' | ')} |` : '\n'
  })
  // Numbered lists keep their numbers (innermost lists first, so nesting survives).
  for (let i = 0; i < 4 && /<ol[^>]*>/i.test(t); i++) {
    t = t.replace(/<ol[^>]*>((?:(?!<ol[\s>])[\s\S])*?)<\/ol>/gi, (_m, items: string) => {
      let n = 0
      return '\n\n' + items.replace(/<li[^>]*>/gi, () => `\n${++n}. `).replace(/<\/li>/gi, '') + '\n\n'
    })
  }
  t = t
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<h([1-6])[^>]*>/gi, (_m, n: string) => `\n\n${'#'.repeat(Number(n))} `)
    .replace(/<\/h[1-6]>/gi, '\n\n')
    .replace(/<blockquote[^>]*>/gi, '\n\n> ')
    .replace(/<(strong|b)(\s[^>]*)?>([\s\S]*?)<\/\1>/gi, (_m, _tag, _attrs, inner: string) => (inline(inner) ? `**${inner.trim()}**` : ''))
    .replace(/<(em|i)(\s[^>]*)?>([\s\S]*?)<\/\1>/gi, (_m, _tag, _attrs, inner: string) => (inline(inner) ? `*${inner.trim()}*` : ''))
    .replace(/<a\s[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => (inline(inner) ? `[${inline(inner)}](${href})` : ''))
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(thead|tbody|tfoot)(\s[^>]*)?>/gi, '')
    .replace(/<\/?(p|div|section|article|aside|nav|header|footer|ul|table|blockquote|details|summary|dl|dt|dd|hr)(\s[^>]*)?\/?>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
  return decodeEntities(t)
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Evaluator input (truncation bug, live test 2026-10-09): the old flat
 * .slice(0, 24000) amputated every article longer than ~24k chars MID-BODY,
 * so the judge read a cut-off text and verdicted "incomplete ending" —
 * deterministically, on exactly the longest articles. One wasted full-body
 * rewrite + re-gate + needs_review per long article ($0.91 + a stuck review).
 * The cap is now generous (Gemini's context dwarfs any article) and if it
 * EVER trips, the ending is preserved and the cut is declared to the judge.
 */
export const EVAL_INPUT_CAP = 150_000
const EVAL_TAIL_KEEP = 8_000
export function prepareEvalText(articleHtml: string): string {
  const text = htmlToText(articleHtml)
  if (text.length <= EVAL_INPUT_CAP) return text
  return (
    text.slice(0, EVAL_INPUT_CAP - EVAL_TAIL_KEEP) +
    '\n\n[middle of the article omitted for length — the true ENDING follows; do not judge completeness from the omission]\n\n' +
    text.slice(-EVAL_TAIL_KEEP)
  )
}

/**
 * Room for the evaluator's answer. Gemini 3.1 Pro thinks before it writes and
 * the thinking counts against the same limit. With the old limit of 1,200
 * tokens the evaluation came back cut off mid-sentence in about half of all
 * gate runs (bench 5, 2026-11-29: a complete article was held for review
 * twice on 29 words of evaluation, because those words happened to hold a
 * criticism). An evaluation is 150 to 250 words; the rest of the room is for
 * thinking. Only tokens used are billed.
 */
export const EVAL_MAX_TOKENS = 32768
export const EVAL_RETRY_MAX_TOKENS = 65536
/**
 * What the evaluator is told about the form of its input, so it judges the
 * article and not our transcription of it.
 */
export const EVAL_FORMAT_NOTE =
  'The article is given below in Markdown, converted from the published page: headings, lists, tables, emphasis and links are the article\'s own. A line of the form ![text](diagram-1.svg) is a finished diagram that is in place on the page; the text is what the diagram shows. Diagrams are not placeholders and are not to be reported as missing.'
/**
 * What the evaluator is told about an article written on the author-voice path (Veit, 2026-11-30).
 *
 * The evaluator judges every article as a generic health page. Once the author's convictions were no
 * longer wrapped in labels of opinion, it held a complete article for review for the author's own
 * philosophy: "remove the vitalistic chiropractic jargon (the 3 T's and 'Educated mind') so the piece
 * aligns strictly with evidence-based sports science" (bench 6). That is not the gate's call: the article
 * is an opinion piece under the practitioner's name, and what they believe is what a reader comes for.
 * How a belief may be stated is checked earlier, by the belief compliance check; the same four limits
 * are named here so the evaluator still reports a real breach.
 */
export function opinionPieceNote(industry?: string | null): string {
  const who = industry?.trim() ? `a practitioner (industry: ${industry.trim()})` : 'a practitioner'
  return (
    `This article is a first-person opinion piece published under the name of ${who}, on their own practice's website. ` +
    'Their professional philosophy, and the terms of the tradition they work in, are part of what a reader comes to this author for. They are not a defect in themselves: ' +
    'do not mark the article down, and do not ask for them to be removed or toned down, because they sit outside mainstream medical consensus or because another profession would put it differently. ' +
    'Judge only how they are stated. It IS a substantive problem when the article presents such a belief as proven by research, promises the reader a health outcome, ' +
    'tells the reader to stop, delay or avoid medical care or medication, or runs down another profession. ' +
    'Everything else is judged as for any article: the accuracy of the factual claims and their sources, the safety advice, depth, helpfulness, structure and readability.'
  )
}

/** Fewer words than this is no evaluation, whatever the model says about why it stopped. */
const EVAL_MIN_WORDS = 40

/** Why an evaluation cannot be judged, or null when it is whole. Pure. */
export function evaluationCutOff(text: string, finishReason?: string): string | null {
  if (finishReason === 'length') return 'the evaluator ran out of room'
  const words = text.trim().split(/\s+/).filter(Boolean).length
  if (words < EVAL_MIN_WORDS) return `the evaluation holds ${words} words`
  return null
}

/**
 * Gemini 3.1 Pro evaluation — returns the reviewer's prose verdict. A cut-off
 * evaluation is never handed to the judge: it is asked for once more with
 * twice the room, and when that is cut off too the call throws, which the
 * callers treat as an evaluation failure (held for review as an error, not as
 * a verdict on the article).
 */
export async function evaluateArticleQuality(
  articleHtml: string,
  opts: { opinionPiece?: string } = {},
): Promise<{ text: string; cost: number; tokens: number }> {
  const text = prepareEvalText(articleHtml)
  // The evaluator must know today's date: without it, models with older
  // knowledge cutoffs flag legitimately recent statistics (e.g. "2025 data"
  // read in 2026) as unverifiable "future-dated" claims — observed on the
  // Azavea pilot v3, which needs_review'd twice on exactly this.
  const today = new Date().toISOString().slice(0, 10)
  let cost = 0
  let tokens = 0
  let why: string | null = null
  for (const maxTokens of [EVAL_MAX_TOKENS, EVAL_RETRY_MAX_TOKENS]) {
    const res = await getLLMAdapter('gemini').call({
      model: GEMINI_MODEL,
      systemPrompt: EVAL_SYSTEM,
      userPrompt: `Today's date: ${today}. Statistics dated in recent years up to today are NOT future-dated.\n\n${EVAL_FORMAT_NOTE}${opts.opinionPiece ? `\n\n${opts.opinionPiece}` : ''}\n\nEvaluate this article:\n\n${text}`,
      temperature: 0.2,
      maxTokens,
    })
    cost += res.cost
    tokens += res.tokens.total
    why = evaluationCutOff(res.content, res.finishReason)
    if (!why) return { text: res.content, cost, tokens }
    logger.warn({ why, finishReason: res.finishReason, maxTokens, outputTokens: res.tokens.output }, '[quality-gate] evaluation cut off — not judged')
  }
  throw new Error(`Quality evaluation came back cut off twice (${why}); the article was not judged.`)
}

/**
 * Parse the GPT-4o-mini judge JSON into a typed verdict. Pure + defensive:
 * unparseable / unknown output is treated as "revise" (conservative — it routes
 * to a rewrite and, after retries, to human review; it never silently ships).
 */
export function parseVerdict(raw: string, geminiSummary: string): QualityVerdict {
  const fallback: QualityVerdict = {
    verdict: 'revise',
    severity: 'major',
    reasons: ['Could not parse the quality judge output.'],
    geminiSummary,
  }
  if (!raw?.trim()) return fallback

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    const m = raw.match(/\{[\s\S]*\}/)
    if (!m) return fallback
    try {
      parsed = JSON.parse(m[0])
    } catch {
      return fallback
    }
  }

  const obj = parsed as Record<string, unknown>
  const v = String(obj.verdict ?? '').toLowerCase()
  const verdict: Verdict = v === 'pass' || v === 'revise' || v === 'fail' ? (v as Verdict) : 'revise'
  const sevRaw = String(obj.severity ?? '').toLowerCase()
  const severity = sevRaw === 'none' || sevRaw === 'minor' || sevRaw === 'major'
    ? (sevRaw as QualityVerdict['severity'])
    : verdict === 'pass'
      ? 'none'
      : 'major'
  const reasons = Array.isArray(obj.reasons)
    ? obj.reasons.map((r) => String(r)).filter(Boolean).slice(0, 10)
    : []

  // Enforce the judge's own rubric deterministically: "minor suggestions must
  // NOT cause a failure". Judges occasionally return revise+minor anyway
  // (observed: Azavea pilot v5, "formatting" — cost a full-body rewrite
  // cycle for a non-substantive nit). Only severity 'major' may trigger the
  // rewrite path; 'fail' verdicts are never coerced.
  if (verdict === 'revise' && severity === 'minor') {
    return { verdict: 'pass', severity: 'minor', reasons, geminiSummary }
  }

  return { verdict, severity, reasons, geminiSummary }
}

/** GPT-4o-mini structured judgment of the Gemini evaluation. */
export async function judgeQualityVerdict(geminiText: string): Promise<QualityVerdict> {
  const res = await getLLMAdapter('openai').call({
    model: JUDGE_MODEL,
    systemPrompt: JUDGE_SYSTEM,
    userPrompt: geminiText,
    temperature: 0,
    jsonMode: true,
    maxTokens: 500,
  })
  return parseVerdict(res.content, geminiText)
}

export interface SchemaValidationResult {
  ok: boolean
  errors: string[]
}

/**
 * Deterministic JSON-LD validation for the article schema markup. Checks the
 * essentials Google needs for an Article rich result: valid JSON, schema.org
 * @context, an @type, and a non-empty headline on the article node. Lenient —
 * non-fatal in the pipeline (rebuild once, else log/flag).
 */
export function validateSchemaJsonLd(schema: unknown): SchemaValidationResult {
  const errors: string[] = []
  let obj: Record<string, unknown>
  try {
    obj = typeof schema === 'string' ? JSON.parse(schema) : (schema as Record<string, unknown>)
  } catch {
    return { ok: false, errors: ['Schema is not valid JSON.'] }
  }
  if (!obj || typeof obj !== 'object') return { ok: false, errors: ['Schema is empty or not an object.'] }

  const ctx = JSON.stringify(obj['@context'] ?? '')
  if (!ctx.toLowerCase().includes('schema.org')) errors.push('Missing or invalid @context (expected schema.org).')

  // Collect candidate nodes (single object or @graph array).
  const graph = obj['@graph']
  const nodes: Array<Record<string, unknown>> = Array.isArray(graph)
    ? (graph as Array<Record<string, unknown>>)
    : [obj]

  if (!nodes.some((n) => n && n['@type'])) errors.push('No node has an @type.')

  const ARTICLE_TYPES = ['Article', 'BlogPosting', 'NewsArticle', 'MedicalWebPage', 'WebPage']
  const articleNode = nodes.find((n) => {
    const t = JSON.stringify(n?.['@type'] ?? '')
    return ARTICLE_TYPES.some((at) => t.includes(at))
  })
  if (articleNode) {
    const headline = articleNode.headline ?? articleNode.name
    if (!headline || !String(headline).trim()) errors.push('Article node is missing a headline.')
  }

  return { ok: errors.length === 0, errors }
}

const REWRITE_SYSTEM = `You are an expert editor. Revise the article to fix the specified issues while preserving its meaning, structure, formatting, and any existing hyperlinks/citations. Return ONLY the full corrected article in the SAME format (HTML if given HTML), with no preamble or commentary.`

/**
 * The room a full-body rewrite gets. It was 8,000, which the current models spend partly on
 * thinking: on 2026-11-27 two rewrites came back cut off (one at 218 words of a 2,000-word
 * article), replaced the complete article, and sent it to human review as "ends mid-sentence".
 */
export const REWRITE_MAX_TOKENS = 32768

const wordsOf = (html: string) => html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length

/**
 * May a rewrite replace the article? Not when the model ran out of room, when the result ends
 * mid-sentence or on a stub, or when it lost a large part of the article. A complete article
 * with an open issue is better than a broken one.
 */
export function rewriteUsable(original: string, revised: string, finishReason?: string): { ok: boolean; why?: string } {
  if (finishReason === 'length') return { ok: false, why: 'the model ran out of room' }
  const cut = truncationIssue(revised)
  if (cut && !truncationIssue(original)) return { ok: false, why: cut }
  const before = wordsOf(original)
  const after = wordsOf(revised)
  if (before >= 300 && after < before * 0.7) return { ok: false, why: `the rewrite has ${after} words where the article had ${before}` }
  return { ok: true }
}

/**
 * Regenerate the Phase A body addressing the verdict's reasons, overwriting the
 * step-11 (body) output in place. Best-effort improvement before re-gating.
 */
export async function rewriteArticleBody(jobId: string, reasons: string[]): Promise<boolean> {
  const bodyStep =
    (await prisma.pipelineStep.findFirst({ where: { jobId, stepNumber: 11 } })) ??
    (await prisma.pipelineStep.findFirst({ where: { jobId, stepNumber: 9 } }))
  if (!bodyStep?.output) {
    logger.warn({ jobId, }, '[quality-gate] no body step to rewrite')
    return false
  }

  // The body step has no model of its own when it made no model call (the voice path corrects
  // single sentences, and often none). The rewrite then runs on the model that wrote the article.
  const writer = bodyStep.provider && bodyStep.model ? null : await prisma.pipelineStep.findFirst({ where: { jobId, stepNumber: 9 }, select: { provider: true, model: true } })
  const provider = bodyStep.provider || writer?.provider || 'gemini'
  const model = bodyStep.model || writer?.model || GEMINI_MODEL

  // The rewrite must not strip the account's voice or editorial rules
  // (observed on the Azavea pilot: a generic rewrite flattened the house
  // style and dropped the single product mention).
  const job = await prisma.articleJob.findUnique({ where: { id: jobId }, select: { userId: true } })
  const settings = job?.userId
    ? await prisma.settings.findUnique({ where: { userId: job.userId }, select: { writingStyle: true } })
    : null
  // An article written on the author-voice path is still that author's after a rewrite: the rewriter
  // is shown the author's own words, not the two-paragraph description of a house style.
  const author = job?.userId ? await voiceForJob(jobId, job.userId).catch(() => null) : null
  const voiceBlock = author
    ? `\n\nTHE AUTHOR — this article is written by one person, in their own name and voice. The revised article is still theirs: their words, their convictions said the way they say them, their stories as told. Change only what the issues require.\n${author.short}`
    : settings?.writingStyle?.trim()
      ? `\n\nHOUSE WRITING VOICE — the revised article must keep this voice exactly:\n${settings.writingStyle.trim()}`
      : ''

  const issues = reasons.length ? reasons.map((r) => `- ${r}`).join('\n') : '- Improve overall depth, accuracy, and helpfulness.'
  try {
    const res = await getLLMAdapter(provider).call({
      model,
      systemPrompt: REWRITE_SYSTEM,
      userPrompt: `Issues to fix:\n${issues}${voiceBlock}\n\nAdditional rules:\n- Preserve the article's voice, register, and rhetorical style — fix ONLY the listed issues.\n- If the article mentions the publisher's product or company, keep exactly the same mentions (same count, similar placement). Never add promotional content; never remove an existing single product mention.\n- Never use em-dashes; use commas, colons, or separate sentences.\n\nArticle:\n${bodyStep.output}`,
      temperature: 0.4,
      maxTokens: REWRITE_MAX_TOKENS,
    })
    let revised = res.content?.trim()
    if (!revised) return false
    const usable = rewriteUsable(bodyStep.output, revised, res.finishReason)
    if (!usable.ok) {
      logger.warn({ jobId, why: usable.why, finishReason: res.finishReason }, '[quality-gate] rewrite not used — the article is kept as it was')
      return false
    }

    // Same de-AI dash pass the executor applies to prose steps — the rewrite
    // regenerates the body AFTER that pass ran, so it must re-run here.
    try {
      const s = await sanitizeDashes(revised, { jobId, stepNumber: bodyStep.stepNumber })
      if (s.changed) {
        revised = s.text
        logger.info({ jobId, llmCalls: s.llmCalls, kept: s.kept }, '[quality-gate] rewrite dash-sanitized')
      }
    } catch (err) {
      logger.warn({ jobId, err }, '[quality-gate] rewrite dash sanitize failed — output kept as-is')
    }

    await prisma.pipelineStep.update({
      where: { id: bodyStep.id },
      data: { output: revised },
    })
    logger.info({ jobId, stepNumber: bodyStep.stepNumber }, '[quality-gate] body rewritten')
    return true
  } catch (err) {
    logger.error({ jobId, err }, '[quality-gate] rewrite failed')
    return false
  }
}

/** Read the Phase A body HTML for evaluation (step 11, fallback step 9). */
export async function getArticleBodyHtml(jobId: string): Promise<string | null> {
  const step =
    (await prisma.pipelineStep.findFirst({ where: { jobId, stepNumber: 11 } })) ??
    (await prisma.pipelineStep.findFirst({ where: { jobId, stepNumber: 9 } }))
  return step?.output ?? null
}

/** Run evaluation + judgment for a job's body. Throws on LLM failure. */
export async function runQualityCheck(jobId: string): Promise<QualityVerdict> {
  const body = await getArticleBodyHtml(jobId)
  if (!body) throw new Error(`No article body found for job ${jobId}`)
  const cut = truncationIssue(body)
  if (cut) return truncationVerdict(cut)
  const evaluation = await evaluateArticleQuality(body, { opinionPiece: await opinionPieceFor(jobId) })
  const verdict = await judgeQualityVerdict(evaluation.text)
  return verdict
}

/** The note for the evaluator when the job was written on the author-voice path; undefined for every other article. */
export async function opinionPieceFor(jobId: string, userId?: string): Promise<string | undefined> {
  const uid = userId ?? (await prisma.articleJob.findUnique({ where: { id: jobId }, select: { userId: true } }))?.userId
  if (!uid) return undefined
  const author = await voiceForJob(jobId, uid).catch(() => null)
  return author ? opinionPieceNote(author.profile.author.industry) : undefined
}

/**
 * Deterministic completeness check (Azavea retainer article, 2026-11-12: the
 * writer hit its output-token cap mid-section, the last section was four
 * words with no full stop, the LLM judge wrote "cuts off abruptly" and still
 * passed it as minor). A truncated article is never a minor issue: this
 * returns the reason when the body ends mid-sentence or its last section is
 * a stub, and null when the ending looks complete.
 */
export const TRUNCATION_MIN_LAST_SECTION_WORDS = 40

export function truncationIssue(bodyHtml: string): string | null {
  const text = bodyHtml
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return null
  const last = text.slice(-1)
  if (!/[.!?"”’)\]…:]/.test(last)) return 'Article ends mid-sentence: the last paragraph has no closing punctuation.'
  const sections = bodyHtml.split(/<h2\b[^>]*>/i)
  if (sections.length > 1) {
    const lastSection = sections[sections.length - 1]
    const body = lastSection.replace(/^[\s\S]*?<\/h2>/i, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    const words = body ? body.split(' ').length : 0
    if (words < TRUNCATION_MIN_LAST_SECTION_WORDS) return `Article ends abruptly: the last section has only ${words} words.`
  }
  return null
}

export function truncationVerdict(reason: string): QualityVerdict {
  return { verdict: 'revise', severity: 'major', reasons: [reason], geminiSummary: `Deterministic completeness check failed before evaluation: ${reason}` }
}
