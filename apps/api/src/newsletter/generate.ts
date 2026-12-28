/**
 * Per-customer voiced newsletter generation (Phase 1c).
 *
 * For an assigned customer × topic, fills the Newsletter row section-by-section in
 * the customer's voice, reading the SHARED research (video/recipe/teaser sources)
 * produced by ensureTopicResearch. Each section is fault-tolerant: a failure
 * leaves its column null and review surfaces the gap. Only a thrown FEATURE
 * article aborts the edition (per the plan).
 *
 * Rendering (renderedHtml) lands in Phase 1d; here we set status=ready_for_review
 * with the content populated.
 */
import { Prisma } from '@prisma/client'
import { prisma, brandSettingsForUser } from '@omniply/shared'
import type { LLMResponse } from '../article-pipeline/llm/adapter'
import { cleanTextOutput } from '../article-pipeline/output-cleaner'
import { logger } from '../lib/logger'
import { runNewsletterPrompt, runNewsletterWriterJson, runNewsletterJsonPrompt } from './llm'
import { generateArticle, type VoiceVars, type UsageRecorder, type NewsletterArticle } from './article'
import { noteDropped, recordDroppedSections, type DroppedSection } from './dropped'
import { ISSUE_FACTS, factsOnly, generateLetter, letterModeOn, letterSources, letterSubject, pieceResearch, subjectFromLetterOn, type CheckedArticle } from './letter'
import { FACTS_WANTED, fillFacts, generateKnownFacts, knownFactsOn, pooledFacts } from './known-facts'
import { generateKnownTips, knownTipsOn } from './known-tips'
import { withoutFactBehind, withoutOwnTreatment } from './own-treatment'
import { triviaFact, withoutSpoilers } from './trivia-guard'
import { JOKE_AGAIN, JOKE_LEFT_OUT, JOKE_SYSTEM_KEY, JOKE_USER_KEY, speaksAsClinician } from './joke'
import { loadLetterInputs, type LetterInputs } from './letter-inputs'
import { generateShortPiece, shortPieceOn, shortPieceSources } from './short-piece'
import { advertisingRules, errorsInWords, isPriceError, repairChecked, repairOn, repairable, stillOpen, type CheckError, type CheckablePiece, type PieceCheck } from './piece-check'
import { sendFailureAlert } from '../lib/alerts'
import { loadPlainLanguageConfig } from '../article-pipeline/enrichment/plain-language'
import { hookFor, makeIssuePlan, planFor, recentPlans, storedPlan, type IssuePlan, type PlanSection } from './issue-plan'
import { pickFittingMaterial } from './letter-material'
import { TEASER_SYSTEM_KEY, TEASER_USER_KEY } from './teaser-prompts'
import { sanitizeDashesText } from '../lib/text/dash-sanitizer'
import { mapWithConcurrency } from '../lib/concurrency'
import type { TopicResearch, TeaserSource } from './research'
import { renderNewsletterHtml, buildRenderInput, type RenderBrand, type RenderVideo } from './render'
import { generateCoverImage, type CoverItem, type CoverColors } from './cover'
import { specializationLabel } from './calendar-routing'
import { runInCostScope, runInCostScopeIfNone, withCostPart } from '../lib/cost-scope'
import { checkTeasers, settleTeasers, teaserCheckOn, teaserFaultsInWords, type TeaserCheckNote } from './teaser-check'


const J = (v: unknown): Prisma.InputJsonValue => v as unknown as Prisma.InputJsonValue

/** Records LLMUsage per call and accumulates totals for the Newsletter row. */
class Usage implements UsageRecorder {
  cost = 0
  input = 0
  output = 0
  constructor(private userId: string) {}
  async record(r: LLMResponse): Promise<void> {
    this.cost += r.cost
    this.input += r.tokens.input
    this.output += r.tokens.output
    try {
      await prisma.lLMUsage.create({
        data: {
          userId: this.userId,
          source: 'newsletter',
          provider: r.provider,
          model: r.model,
          inputTokens: r.tokens.input,
          outputTokens: r.tokens.output,
          cost: r.cost,
        },
      })
    } catch (err) {
      logger.warn({ err }, '[newsletter/generate] LLMUsage write failed (non-fatal)')
    }
  }
}

interface Teaser {
  headline: string | null // real source article title (preferred heading)
  title: string
  body: string
  cta: string
  link: string
  /** What the issue's teaser check found and did (teaser-check.ts). Kept with the issue, never printed. */
  check?: TeaserCheckNote
}

/** Hook types rotate across the 3 teaser slots so the pattern never reads as
 * formula. See .plans/de-ai-writing.implementation-plan.md Phase 4. */
const TEASER_HOOK_TYPES = ['scene', 'metaphor', 'question'] as const

async function voiceTeasers(
  sources: TeaserSource[],
  voice: VoiceVars,
  usage: Usage,
  /** The issue's plan (issue-plan.ts): each teaser's own moment or comparison. Null = the hooks rotate as before. */
  plan: IssuePlan | null = null,
): Promise<Teaser[]> {
  const out: Teaser[] = []

  // The industry's advertising restrictions (empty for industries without a PlainLanguageConfig). Its stored
  // example metaphors are no longer shown to the teaser writer (Veit, 2026-12-21: "drop them now"): every teaser
  // of every issue saw the same handful and echoed them.
  let restrictions = ''
  try {
    const config = await loadPlainLanguageConfig(voice.industry)
    if (config) restrictions = config.restrictions
  } catch (err) {
    logger.warn({ err }, '[newsletter/generate] plain-language config load failed — teasers proceed without restrictions')
  }

  /**
   * One teaser: written, held against the industry's advertising restrictions (one rewrite with the reason, then
   * accepted), cleaned of dashes. `rejectedFor` = the faults the issue's teaser check found in the version before
   * (teaser-check.ts), named to the writer so the same mistake is not made again.
   */
  const voiceOne = async (s: TeaserSource, i: number, rejectedFor?: string): Promise<Teaser | null> => {
    const section = `teaser${i + 1}` as PlanSection
    const hookType = hookFor(section, plan, TEASER_HOOK_TYPES[i % TEASER_HOOK_TYPES.length])
    try {
      const vars = {
        bulletPoint: s.bullet,
        articleContent: s.extract,
        writingStyle: voice.writingStyle,
        who: voice.targetAudience,
        industry: voice.industry,
        hookType,
        sourceTitle: s.headline ?? '',
        exemplars: '',
        imagePlan: planFor(section, plan),
        pageGives: s.gives?.trim() || '(not noted: go by the article content below)',
        restrictions: rejectedFor ? `${restrictions}\n\nYOUR PREVIOUS VERSION OF THIS TEASER WAS TURNED DOWN. Write it again without these mistakes:\n${rejectedFor}` : restrictions,
      }
      let { data, response } = await runNewsletterWriterJson<{
        title?: string
        body?: string
        cta?: string
      }>(TEASER_SYSTEM_KEY, TEASER_USER_KEY, vars)
      await usage.record(response)

      // Compliance check against the source extract. Unlike plain-language
      // injections, a teaser slot shouldn't vanish on failure: regenerate once
      // with the reason, then accept (logged for QA).
      if (restrictions && data.body) {
        try {
          const verify = await runNewsletterJsonPrompt<{ ok?: boolean; reason?: string }>('pl_verify', {
            sectionExcerpt: s.extract.slice(0, 8000),
            generatedText: data.body.replace(/<[^>]+>/g, ' '),
            restrictions,
          })
          await usage.record(verify.response)
          if (verify.data.ok !== true) {
            const reason = verify.data.reason ?? 'unspecified'
            logger.warn({ bullet: s.bullet, reason }, '[newsletter/generate] teaser verify failed — regenerating once')
            const retry = await runNewsletterWriterJson<{ title?: string; body?: string; cta?: string }>(
              'nl_teaser_summarizer_system',
              'nl_teaser_summarizer_user',
              { ...vars, restrictions: `${vars.restrictions}\n\nYOUR PREVIOUS ATTEMPT WAS REJECTED FOR: ${reason} — fix exactly this.` },
            )
            await usage.record(retry.response)
            if (retry.data.body) data = retry.data
          }
        } catch (err) {
          logger.warn({ bullet: s.bullet, err }, '[newsletter/generate] teaser verify errored — keeping first draft')
        }
      }
      if (rejectedFor && !data.body) return null

      return {
        headline: s.headline,
        title: (await sanitizeDashesText(data.title ?? s.bullet, { surface: 'nl_teaser_title' })).trim(),
        body: await sanitizeDashesText(data.body ?? '', { surface: 'nl_teaser_body' }),
        cta: await sanitizeDashesText(data.cta ?? '', { surface: 'nl_teaser_cta' }),
        link: s.url,
      } satisfies Teaser
    } catch (err) {
      logger.warn({ bullet: s.bullet, err }, '[newsletter/generate] teaser voicing failed')
      return null
    }
  }

  // The 3 teasers are independent — voiced in parallel; hookType stays
  // index-based so the scene→metaphor→question rotation is deterministic, and
  // results keep source order (mapWithConcurrency preserves index order).
  const voiced = await mapWithConcurrency(sources, 3, (s, i) => voiceOne(s, i))
  const written = voiced.map((teaser, i) => ({ teaser, page: sources[i], slot: i })).filter((w): w is { teaser: Teaser; page: TeaserSource; slot: number } => !!w.teaser)

  // The issue's teasers are read together against their pages (teaser-check.ts). A teaser with a fault is written
  // again with the fault named, twice at most; one that still fails becomes the plain fallback. None is dropped.
  let checkOn = false
  try {
    checkOn = written.length > 0 && (await teaserCheckOn())
  } catch {
    checkOn = false
  }
  if (!checkOn) {
    for (const w of written) out.push(w.teaser)
    return out
  }
  const settled = await settleTeasers<Teaser>({
    items: written.map((w) => ({ teaser: w.teaser, page: w.page })),
    check: (items) => checkTeasers(items, voice.industry, (r) => usage.record(r)),
    rewrite: async (item, faults, index) => {
      logger.warn({ bullet: item.page.bullet, faults }, '[newsletter/generate] the teaser check found faults: writing the teaser again with them named')
      return voiceOne(written[index].page, written[index].slot, teaserFaultsInWords(faults))
    },
    fallback: (item, words, index) => {
      logger.warn({ bullet: item.page.bullet }, '[newsletter/generate] the teaser still fails its check after two rewrites: the plain fallback takes its place')
      return { headline: written[index].page.headline, title: words.title, body: words.body, cta: words.cta, link: written[index].page.url }
    },
  })
  for (const s of settled) out.push(s.note ? { ...s.teaser, check: s.note } : s.teaser)
  return out
}

interface QuickHits {
  tips: string[]
  facts: string[]
}

async function generateQuickHits(
  topicVars: Record<string, string>,
  voice: VoiceVars,
  usage: Usage,
  dropped?: DroppedSection[],
  /** false where the facts are written from the issue's research instead (known-facts.ts). */
  withFacts = true,
  /** false where the tips are written from the issue's research instead (known-tips.ts). */
  withTips = true,
): Promise<QuickHits> {
  const vars = { ...topicVars, ...voiceToVars(voice) }
  const result: QuickHits = { tips: [], facts: [] }

  if (withTips) try {
    const { data, response } = await runNewsletterWriterJson<Record<string, string>>(
      'nl_tips_system',
      'nl_tips_user',
      vars,
    )
    await usage.record(response)
    const tips = [data.tip_1, data.tip_2, data.tip_3, data.tip_4].filter(Boolean) as string[]
    result.tips = await Promise.all(tips.map((t) => sanitizeDashesText(t, { surface: 'nl_tips' })))
  } catch (err) {
    logger.warn({ err }, '[newsletter/generate] tips failed')
    noteDropped(dropped, 'tips', err)
  }

  if (withFacts) try {
    const { data, response } = await runNewsletterWriterJson<Record<string, string>>(
      'nl_facts_system',
      'nl_facts_user',
      vars,
    )
    await usage.record(response)
    const facts = [data.fact_1, data.fact_2, data.fact_3, data.fact_4].filter(Boolean) as string[]
    result.facts = await Promise.all(facts.map((f) => sanitizeDashesText(f, { surface: 'nl_facts' })))
  } catch (err) {
    logger.warn({ err }, '[newsletter/generate] facts failed')
    noteDropped(dropped, 'facts', err)
  }

  return result
}

interface Fun {
  triviaQuestion: string | null
  triviaAnswer: string | null
  joke: string | null
}

async function generateFun(
  topicVars: Record<string, string>,
  voice: VoiceVars,
  usage: Usage,
  dropped?: DroppedSection[],
  /** false where the trivia is written from the issue's research instead (known-facts.ts). */
  withTrivia = true,
  /** The issue's plan: the joke's own moment, and what the other sections use. */
  plan: IssuePlan | null = null,
): Promise<Fun> {
  const vars = { ...topicVars, ...voiceToVars(voice) }
  const fun: Fun = { triviaQuestion: null, triviaAnswer: null, joke: null }

  if (withTrivia) try {
    const { data, response } = await runNewsletterWriterJson<{
      trivia_question?: string
      trivia_answer?: string
    }>('nl_trivia_system', 'nl_trivia_user', vars)
    await usage.record(response)
    fun.triviaQuestion = data.trivia_question ? await sanitizeDashesText(data.trivia_question, { surface: 'nl_trivia' }) : null
    fun.triviaAnswer = data.trivia_answer ? await sanitizeDashesText(data.trivia_answer, { surface: 'nl_trivia' }) : null
  } catch (err) {
    logger.warn({ err }, '[newsletter/generate] trivia failed')
    noteDropped(dropped, 'trivia', err)
  }

  try {
    const writeJoke = async (again: string): Promise<string | null> => {
      const { data, response } = await runNewsletterWriterJson<{ joke?: string }>(JOKE_SYSTEM_KEY, JOKE_USER_KEY, { ...vars, again, imagePlan: planFor('joke', plan) })
      await usage.record(response)
      return data.joke ? await sanitizeDashesText(data.joke, { surface: 'nl_joke' }) : null
    }
    // The joke is told by nobody in particular (Veit, 2026-12-18): one that speaks as a practitioner is written
    // once more, and left out if the second one does too.
    let joke = await writeJoke('')
    if (joke && speaksAsClinician(joke)) {
      logger.warn({ joke: joke.slice(0, 200) }, '[newsletter/generate] joke told in a practitioner\'s voice: writing again')
      joke = await writeJoke(JOKE_AGAIN)
      if (joke && speaksAsClinician(joke)) {
        noteDropped(dropped, 'joke', JOKE_LEFT_OUT)
        joke = null
      }
    }
    fun.joke = joke
  } catch (err) {
    logger.warn({ err }, '[newsletter/generate] joke failed')
    noteDropped(dropped, 'joke', err)
  }

  return fun
}

interface RecipeModule {
  intro: string
  ingredients: string
  instructions: string
  imageUrl: string | null
}
interface Modules {
  recipe?: RecipeModule
  recipe2?: RecipeModule
}

/**
 * Modules = the two recipes, both reused from the shared (neutral-voice) research
 * (written once per topic, identical for every customer). No per-customer LLM here.
 */
function buildModules(research: TopicResearch): Modules {
  const modules: Modules = {}
  const map = (r: NonNullable<TopicResearch['recipe']>) => ({
    intro: r.intro,
    ingredients: r.ingredients,
    instructions: r.instructions,
    imageUrl: r.imageUrl,
  })
  if (research.recipe) modules.recipe = map(research.recipe)
  if (research.recipe2) modules.recipe2 = map(research.recipe2)
  return modules
}

function voiceToVars(v: VoiceVars): Record<string, string> {
  return {
    writingStyle: v.writingStyle,
    who: v.targetAudience,
    industry: v.industry,
    specialization: v.specialization,
  }
}

// ── Validation (ported, lightweight — logged, non-blocking) ────────────────────

interface ValidationResult {
  completionPercentage: number
  missing: string[]
}

function validateNewsletter(parts: {
  featureArticle: { body: string; title: string } | null
  teasers: Teaser[] | null
  quickHits: QuickHits | null
  fun: Fun | null
  subjectLine: string | null
  previewText: string | null
  research: TopicResearch
  needsRecipe: boolean
}): ValidationResult {
  const checks: Array<[string, boolean]> = [
    ['featureArticle', !!parts.featureArticle && parts.featureArticle.body.length >= 200],
    ['teasers', (parts.teasers?.length ?? 0) >= 3],
    // Tips that went through the check come without the ones it objected to: two or more make the section.
    ['tips', (parts.quickHits?.tips.length ?? 0) >= 2],
    // The section shows four facts (Veit, 2026-12-17); with fewer it counts as incomplete.
    ['facts', (parts.quickHits?.facts.length ?? 0) >= FACTS_WANTED],
    ['trivia', !!parts.fun?.triviaQuestion && !!parts.fun?.triviaAnswer],
    ['joke', !!parts.fun?.joke],
    ['subjectLine', !!parts.subjectLine],
    ['previewText', !!parts.previewText],
    ['video', !!parts.research.video && (!!parts.research.video.url || parts.research.video.manual)],
  ]
  if (parts.needsRecipe) checks.push(['recipe', !!parts.research.recipe])

  const passed = checks.filter(([, ok]) => ok).length
  const missing = checks.filter(([, ok]) => !ok).map(([name]) => name)
  return {
    completionPercentage: Math.round((passed / checks.length) * 100),
    missing,
  }
}

async function generateSubject(topic: { topic: string }, voice: VoiceVars, usage: Usage): Promise<string | null> {
  const s = await runNewsletterPrompt('nl_subject_line', {
    topic: topic.topic,
    who: voice.targetAudience,
  })
  await usage.record(s.response)
  const subject = cleanTextOutput(s.content)
  return subject ? await sanitizeDashesText(subject, { surface: 'nl_subject' }) : null
}

async function generatePreview(
  topic: { topic: string },
  subjectLine: string | null,
  voice: VoiceVars,
  usage: Usage,
): Promise<string | null> {
  const p = await runNewsletterPrompt('nl_preview_text', {
    topic: topic.topic,
    subjectLine: subjectLine ?? '',
    who: voice.targetAudience,
  })
  await usage.record(p.response)
  const preview = cleanTextOutput(p.content)
  return preview ? await sanitizeDashesText(preview, { surface: 'nl_preview' }) : null
}

// ── Shared context ────────────────────────────────────────────────────────────

interface GenContext {
  newsletterId: string
  userId: string
  topic: Prisma.NewsletterTopicGetPayload<{ include: { calendar: true } }>
  voice: VoiceVars
  research: TopicResearch
  usage: Usage
  bullets: string[]
  topicVars: Record<string, string>
  brand: RenderBrand | null
  /** Set where the feature piece is written as a letter (letter.ts): what the letter is given this issue. */
  letter: LetterInputs | null
  /** The second article is written as the short piece (short-piece.ts). Only together with the letter. */
  shortPiece: boolean
  /** The quick facts and the trivia are written from the issue's research (known-facts.ts). Only together with the letter. */
  knownFacts: boolean
  /** The tips are written from the issue's research and checked (known-tips.ts). Only together with the letter. */
  knownTips: boolean
  /** The subject line and the preview text are written from the letter (letter.ts). */
  subjectFromLetter: boolean
  /** The plan the issue holds (issue-plan.ts), or null: an issue written before plans, or not yet planned. */
  plan: IssuePlan | null
}

async function loadGenContext(newsletterId: string): Promise<GenContext> {
  const newsletter = await prisma.newsletter.findUnique({
    where: { id: newsletterId },
    include: { topic: { include: { calendar: true } } },
  })
  if (!newsletter) throw new Error(`Newsletter ${newsletterId} not found`)
  const topic = newsletter.topic
  const calendar = topic.calendar
  const user = await prisma.user.findUnique({
    where: { id: newsletter.userId },
    include: { brandSettings: true, settings: true },
  })
  const voice: VoiceVars = {
    writingStyle: user?.settings?.writingStyle ?? '',
    targetAudience: user?.brandSettings?.who ?? '',
    industry: user?.brandSettings?.industry ?? calendar?.industry ?? '',
    specialization:
      (await specializationLabel(user?.brandSettings?.primarySpecialization ?? calendar?.specializationKey ?? null)) ||
      user?.brandSettings?.specialization ||
      '',
  }
  // The letter (round 2): on where its prompts exist. The account's run of issues so far decides which story,
  // opinion and line of the owner's this one gets, so consecutive issues differ.
  let letter: LetterInputs | null = null
  if (await letterModeOn(newsletter.userId)) {
    const earlier = await prisma.newsletter.findMany({
      where: { userId: newsletter.userId, createdAt: { lt: newsletter.createdAt } },
      orderBy: { createdAt: 'asc' },
      select: { topic: { select: { topic: true, bullet1: true, bullet2: true, bullet3: true } } },
      take: 500,
    })
    const words = (t: { topic: string; bullet1: string; bullet2: string; bullet3: string }) => [t.topic, t.bullet1, t.bullet2, t.bullet3].join(' ')
    letter = await loadLetterInputs(newsletter.userId, [...earlier.map((e) => words(e.topic)), words(topic)])
    // The other sections keep the style note, without its catchphrase examples: they were repeated in every section.
    voice.writingStyle = letter.styleForOtherSections
  }
  // An issue that has a plan keeps it: a section written again gets the same moment and comparison, and the letter
  // the same material (or none), as when the issue was first written.
  const plan = storedPlan(newsletter.plan)
  if (letter && plan && plan.material !== undefined) {
    const kept = plan.material ? letter.candidates?.find((c) => c.key === plan.material?.key) : null
    letter.material = kept ? { kind: kept.kind, text: kept.text } : { kind: 'none', text: '' }
  }
  if (letter) letter.imagePlan = planFor('letter', plan)
  return {
    newsletterId,
    userId: newsletter.userId,
    topic,
    voice,
    research: (topic.research as TopicResearch | null) ?? {},
    usage: new Usage(newsletter.userId),
    bullets: [topic.bullet1, topic.bullet2, topic.bullet3],
    topicVars: {
      topic: topic.topic,
      bullet1: topic.bullet1,
      bullet2: topic.bullet2,
      bullet3: topic.bullet3,
    },
    brand: user?.brandSettings ? toRenderBrand(user.brandSettings) : null,
    letter,
    shortPiece: !!letter && (await shortPieceOn(newsletter.userId)),
    knownFacts: !!letter && (await knownFactsOn(newsletter.userId)),
    knownTips: !!letter && (await knownTipsOn(newsletter.userId)),
    subjectFromLetter: !!letter && (await subjectFromLetterOn(newsletter.userId)),
    plan,
  }
}

/**
 * Plan a whole issue before anything is written: which material the letter is built around (letter-material.ts)
 * and each section's moment and comparison (issue-plan.ts). Sets both on the context and returns the plan to
 * store, or null where neither step is on. Never throws: an issue without a plan is written as before.
 */
async function planWholeIssue(ctx: GenContext): Promise<IssuePlan | null> {
  const { topic, voice, usage, research } = ctx
  const record = async (response: unknown): Promise<void> => {
    await usage.record(response as Parameters<Usage['record']>[0])
  }
  let material: IssuePlan['material'] | undefined
  if (ctx.letter) {
    const pick = await pickFittingMaterial({
      userId: ctx.userId,
      newsletterId: ctx.newsletterId,
      topicDate: topic.date,
      topic: topic.topic,
      angles: ctx.bullets,
      industry: voice.industry,
      candidates: ctx.letter.candidates ?? [],
      record,
    })
    if (pick) {
      ctx.letter.material = pick.material
      material = pick.used
    }
  }
  const sections: Partial<Record<PlanSection, string>> = {
    letter: ctx.letter ? `a personal letter from the owner about the topic. Angles it may draw on: ${ctx.bullets.filter(Boolean).join('; ')}` : `the main article about the topic`,
    joke: 'a short joke on the topic, told by an ordinary person about their own everyday life (plan its moment only; its comparison is always none)',
  }
  if (topic.secondaryTopic) sections.second = `a short practical piece on: ${topic.secondaryTopic}`
  ;(research.teaserSources ?? []).slice(0, 3).forEach((s, i) => {
    sections[`teaser${i + 1}` as PlanSection] = `a short teaser that sends the reader to an outside article${s.headline ? ` ('${s.headline}')` : ''}, on the angle: ${s.bullet}`
  })
  const planned = await makeIssuePlan({ topic: topic.topic, industry: voice.industry, who: voice.targetAudience, sections }, await recentPlans(ctx.userId, ctx.newsletterId), record)
  const plan: IssuePlan | null = planned || material !== undefined ? { sections: planned?.sections ?? {}, ...(material !== undefined ? { material } : {}) } : null
  ctx.plan = plan
  if (ctx.letter) ctx.letter.imagePlan = planFor('letter', plan)
  return plan
}

/** A piece of the issue that failed its check and that the client has not dealt with yet. */
export interface OpenCheck {
  section: 'featureArticle' | 'secondaryArticle'
  label: string
  errors: CheckError[]
  problem: string | null
}

/**
 * The pieces of an issue that still stand in the way of its approval: each failed its check twice and has not been
 * regenerated, edited or confirmed as correct since (Veit, 2026-12-16: "they should be able to regenerate or edit
 * the failed version with exact instructions why they failed"). Pure.
 */
export function openChecks(nl: { featureArticle?: unknown; secondaryArticle?: unknown; sectionsDisabled?: unknown }): OpenCheck[] {
  const off = Array.isArray(nl.sectionsDisabled) ? (nl.sectionsDisabled as unknown[]) : []
  const out: OpenCheck[] = []
  for (const [section, label] of [['featureArticle', 'the letter'], ['secondaryArticle', 'the second article']] as const) {
    // A second article the client has switched off for this issue is not sent, so it holds nothing up.
    if (section === 'secondaryArticle' && off.includes('secondaryArticle')) continue
    const check = (nl[section] as { check?: PieceCheck } | null | undefined)?.check
    if (stillOpen(check)) out.push({ section, label, errors: check!.errors ?? [], problem: check!.problem ?? null })
  }
  return out
}

/** What a client is told when an issue cannot be approved yet. Pure. */
export function notYetApprovable(open: OpenCheck[]): string {
  const what = open.map((o) => o.label).join(' and ')
  return `This newsletter cannot be approved yet: our check found points in ${what} that are still open. Regenerate ${open.length > 1 ? 'them' : 'it'}, edit the text, or confirm that it is correct as written, then approve.`
}

/** Why a failed piece cannot be confirmed as correct; null where it can. Pure. */
export function notConfirmable(stored: unknown): string | null {
  const check = (stored && typeof stored === 'object' ? (stored as { check?: PieceCheck }).check : undefined) ?? undefined
  if (!stillOpen(check)) return 'There is nothing to confirm for this section.'
  // A check that never ran has named nothing the owner could confirm.
  if (check!.problem || !(check!.errors ?? []).length) return 'Our check could not be completed for this section, so there is nothing to confirm. Regenerate it or edit the text.'
  // No price is ever printed (the writer is never given one, so a price in its text is invented).
  if (check!.errors.some(isPriceError)) return 'This section names a price, and a price cannot be confirmed. Regenerate it or edit the text.'
  return null
}

/**
 * A failed piece its owner has read and confirmed as correct as written (Veit, 2026-12-17: the check sometimes
 * objects to something true about the practice). The words stay as they are, the errors stay on record, and the
 * piece no longer stands in the way of approval. Null where there is nothing to confirm. Pure.
 */
export function confirmedByOwner(stored: unknown, now = new Date()): Record<string, unknown> | null {
  if (notConfirmable(stored)) return null
  const article = stored as Record<string, unknown>
  return { ...article, check: { ...(article.check as PieceCheck), resolvedBy: 'owner', resolvedAt: now.toISOString() } }
}

/**
 * Why the points our check found in a piece cannot be fixed in place; null where a fix can be tried (Veit,
 * 2026-12-18: fix the one sentence instead of writing the whole letter again). Pure.
 */
export function notFixable(stored: unknown): string | null {
  const piece = (stored && typeof stored === 'object' ? stored : null) as (CheckablePiece & { check?: PieceCheck }) | null
  const check = piece?.check
  if (!piece || !stillOpen(check)) return 'There is nothing to fix for this section.'
  if (check!.problem || !(check!.errors ?? []).length) return 'Our check could not be completed for this section, so there is no single point to fix. Regenerate it or edit the text.'
  if (!repairable(check!.errors, piece)) return 'These points cannot be fixed one by one. Regenerate the section or edit the text.'
  return null
}

/** What the client is told when the fix did not hold. */
export const FIX_DID_NOT_HOLD = 'We could not fix this point on its own. Regenerate the section, edit the text, or confirm that it is correct as written.'

/**
 * Fix the points our check found in the letter or the second article, in place: the sentence the check quoted is
 * replaced or cut, everything else stays word for word, and the piece goes through the check again. Returns
 * whether the fix held; where it did not, nothing is changed.
 */
export async function fixNewsletterSection(newsletterId: string, section: 'feature' | 'secondary'): Promise<{ fixed: boolean; reason?: string }> {
  // Counted for the issue as its own line (lib/cost-scope.ts): a fix is paid for after the first writing.
  return runInCostScope({ kind: 'newsletter', refId: newsletterId, part: `fix: ${SECTION_COST_PART[section]}` }, () => fixSection(newsletterId, section))
}

async function fixSection(newsletterId: string, section: 'feature' | 'secondary'): Promise<{ fixed: boolean; reason?: string }> {
  const field = section === 'feature' ? 'featureArticle' : 'secondaryArticle'
  const nl = await prisma.newsletter.findUnique({ where: { id: newsletterId }, select: { featureArticle: true, secondaryArticle: true } })
  const stored = nl?.[field] as (CheckedArticle & Record<string, unknown>) | null
  const refused = notFixable(stored)
  if (refused || !stored) return { fixed: false, reason: refused ?? 'There is nothing to fix for this section.' }
  if (!(await repairOn())) return { fixed: false, reason: FIX_DID_NOT_HOLD }
  const ctx = await loadGenContext(newsletterId)
  if (!ctx.letter) return { fixed: false, reason: FIX_DID_NOT_HOLD }
  const research = factsOnly(stored.research ?? '')
  const rules = await advertisingRules(ctx.voice.industry)
  const sources = section === 'feature' ? letterSources(ctx.letter, research, rules) : shortPieceSources({ practice: ctx.letter.practice, spelling: ctx.letter.spelling }, research, rules)
  const errors = stored.check!.errors
  const mended = await repairChecked(stored, errors, sources, ctx.usage)
  const data: Prisma.NewsletterUpdateInput = { cost: { increment: ctx.usage.cost }, inputTokens: { increment: ctx.usage.input }, outputTokens: { increment: ctx.usage.output } }
  if (mended) data[field] = J({ ...mended, check: { passed: true, errors: [], attempts: stored.check!.attempts, ...(stored.check!.turnedDown ? { turnedDown: stored.check!.turnedDown } : {}), repaired: errors } })
  await prisma.newsletter.update({ where: { id: newsletterId }, data })
  if (!mended) return { fixed: false, reason: FIX_DID_NOT_HOLD }
  await renderAndSave(newsletterId)
  logger.info({ newsletterId, section }, '[newsletter/generate] flagged points fixed in place')
  return { fixed: true }
}

/**
 * An edited article as it is saved: the check and the research stay what the SERVER holds (the client sends the
 * whole article back, and neither is its to change), and a piece that had failed its check counts as dealt with
 * once the client has changed its words. Pure.
 */
export function withServerCheck(stored: unknown, edited: unknown, now = new Date()): unknown {
  if (!edited || typeof edited !== 'object' || Array.isArray(edited)) return edited
  const before = (stored && typeof stored === 'object' ? stored : {}) as Record<string, unknown>
  const after = { ...(edited as Record<string, unknown>) }
  delete after.check
  delete after.research
  delete after.regenerations
  if (before.research !== undefined) after.research = before.research
  if (before.regenerations !== undefined) after.regenerations = before.regenerations
  const check = before.check as PieceCheck | undefined
  if (check) {
    const changed = (['title', 'teaser', 'body'] as const).some((k) => typeof after[k] === 'string' && after[k] !== before[k])
    after.check = stillOpen(check) && changed ? { ...check, resolvedBy: 'edit', resolvedAt: now.toISOString() } : check
  }
  return after
}

/** Why a checked piece is not used, in one line for the Errors page. Pure. */
export function notPassedReason(check: PieceCheck): string {
  const found = check.errors.length ? errorsInWords(check.errors) : ''
  return [`did not pass the check after ${check.attempts} version${check.attempts === 1 ? '' : 's'}`, check.problem, found].filter(Boolean).join(': ')
}

/**
 * The second article: the short piece where it is on, otherwise the article chain as before. A short piece that
 * failed its check twice is returned with its errors, like the letter. Throws like the article chain does when
 * nothing usable was written; the caller notes the drop.
 */
async function secondArticle(ctx: GenContext, imageKey: string, keptResearch?: string): Promise<NewsletterArticle | null> {
  const { topic, voice, usage, bullets } = ctx
  if (!topic.secondaryTopic) return null
  if (!ctx.shortPiece || !ctx.letter) return generateArticle(topic.secondaryTopic, bullets, voice, imageKey, usage)
  return generateShortPiece(topic.secondaryTopic, voice, imageKey, usage, { practice: ctx.letter.practice, spelling: ctx.letter.spelling, imagePlan: planFor('second', ctx.plan) }, keptResearch)
}

/**
 * How often a client may have a FLAGGED piece written again (Veit, 2026-12-18: "after a set number of
 * regenerations, we should hide the regenerate button and just go to the area where they have to fix the issue").
 * Every new version costs a writer and a check; a client who keeps pressing Regenerate on a piece the check keeps
 * flagging pays for none of it and gets nowhere. After this many, the ways on are the fix in place, an edit of the
 * marked words, or the owner's confirmation. A piece that is not flagged is not limited.
 */
export const MAX_FLAGGED_REGENERATIONS = 2

/** How often the client has had this piece written again. Pure. */
export function regenerationsOf(stored: unknown): number {
  const n = (stored && typeof stored === 'object' ? (stored as { regenerations?: unknown }).regenerations : 0) as unknown
  return typeof n === 'number' && n > 0 ? Math.floor(n) : 0
}

/** A flagged piece that has used up its regenerations. Pure. */
export function regenerationsUsedUp(stored: unknown): boolean {
  const check = (stored && typeof stored === 'object' ? (stored as { check?: PieceCheck }).check : undefined) ?? undefined
  return stillOpen(check) && regenerationsOf(stored) >= MAX_FLAGGED_REGENERATIONS
}

/** What the client is told when a flagged piece cannot be regenerated once more. Pure. */
export function noMoreRegenerations(label: string): string {
  return `You have regenerated ${label} ${MAX_FLAGGED_REGENERATIONS === 2 ? 'twice' : `${MAX_FLAGGED_REGENERATIONS} times`} and our check still finds a point in it. Use "Fix this point for me", edit the marked text in the preview, or confirm that it is correct as written.`
}

/** Why this section cannot be regenerated now; null where it can. `all` rewrites every piece, so one used-up piece stops it too. Pure. */
export function regenerateRefused(nl: { featureArticle?: unknown; secondaryArticle?: unknown; sectionsDisabled?: unknown }, section: string): string | null {
  const off = Array.isArray(nl.sectionsDisabled) ? (nl.sectionsDisabled as unknown[]) : []
  const pieces = [
    { section: 'feature', stored: nl.featureArticle, label: 'the letter' },
    { section: 'secondary', stored: off.includes('secondaryArticle') ? null : nl.secondaryArticle, label: 'the second article' },
  ]
  const stuck = pieces.find((p) => (section === 'all' || section === p.section) && regenerationsUsedUp(p.stored))
  return stuck ? noMoreRegenerations(stuck.label) : null
}

/** The research of one piece of the issue as bare facts, every one it holds, for the small sections. Pure. */
function pieceFacts(piece: unknown): string {
  return pooledFacts(factsOnly(((piece as CheckedArticle | null)?.research as string | undefined) ?? '', ISSUE_FACTS + 2))
}

/**
 * The quick facts and the trivia from the issue's research. Never throws: where they cannot be written, both
 * sections are left out and the reason is noted.
 */
/** The research the facts, the trivia and the tips are written from: without what speaks for the profession's own treatment. */
function forSmallSections(ctx: GenContext, research: string): string {
  const out = withoutOwnTreatment(research, ctx.voice.industry, [ctx.topic.topic, ctx.topic.secondaryTopic ?? ''].join(' '))
  if (out.left.length) logger.info({ topicId: ctx.topic.id, left: out.left.map((f) => f.slice(0, 120)) }, '[newsletter/generate] facts on the profession\'s own treatment are kept from the small sections')
  return out.research
}

async function knownFactsFor(
  ctx: GenContext,
  feature: unknown,
  second: unknown,
  dropped?: DroppedSection[],
  /**
   * false when a section of an issue that exists is written AGAIN: it then rests on the research the issue holds,
   * and the topic is not searched once more (Veit, 2026-12-18: research reuse "needs to apply to all generations").
   */
  mayResearch = true,
  /** Other texts of the issue that stay as they are; none may state the fact the trivia asks for (trivia-guard.ts). */
  mustNotTell: string[] = [],
): Promise<{ facts: string[]; triviaQuestion: string | null; triviaAnswer: string | null }> {
  try {
    const k = await generateKnownFacts(
      {
        topic: ctx.topic.topic,
        // The facts are on the NEWSLETTER'S topic, like the tips (Veit, 2026-12-17): the letter's research first,
        // the second article's only when that runs out.
        // A fact that speaks for the profession's own treatment is not handed over in an issue on another
        // subject (own-treatment.ts): the facts never sell.
        research: forSmallSections(ctx, pieceFacts(feature)),
        fallbackResearch: forSmallSections(ctx, pieceFacts(second)),
        alreadySaid: [(feature as NewsletterArticle | null)?.body ?? '', (second as NewsletterArticle | null)?.body ?? ''],
        practice: ctx.letter?.practice ?? '',
        spelling: ctx.letter?.spelling ?? 'American',
        mustNotTell,
        // Where the issue's research is too thin for four facts, the newsletter's topic is searched once more.
        ...(mayResearch ? { moreResearch: async (alreadyHave: string) => forSmallSections(ctx, (await pieceResearch(ctx.topic.topic, ctx.bullets, ctx.voice, ctx.usage, alreadyHave)).facts) } : {}),
      },
      ctx.voice,
      ctx.usage,
    )
    // What is missing after the check took an item out is noted with the check's own reason.
    const objected = k.check && !k.check.passed ? `left out after the check: ${errorsInWords(k.check.errors)}` : null
    if (!k.triviaQuestion) noteDropped(dropped, 'trivia', objected ?? 'the writer gave no trivia question for this issue\'s research')
    if (k.facts.length < FACTS_WANTED) noteDropped(dropped, 'facts', k.short ?? objected ?? `the research of this issue gave ${k.facts.length} usable fact${k.facts.length === 1 ? '' : 's'}`)
    return k
  } catch (err) {
    logger.warn({ topicId: ctx.topic.id, err }, '[newsletter/generate] quick facts and trivia from the research failed')
    noteDropped(dropped, 'facts', err)
    noteDropped(dropped, 'trivia', err)
    return { facts: [], triviaQuestion: null, triviaAnswer: null }
  }
}

/**
 * The tips from the issue's research, checked. Never throws: where they cannot be written, the section is left out
 * and the reason is noted; null then tells a caller that has older tips to keep them.
 */
async function knownTipsFor(ctx: GenContext, feature: unknown, facts: string[], dropped?: DroppedSection[], trivia?: { question: string | null; answer: string | null }): Promise<string[] | null> {
  try {
    // The fact the trivia rests on is kept from the tips, so that no tip gives the answer away (own-treatment.ts).
    const forTips = withoutFactBehind(forSmallSections(ctx, pieceFacts(feature)), trivia?.answer)
    if (forTips.left) logger.info({ topicId: ctx.topic.id, fact: forTips.left.slice(0, 160) }, '[newsletter/generate] the trivia\'s fact is kept from the tips')
    const k = await generateKnownTips(
      {
        topic: ctx.topic.topic,
        angles: ctx.bullets,
        // The tips are on the NEWSLETTER'S topic (Veit, 2026-12-17), so they rest on the research of the letter,
        // which is written on that topic, and not on the second article's, which has a topic of its own.
        research: forTips.research,
        practiceOffers: ctx.letter?.practiceOffers ?? '',
        alreadySaid: [(feature as NewsletterArticle | null)?.body ?? '', facts.join('\n'), [trivia?.question, trivia?.answer].filter(Boolean).join(' ')],
        practice: ctx.letter?.practice ?? '',
        spelling: ctx.letter?.spelling ?? 'American',
      },
      ctx.voice,
      ctx.usage,
    )
    // The last word is the code's: a tip that states the trivia's fact goes, whatever the writer was told.
    const clean = withoutSpoilers(k.tips, triviaFact(pooledFacts(pieceFacts(feature)), trivia?.answer))
    if (clean.out.length) logger.info({ topicId: ctx.topic.id, tips: clean.out.length }, '[newsletter/generate] a tip that gave the trivia away was taken out')
    k.tips = clean.kept
    if (k.tips.length < 2) noteDropped(dropped, 'tips', k.check && !k.check.passed ? `left out after the check: ${errorsInWords(k.check.errors)}` : `the writer gave ${k.tips.length} usable tip${k.tips.length === 1 ? '' : 's'}`)
    return k.tips
  } catch (err) {
    logger.warn({ topicId: ctx.topic.id, err }, '[newsletter/generate] tips from the research failed')
    noteDropped(dropped, 'tips', err)
    return null
  }
}

// ── Cover summary image ─────────────────────────────────────────────────────

/** Build the cover's tile items (priority order, cap 6) from the edition content. */
function coverItems(
  featureArticle: NewsletterArticle | null,
  secondaryArticle: NewsletterArticle | null,
  teasers: Teaser[] | null,
  research: TopicResearch,
): CoverItem[] {
  const items: CoverItem[] = []
  if (featureArticle) items.push({ headline: featureArticle.title })
  for (const t of teasers ?? []) items.push({ headline: t.headline || t.title })
  if (secondaryArticle) items.push({ headline: secondaryArticle.title })
  if (research.recipe?.title) items.push({ headline: research.recipe.title })
  return items.filter((i) => i.headline?.trim()).slice(0, 6)
}

/** Resolve the cover palette from the brand (example defaults). */
function coverColors(brand: RenderBrand | null): CoverColors {
  return {
    headerBg: brand?.nlHeaderBgColor?.trim() || '#011328',
    sections: [
      brand?.nlSectionColor1?.trim() || '#fa00bb',
      brand?.nlSectionColor2?.trim() || '#00bbf9',
      brand?.nlSectionColor3?.trim() || '#00142b',
      brand?.nlSectionColor4?.trim() || '#00dd81',
    ],
  }
}

/** Build + persist the cover image for an edition. Best-effort (non-fatal). */
async function buildAndSaveCover(
  ctx: GenContext,
  featureArticle: NewsletterArticle | null,
  secondaryArticle: NewsletterArticle | null,
  teasers: Teaser[] | null,
): Promise<void> {
  const items = coverItems(featureArticle, secondaryArticle, teasers, ctx.research)
  if (items.length === 0) return
  try {
    // Brand-character mood line for the cover, borrowed from the stored
    // website-derived diagram guide (null-safe: absent guide → no line).
    const bs = await prisma.brandSettings
      .findFirst({ where: { userId: ctx.userId }, select: { diagramStyleGuide: true } })
      .catch(() => null)
    const brandCharacter = bs?.diagramStyleGuide?.match(/A "[^"]+" look[^\n]*/)?.[0] ?? null

    const { summaryTitle, summaryImageUrl } = await generateCoverImage({
      keyPrefix: `${ctx.topic.id}/${ctx.userId}`,
      industry: ctx.voice.industry,
      who: ctx.voice.targetAudience,
      editionDate: ctx.topic.date,
      items,
      colors: coverColors(ctx.brand),
      usage: ctx.usage,
      brandCharacter,
    })
    const data: Prisma.NewsletterUpdateInput = {}
    if (summaryTitle) data.summaryTitle = summaryTitle
    if (summaryImageUrl) data.summaryImageUrl = summaryImageUrl
    if (Object.keys(data).length > 0) {
      await prisma.newsletter.update({ where: { id: ctx.newsletterId }, data })
    }
  } catch (err) {
    logger.warn({ newsletterId: ctx.newsletterId, err }, '[newsletter/generate] cover build failed')
  }
}

// ── Render + validate persistence ──────────────────────────────────────────────

/** Coerce the BrandSettings.socialMediaLinks JSON into the typed render shape. */
export function normalizeSocialLinks(v: unknown): RenderBrand['socialMediaLinks'] {
  if (!Array.isArray(v)) return null
  const out = v
    .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
    .filter((x) => typeof x.url === 'string' && (x.url as string).trim())
    .map((x) => ({ platform: typeof x.platform === 'string' ? x.platform : '', url: x.url as string }))
  return out.length > 0 ? out : null
}

export function toRenderBrand(
  b: (Partial<Omit<RenderBrand, 'socialMediaLinks'>> & { socialMediaLinks?: unknown }) | null,
): RenderBrand {
  if (!b) return {}
  return {
    organizationName: b.organizationName,
    defaultAuthorName: b.defaultAuthorName,
    organizationLogoUrl: b.organizationLogoUrl,
    organizationAddress: b.organizationAddress,
    organizationEmail: b.organizationEmail,
    organizationPhone: b.organizationPhone,
    socialMediaLinks: normalizeSocialLinks(b.socialMediaLinks),
    addressLine1: b.addressLine1,
    addressLine2: b.addressLine2,
    addressLocality: b.addressLocality,
    addressRegion: b.addressRegion,
    postalCode: b.postalCode,
    addressCountryName: b.addressCountryName,
    nlLogoUrl: b.nlLogoUrl,
    nlLogoLightUrl: b.nlLogoLightUrl,
    nlLogoDarkUrl: b.nlLogoDarkUrl,
    nlLogoColorUrl: b.nlLogoColorUrl,
    nlLogoColorLuminance: b.nlLogoColorLuminance,
    nlHeaderLogoVariant: b.nlHeaderLogoVariant,
    nlHeaderTextColor: b.nlHeaderTextColor,
    nlHeaderLogoLayout: b.nlHeaderLogoLayout,
    nlFooterLogoVariant: b.nlFooterLogoVariant,
    nlFooterLogoWidth: b.nlFooterLogoWidth,
    nlFooterDisclaimer: b.nlFooterDisclaimer,
    nlLogoWidth: b.nlLogoWidth,
    nlHeaderBgColor: b.nlHeaderBgColor,
    nlFooterBgColor: b.nlFooterBgColor,
    nlSectionColor1: b.nlSectionColor1,
    nlSectionColor2: b.nlSectionColor2,
    nlSectionColor3: b.nlSectionColor3,
    nlSectionColor4: b.nlSectionColor4,
    nlBandTextColor: b.nlBandTextColor,
    nlBodyFontSize: b.nlBodyFontSize,
    nlFooterTextColor: b.nlFooterTextColor,
    nlSectionsDisabled: b.nlSectionsDisabled,
    nlFontFamily: b.nlFontFamily,
    nlFontColor: b.nlFontColor,
    nlHeadingFontWeight: b.nlHeadingFontWeight,
    nlBodyFontWeight: b.nlBodyFontWeight,
    nlLinkColor: b.nlLinkColor,
    // Button colors (run-3 finding: NEVER mapped here — every render dropped
    // the client's approved button color/label; the completeness test below
    // guards this whole class from recurring).
    nlButtonColor: b.nlButtonColor,
    nlButtonTextColor: b.nlButtonTextColor,
  }
}

/**
 * Select the offers to include for an edition: one evergreen (no dates) + one
 * seasonal whose window contains the edition's day (UTC). Highest priority wins.
 */
async function selectOffers(userId: string, editionDate: Date) {
  const offers = await prisma.newsletterOffer.findMany({
    where: { userId, enabled: true },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
  })
  const dayNum = (x: Date) => Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate())
  const ed = dayNum(new Date(editionDate))
  const toRender = (o: (typeof offers)[number]) => ({
    title: o.title,
    body: o.body,
    ctaLabel: o.ctaLabel,
    ctaUrl: o.ctaUrl,
    imageUrl: o.imageUrl,
  })
  const inWindow = (o: (typeof offers)[number]) => {
    if (!o.startDate && !o.endDate) return false
    const s = o.startDate ? dayNum(o.startDate) : -Infinity
    const e = o.endDate ? dayNum(o.endDate) : Infinity
    return ed >= s && ed <= e
  }
  const evergreen = offers.find((o) => !o.startDate && !o.endDate)
  const seasonal = offers.find((o) => inWindow(o))
  return {
    evergreen: evergreen ? toRender(evergreen) : null,
    seasonal: seasonal ? toRender(seasonal) : null,
  }
}

/**
 * Recompute validation from the row's current columns, render the magazine HTML,
 * and persist both. Idempotent — safe to call after a full generate or a
 * single-section regenerate.
 */
/** Fresh EDIT-MODE render for the review WYSIWYG (anchors + bridge; not cached). */
export async function renderEditPreview(newsletterId: string): Promise<string> {
  const nl = await prisma.newsletter.findUnique({ where: { id: newsletterId }, include: { topic: true } })
  if (!nl) throw new Error(`Newsletter ${newsletterId} not found`)
  const brandRow = await brandSettingsForUser(nl.userId)
  const research = (nl.topic.research as TopicResearch | null) ?? {}
  const video = (research.video as RenderVideo | undefined) ?? null
  const offers = await selectOffers(nl.userId, nl.topic.date)
  const input = buildRenderInput(nl, video, nl.topic.date, offers)
  input.disabledSections = Array.isArray(nl.sectionsDisabled) ? (nl.sectionsDisabled as string[]) : null
  return renderNewsletterHtml(input, toRenderBrand(brandRow), { editMode: true })
}

export async function renderAndSave(newsletterId: string): Promise<string> {
  const nl = await prisma.newsletter.findUnique({
    where: { id: newsletterId },
    include: { topic: true },
  })
  if (!nl) throw new Error(`Newsletter ${newsletterId} not found`)
  const brandRow = await brandSettingsForUser(nl.userId)
  const research = (nl.topic.research as TopicResearch | null) ?? {}
  const video = (research.video as RenderVideo | undefined) ?? null

  const feature = nl.featureArticle as { body?: string; title?: string } | null
  const qh = nl.quickHits as QuickHits | null
  const fun = nl.fun as Fun | null
  const validation = validateNewsletter({
    featureArticle: feature ? { body: feature.body ?? '', title: feature.title ?? '' } : null,
    teasers: nl.teasers as Teaser[] | null,
    quickHits: qh,
    fun,
    subjectLine: nl.subjectLine,
    previewText: nl.previewText,
    research,
    needsRecipe: !!nl.topic.recipe,
  })

  const offers = await selectOffers(nl.userId, nl.topic.date)
  const input = buildRenderInput(nl, video, nl.topic.date, offers)
  input.disabledSections = Array.isArray(nl.sectionsDisabled) ? (nl.sectionsDisabled as string[]) : null

  // Recipes come from SHARED topic research rendered verbatim (no per-client LLM
  // call), so pre-sanitizer research can still carry em-dashes — clean them at
  // render time. Non-fatal; covers old research without re-running it.
  for (const recipe of [input.modules?.recipe, input.modules?.recipe2]) {
    if (!recipe) continue
    try {
      recipe.intro = await sanitizeDashesText(recipe.intro, { newsletterId, surface: 'recipe_intro' })
      recipe.ingredients = await sanitizeDashesText(recipe.ingredients, { newsletterId, surface: 'recipe_ingredients' })
      recipe.instructions = await sanitizeDashesText(recipe.instructions, { newsletterId, surface: 'recipe_instructions' })
    } catch {
      /* keep original */
    }
  }

  // Offer cards are human/admin-authored stored text (same class as the footer
  // disclaimer was) — full-elimination policy applies to them too.
  for (const offer of [input.seasonalOffer, input.evergreenOffer]) {
    if (!offer) continue
    try {
      offer.title = await sanitizeDashesText(offer.title, { newsletterId, surface: 'offer_title' })
      offer.body = await sanitizeDashesText(offer.body, { newsletterId, surface: 'offer_body' })
    } catch {
      /* keep original */
    }
  }

  const html = renderNewsletterHtml(input, toRenderBrand(brandRow))
  await prisma.newsletter.update({
    where: { id: newsletterId },
    data: { renderedHtml: html, validation: J(validation) },
  })
  return html
}

// ── Entry point — full generation ──────────────────────────────────────────────

/**
 * Generate the voiced content for one (userId, topicId) and set
 * status=ready_for_review. The Newsletter row must already exist (enqueue creates
 * it). Assumes ensureTopicResearch has run (the handler calls it first).
 */
export async function generateNewsletterForCustomer(
  userId: string,
  topicId: string,
  /**
   * The research of an issue that is being written again as a whole ("Regenerate everything"): the new letter and
   * the new second article rest on it, so the issue keeps its facts and pays for no second search.
   */
  kept: { feature?: string; secondary?: string } = {},
): Promise<void> {
  const row = await prisma.newsletter.findUnique({
    where: { userId_topicId: { userId, topicId } },
    select: { id: true },
  })
  if (!row) throw new Error(`Newsletter (${userId}, ${topicId}) not found`)
  // Counted for this issue (lib/cost-scope.ts). The job and "Regenerate everything" have already said so; a caller
  // that has not gets the scope here.
  return runInCostScopeIfNone({ kind: 'newsletter', refId: row.id, userId }, () => writeIssue(row.id, userId, topicId, kept))
}

async function writeIssue(newsletterId: string, userId: string, topicId: string, kept: { feature?: string; secondary?: string }): Promise<void> {
  const row = { id: newsletterId }
  const ctx = await loadGenContext(row.id)
  const { topic, voice, research, usage, bullets, topicVars } = ctx
  // Every optional section that fails is noted here with its reason and recorded at the end (see dropped.ts).
  const dropped: DroppedSection[] = []
  // Before anything is written: the letter's material and each section's own moment and comparison.
  const plan = await withCostPart('issue plan', () => planWholeIssue(ctx))

  // Feature + secondary articles run in PARALLEL — fully independent (distinct
  // imageKeys; plain-language imagery dedup is per-article). Feature stays
  // required (its rejection aborts the edition); secondary stays optional.
  // See .plans/production-throughput.implementation-plan.md Phase 1b.
  const letterSettings = ctx.letter
  const [featureArticle, secondaryArticle] = await Promise.all([
    withCostPart(SECTION_COST_PART.feature, () =>
      letterSettings
        ? generateLetter(topic.topic, bullets, voice, `${topic.id}/${userId}-feature`, usage, letterSettings, { research: kept.feature })
        : generateArticle(topic.topic, bullets, voice, `${topic.id}/${userId}-feature`, usage),
    ),
    withCostPart(SECTION_COST_PART.secondary, () => secondArticle(ctx, `${topic.id}/${userId}-secondary`, kept.secondary)).catch((err) => {
      logger.warn({ topicId, err }, '[newsletter/generate] secondary article failed')
      noteDropped(dropped, 'secondaryArticle', err)
      return null
    }),
  ])
  // A piece that failed its check twice is saved with its errors. The issue still goes to the client, who sees
  // exactly what the check objected to and regenerates or edits the piece before the issue can be approved.
  const flagged = openChecks({ featureArticle, secondaryArticle })

  // Teasers, quick-hits, fun (all fault-tolerant) — also independent of each other.
  const [teasers, quickHits, fun] = await Promise.all([
    withCostPart(SECTION_COST_PART.teasers, () => voiceTeasers(research.teaserSources ?? [], voice, usage, plan)).catch((err): Teaser[] | null => {
      logger.warn({ topicId, err }, '[newsletter/generate] teasers failed')
      noteDropped(dropped, 'teasers', err)
      return null
    }),
    withCostPart(SECTION_COST_PART.quickHits, () => generateQuickHits(topicVars, voice, usage, dropped, !ctx.knownFacts, !ctx.knownTips)),
    withCostPart(SECTION_COST_PART.fun, () => generateFun(topicVars, voice, usage, dropped, !ctx.knownFacts, plan)),
  ])
  if (ctx.knownFacts) {
    // The teasers and the joke are written already and stay: the trivia may not ask for something they state.
    const written = [...(teasers ?? []).map((t) => [t.title, t.body, t.cta].join(' ')), fun.joke ?? '']
    const known = await withCostPart(SECTION_COST_PART.quickHits, () => knownFactsFor(ctx, featureArticle, secondaryArticle, dropped, true, written))
    quickHits.facts = known.facts
    fun.triviaQuestion = known.triviaQuestion
    fun.triviaAnswer = known.triviaAnswer
  }
  // After the facts, so that no tip repeats one of them.
  if (ctx.knownTips) quickHits.tips = (await withCostPart(SECTION_COST_PART.quickHits, () => knownTipsFor(ctx, featureArticle, quickHits.facts, dropped, { question: fun.triviaQuestion, answer: fun.triviaAnswer }))) ?? []
  const modules = buildModules(research)
  // A recipe the topic asks for comes from the shared topic research; when that has none, say why.
  for (const slot of ['recipe', 'recipe2'] as const) {
    if (topic[slot] && !research[slot]) {
      noteDropped(dropped, slot, research.problems?.[slot] ?? `the topic research has no ${slot} (research status: ${topic.researchStatus})`)
    }
  }

  let subjectLine: string | null = null
  let previewText: string | null = null
  if (ctx.letter && ctx.subjectFromLetter) {
    // From the letter, checked against it; the letter's own title and teaser where nothing better passes.
    const forSubject = ctx.letter
    const pair = await withCostPart(SECTION_COST_PART.subject, () => letterSubject(featureArticle, forSubject, factsOnly((featureArticle as CheckedArticle).research ?? ''), voice.industry, usage))
    subjectLine = pair.subjectLine || null
    previewText = pair.previewText || null
  } else {
    try {
      subjectLine = await withCostPart(SECTION_COST_PART.subject, () => generateSubject(topic, voice, usage))
    } catch (err) {
      logger.warn({ topicId, err }, '[newsletter/generate] subject line failed')
      noteDropped(dropped, 'subjectLine', err)
    }
    try {
      const subjectSoFar = subjectLine
      previewText = await withCostPart(SECTION_COST_PART.subject, () => generatePreview(topic, subjectSoFar, voice, usage))
    } catch (err) {
      logger.warn({ topicId, err }, '[newsletter/generate] preview text failed')
      noteDropped(dropped, 'previewText', err)
    }
  }

  // Persist sections that produced content (Json columns can't be set to plain
  // null via Prisma; leaving them out keeps the default null).
  const data: Prisma.NewsletterUpdateInput = {
    status: 'ready_for_review',
    cost: usage.cost,
    inputTokens: usage.input,
    outputTokens: usage.output,
    featureArticle: J(featureArticle),
    quickHits: J(quickHits),
    fun: J(fun),
  }
  if (secondaryArticle) data.secondaryArticle = J(secondaryArticle)
  if (teasers && teasers.length > 0) data.teasers = J(teasers)
  if (Object.keys(modules).length > 0) data.modules = J(modules)
  if (subjectLine) data.subjectLine = subjectLine
  if (previewText) data.previewText = previewText
  if (plan) data.plan = J(plan)

  await prisma.newsletter.update({ where: { id: row.id }, data })
  if (dropped.length) {
    logger.warn({ topicId, userId, dropped }, '[newsletter/generate] sections dropped')
    await recordDroppedSections({ userId, newsletterId: row.id, topicId, dropped })
  }

  // Cover summary image (best-effort) — sets summaryImageUrl before we render.
  await withCostPart(SECTION_COST_PART.summaryImage, () => buildAndSaveCover(ctx, featureArticle, secondaryArticle, teasers))

  // Render + validate from the persisted row.
  await withCostPart('render', () => renderAndSave(row.id))
  if (flagged.length) {
    logger.warn({ topicId, userId, flagged }, '[newsletter/generate] a piece did not pass its check: the client has to regenerate or edit it')
    // To operations only (alerts.ts), and onto the Errors page with the exact words the check objected to.
    await sendFailureAlert({
      userId,
      errorType: 'newsletter_check_failed',
      message: `Newsletter needs the client's attention before it can be approved: ${flagged.map((f) => `${f.label} ${notPassedReason({ passed: false, attempts: 2, errors: f.errors, ...(f.problem ? { problem: f.problem } : {}) })}`).join(' || ')}`.slice(0, 3000),
      context: { newsletterId: row.id, topicId, flagged },
    }).catch(() => {})
  }
  logger.info({ topicId, userId, cost: usage.cost }, '[newsletter/generate] ready_for_review')
}

// ── Single-section regeneration ────────────────────────────────────────────────

/** How each section is named on an issue's cost sheet (lib/cost-scope.ts, lib/cost-sheet.ts). */
const SECTION_COST_PART: Record<Exclude<NewsletterSection, 'all'>, string> = {
  feature: 'letter',
  secondary: 'second article',
  teasers: 'teasers',
  quickHits: 'facts and tips',
  fun: 'fun section',
  modules: 'video and recipe',
  subject: 'subject and preview',
  preview: 'subject and preview',
  summaryImage: 'cover image',
}

export type NewsletterSection =
  | 'feature'
  | 'secondary'
  | 'teasers'
  | 'quickHits'
  | 'fun'
  | 'modules'
  | 'subject'
  | 'preview'
  | 'summaryImage'
  | 'all'

/**
 * Re-run one section's generator, write just its column, bump cost, then re-render
 * + re-validate. 'all' re-runs the whole edition.
 */
export async function regenerateNewsletterSection(
  newsletterId: string,
  section: NewsletterSection,
): Promise<void> {
  // Counted for the issue, apart from its first writing (lib/cost-scope.ts): every part named inside carries
  // "regenerated: ", so the cost sheet shows what the second and third writings added.
  return runInCostScope(
    { kind: 'newsletter', refId: newsletterId, partPrefix: 'regenerated: ', part: section === 'all' ? null : SECTION_COST_PART[section] },
    () => regenerateSection(newsletterId, section),
  )
}

async function regenerateSection(newsletterId: string, section: NewsletterSection): Promise<void> {
  if (section === 'all') {
    const nl = await prisma.newsletter.findUnique({
      where: { id: newsletterId },
      select: { userId: true, topicId: true, featureArticle: true, secondaryArticle: true },
    })
    if (!nl) throw new Error(`Newsletter ${newsletterId} not found`)
    // The whole issue is written again on the research it already holds: the same facts, and no second search.
    await generateNewsletterForCustomer(nl.userId, nl.topicId, {
      feature: (nl.featureArticle as CheckedArticle | null)?.research,
      secondary: (nl.secondaryArticle as CheckedArticle | null)?.research,
    })
    return
  }

  const ctx = await loadGenContext(newsletterId)
  const { topic, voice, research, usage, bullets, topicVars, userId } = ctx
  const data: Prisma.NewsletterUpdateInput = {}
  // The piece as it stands: its research is kept for the new version (no second search, and the same facts as the
  // rest of the issue), and its count of regenerations goes up by one.
  const before = section === 'feature' || section === 'secondary' ? await prisma.newsletter.findUnique({ where: { id: newsletterId }, select: { featureArticle: true, secondaryArticle: true } }) : null
  const again = <T extends object>(piece: T, stored: unknown): T & { regenerations: number } => ({ ...piece, regenerations: regenerationsOf(stored) + 1 })

  switch (section) {
    case 'feature': {
      // A new letter that fails its check is saved like any other, with its errors: the client sees exactly what
      // the check objected to and regenerates again or edits it.
      const old = before?.featureArticle as CheckedArticle | null | undefined
      // A letter of an issue from before the plans has no note of its material: it is chosen by fit now, and noted.
      if (ctx.letter && (!ctx.plan || ctx.plan.material === undefined)) {
        const pick = await pickFittingMaterial({ userId, newsletterId, topicDate: topic.date, topic: topic.topic, angles: bullets, industry: voice.industry, candidates: ctx.letter.candidates ?? [], record: async (r) => { await usage.record(r as Parameters<Usage['record']>[0]) } })
        if (pick) {
          ctx.letter.material = pick.material
          data.plan = J({ sections: ctx.plan?.sections ?? {}, material: pick.used })
        }
      }
      const written: CheckedArticle = ctx.letter
        ? await generateLetter(topic.topic, bullets, voice, `${topic.id}/${userId}-feature`, usage, ctx.letter, { research: old?.research })
        : await generateArticle(topic.topic, bullets, voice, `${topic.id}/${userId}-feature`, usage)
      const feature = again(written, old)
      data.featureArticle = J(feature)
      // A new letter has a new idea, so the two lines that announce it are written again from it.
      if (ctx.letter && ctx.subjectFromLetter) {
        const pair = await letterSubject(feature, ctx.letter, factsOnly(feature.research ?? ''), voice.industry, usage)
        if (pair.subjectLine) data.subjectLine = pair.subjectLine
        if (pair.previewText) data.previewText = pair.previewText
      }
      break
    }
    case 'secondary': {
      if (!topic.secondaryTopic) throw new Error('No secondary topic for this edition')
      const old = before?.secondaryArticle as CheckedArticle | null | undefined
      const written = await secondArticle(ctx, `${topic.id}/${userId}-secondary`, old?.research)
      data.secondaryArticle = J(written ? again(written, old) : written)
      break
    }
    case 'teasers':
      data.teasers = J(await voiceTeasers(research.teaserSources ?? [], voice, usage, ctx.plan))
      break
    case 'quickHits': {
      const quick = await generateQuickHits(topicVars, voice, usage, undefined, !ctx.knownFacts, !ctx.knownTips)
      if (ctx.knownFacts || ctx.knownTips) {
        const stored = await prisma.newsletter.findUnique({ where: { id: newsletterId }, select: { featureArticle: true, secondaryArticle: true, quickHits: true, fun: true } })
        const old = stored?.quickHits as QuickHits | null
        if (ctx.knownFacts) {
          const known = await knownFactsFor(ctx, stored?.featureArticle, stored?.secondaryArticle, undefined, false)
          // The trivia the issue holds stays, so no new fact may state what it asks for (trivia-guard.ts).
          const heldTrivia = (stored?.fun as { triviaAnswer?: string | null } | null)?.triviaAnswer
          const secret = triviaFact(pooledFacts(pieceFacts(stored?.featureArticle), pieceFacts(stored?.secondaryArticle)), heldTrivia)
          // The new facts first; where fewer than four passed, the ones the client has fill the section up.
          // The facts the client had fill the section up, but never one that gives the trivia away.
          quick.facts = fillFacts(withoutSpoilers(known.facts, secret).kept, withoutSpoilers(old?.facts ?? [], secret).kept)
        }
        if (ctx.knownTips) {
          const storedFun = stored?.fun as { triviaQuestion?: string | null; triviaAnswer?: string | null } | null
          const tips = await knownTipsFor(ctx, stored?.featureArticle, quick.facts, undefined, { question: storedFun?.triviaQuestion ?? null, answer: storedFun?.triviaAnswer ?? null })
          // The same for the tips: no new ones, so the ones the client has stay, except one that gives the trivia away.
          quick.tips = tips?.length ? tips : withoutSpoilers(old?.tips ?? [], triviaFact(pooledFacts(pieceFacts(stored?.featureArticle), pieceFacts(stored?.secondaryArticle)), storedFun?.triviaAnswer)).kept
        }
      }
      data.quickHits = J(quick)
      break
    }
    case 'fun': {
      const fun = await generateFun(topicVars, voice, usage, undefined, !ctx.knownFacts, ctx.plan)
      if (ctx.knownFacts) {
        const stored = await prisma.newsletter.findUnique({ where: { id: newsletterId }, select: { featureArticle: true, secondaryArticle: true, fun: true, quickHits: true } })
        // The facts and tips the issue holds stay, so the new trivia may not ask for something they state.
        const held = stored?.quickHits as QuickHits | null
        const known = await knownFactsFor(ctx, stored?.featureArticle, stored?.secondaryArticle, undefined, false, [...(held?.facts ?? []), ...(held?.tips ?? [])])
        const old = stored?.fun as Fun | null
        fun.triviaQuestion = known.triviaQuestion ?? old?.triviaQuestion ?? null
        fun.triviaAnswer = known.triviaQuestion ? known.triviaAnswer : (old?.triviaAnswer ?? null)
      }
      data.fun = J(fun)
      break
    }
    case 'modules':
      data.modules = J(buildModules(research))
      break
    case 'subject':
    case 'preview': {
      const nl = await prisma.newsletter.findUnique({
        where: { id: newsletterId },
        select: { subjectLine: true, featureArticle: true },
      })
      const stored = nl?.featureArticle as CheckedArticle | null
      if (ctx.letter && ctx.subjectFromLetter && stored?.body) {
        const pair = await letterSubject(stored, ctx.letter, factsOnly(stored.research ?? ''), voice.industry, usage)
        if (section === 'subject') data.subjectLine = pair.subjectLine || null
        else data.previewText = pair.previewText || null
      } else if (section === 'subject') {
        data.subjectLine = (await generateSubject(topic, voice, usage)) ?? null
      } else {
        data.previewText = (await generatePreview(topic, nl?.subjectLine ?? null, voice, usage)) ?? null
      }
      break
    }
    case 'summaryImage': {
      const nl = await prisma.newsletter.findUnique({
        where: { id: newsletterId },
        select: { featureArticle: true, secondaryArticle: true, teasers: true },
      })
      await buildAndSaveCover(
        ctx,
        (nl?.featureArticle as NewsletterArticle | null) ?? null,
        (nl?.secondaryArticle as NewsletterArticle | null) ?? null,
        (nl?.teasers as Teaser[] | null) ?? null,
      )
      break
    }
  }

  data.cost = { increment: usage.cost }
  data.inputTokens = { increment: usage.input }
  data.outputTokens = { increment: usage.output }

  await prisma.newsletter.update({ where: { id: newsletterId }, data })
  await renderAndSave(newsletterId)
  logger.info({ newsletterId, section }, '[newsletter/generate] section regenerated')
}
