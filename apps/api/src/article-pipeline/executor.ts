import { prisma } from '@omniply/shared'
import { logger } from '../lib/logger'
import { StepRunner } from './step-runner'
import { DuplicateKeywordError, validatePrimaryKeywordUniqueness } from './keyword-validator'
import { assignOutlineFramework } from './outline-assignment'
import { sanitizeKeywordJson, sanitizeKeywordText } from './keyword-sanitizer'
import type { PipelineContext } from './variable-resolver'
import { validateCitationUrls } from './citation-validator'
import { insertInlineCitations } from './citation-inserter'
import { rankCitationPool, enrichTitles } from './citation-policy'
import { cleanStepOutput } from './approval-service'
import { getBoss, QUEUES } from '../queues/index'
import { resolveGroundingUrls } from './grounding-resolver'
import { injectClientStory } from './client-stories/select'
import { sanitizeDashes } from '../lib/text/dash-sanitizer'
import { gateHedges } from '../lib/text/hedge-gate'
import { runEditorPass } from '../lib/text/editor-pass'
import { verifyFactSources, anchorFactSourcesJudged, pubmedFill, loadFactSources, SOURCE_FLOOR, type FactSource, type GroundingSupportPages } from './source-verify'
import { liveAnchorJudge } from './anchor-judge'
import { measurementSystemFor } from './units'
import { checkSupport } from './source-support'
import { resolveChunkUrisIndexed } from './grounding-resolver'
import { restoreBoundary } from '../lib/text/boundary-restore'
import { runRetrievalResearch } from './research-retrieval'
import { verticalForUser } from '../lib/prompt-resolver'
import { quoteInPage } from './source-support'
import { researchUnitsFor } from './research-units'
import { recordLLMUsage } from '../lib/llm-usage'
import type { StepRunResult } from './step-runner'
import { withoutUnansweredQuestions } from './question-headings'
import { readerEnglishFor } from './english'
import { resolveVoice, runTake, runCoreFacts, runVoiceCorrection, runBeliefCheck, runContainment, runHabitTrim, runOwnWords, voiceRewriters, VOICE_STEPS } from './voice/run'
import { jurisdictionFor } from './jurisdiction'
import { serpGeoFor } from './faq-oxylabs'
import { brandSettingsForUser } from '@omniply/shared'

// B16: step 12 (find_citations) retired — every URL it produced was typed by the
// model; the references list is now built from the sources actually used.
const PHASE_A_STEPS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
/** Voice path (author-voice plan, stage 2): the author's take and the core facts are worked out before the writer starts. */
const PHASE_A_STEPS_VOICE = [0, 1, 2, 3, 4, 5, 6, 7, 8, VOICE_STEPS.take, VOICE_STEPS.core, 9, 10, 11]
const MAX_KEYWORD_RETRIES = 3

/** Prose steps that get em-dash elimination right after completion (title + final
 * fact-adjusted body — the body MUST be sanitized before inline-citation insertion,
 * since tier 2 skips sentences containing markup). See
 * .plans/de-ai-writing.implementation-plan.md. */
const DASH_SANITIZE_STEPS = new Set([0, 11])

/** The fact-adjusted body gets the narrated-constraint gate (hedge-gate.ts)
 * before dash sanitation, so any rewrite is dash-cleaned too. */
const HEDGE_GATE_STEPS = new Set([11])

/** Editor pass (editor-pass.ts): stock phrases, citation metadata, repeated
 * section openers, sections with no first-person presence, text glyphs. Runs
 * after the hedge gate and before dash sanitation at step 11. EDITOR_PASS=0 disables. */
const EDITOR_PASS_STEPS = new Set([11])

/** Research outputs whose [Source: …] tags are identity-verified and repaired
 * before the writer sees them (source-verify.ts). SOURCE_VERIFY=0 disables. */
const SOURCE_VERIFY_STEPS = new Set([7, 8])

/** B21: research mode for steps 7/8. 'retrieval' (DEFAULT since 2026-11-11, Veit's ruling after
 * the B21 series) = our own retrieval: PubMed API + site-restricted search + page extraction with
 * verbatim quotes, verified on provenance. 'grounded' = the Gemini grounded-search path, selectable
 * only by hand with RESEARCH_MODE=grounded. It is no longer an automatic fallback (2026-11-24). */
const RESEARCH_MODE = process.env.RESEARCH_MODE === 'grounded' ? 'grounded' : 'retrieval'
const RETRIEVAL_MIN_FACTS = 8

/** Steps whose Gemini grounding sources should be captured as research sources (Tier 1 citations). */
const GROUNDING_CAPTURE_STEPS = new Set([6, 7, 8, 10])

/** Executes Phase A (Steps 0–12) for a given ArticleJob. */
export async function runPipelinePhaseA(jobId: string): Promise<void> {
  // Load job + topic
  const job = await prisma.articleJob.findUniqueOrThrow({
    where: { id: jobId },
    include: { topic: true },
  })

  // Fill topic.realCaseStudies from the account's client-story bank if the user hasn't
  // provided their own — before any step reads it. Best-effort: never blocks the pipeline.
  await injectClientStory(job.topicId).catch((err) =>
    logger.warn({ jobId, err }, '[article-pipeline] client-story injection failed (non-fatal)'),
  )

  const userId = job.userId
  const topicId = job.topicId

  // Build initial context
  const ctx: PipelineContext = {
    jobId,
    userId,
    topicId,
    topicText: job.topic.topic,
    topicSlug: job.topic.slug,
    completedSteps: new Map(),
    parsedSteps: new Map(),
  }

  // Pre-load any already-completed steps (for resume support)
  const existingSteps = await prisma.pipelineStep.findMany({
    where: { jobId, status: 'completed' },
    orderBy: { stepNumber: 'asc' },
  })
  for (const step of existingSteps) {
    ctx.completedSteps.set(step.stepNumber, step.output ?? '')
    if ([2, 12, 13].includes(step.stepNumber) && step.output) {
      try {
        ctx.parsedSteps.set(step.stepNumber, JSON.parse(step.output))
      } catch { /* ignore */ }
    }
  }

  // Atomically claim the job — only proceed if it is not already in_progress.
  // This prevents a parallel pg-boss re-pick from running Phase A twice.
  const claimed = await prisma.articleJob.updateMany({
    where: { id: jobId, status: { notIn: ['in_progress'] } },
    data: { status: 'in_progress', startedAt: new Date() },
  })
  if (claimed.count === 0) {
    logger.warn({ jobId }, '[executor] job already in_progress — aborting duplicate execution')
    return
  }

  // pg-boss retry support (throughput plan 1f): clear failed step rows so the
  // resume logic re-runs only what actually failed — completed steps stay.
  // Mirrors the manual salvage procedure used during the 2026-07-11 prod E2E.
  const clearedFailed = await prisma.pipelineStep.deleteMany({
    where: { jobId, status: 'failed' },
  })
  if (clearedFailed.count > 0) {
    logger.info({ jobId, clearedFailed: clearedFailed.count }, '[executor] cleared failed steps for retry resume')
  }

  // Pre-flight: ensure the topic has an outline framework assigned.
  // Runs here (in the worker) instead of in POST /api/topics so the HTTP
  // response is fast and not subject to Vercel's serverless function timeout.
  // Idempotent — does nothing if a framework is already set.
  try {
    await assignOutlineFramework(topicId)
  } catch (err) {
    // assignOutlineFramework already falls back to framework #1 internally;
    // any unexpected failure here is logged and we continue with whatever the topic has.
    logger.warn({ jobId, topicId, err }, '[executor] outline auto-assignment failed — continuing')
  }

  // Author voice: an account with an enabled voice profile (or a job forced on with a step-80 row)
  // runs the voice path. AUTHOR_VOICE=0 switches it off everywhere.
  const voice = process.env.AUTHOR_VOICE === '0' ? null : await resolveVoice(ctx).catch((err) => {
    logger.warn({ jobId, err }, '[executor] voice profile could not be loaded; running the standard path')
    return null
  })
  ctx.voice = voice
  if (voice) logger.info({ jobId, author: voice.profile.author.name }, '[executor] running on the author-voice path')

  let questionsSettled = false
  for (const stepNumber of voice ? PHASE_A_STEPS_VOICE : PHASE_A_STEPS) {
    // Once the facts are in, a question heading of the outline that no fact was found for is taken out before
    // anything is written under it (question-headings.ts). Worked out from the stored steps, so a resumed job
    // arrives at the same outline.
    if (!questionsSettled && ctx.completedSteps.has(7) && ctx.completedSteps.has(8) && process.env.QUESTION_HEADINGS !== '0') {
      questionsSettled = true
      for (const outlineStep of [4, 1]) {
        const outline = ctx.completedSteps.get(outlineStep)
        if (!outline) continue
        const settled = withoutUnansweredQuestions(outline, ctx.completedSteps.get(7) ?? '')
        if (settled.dropped.length) {
          ctx.completedSteps.set(outlineStep, settled.outline)
          logger.info({ jobId, outlineStep, dropped: settled.dropped }, '[executor] question headings without a fact were taken out of the outline')
        }
      }
    }
    // Skip already-completed steps (resume support)
    if (ctx.completedSteps.has(stepNumber)) {
      logger.info({ jobId, stepNumber }, '[executor] skipping already-completed step')
      continue
    }

    logger.info({ jobId, stepNumber }, '[executor] running step')

    try {
      await prisma.articleJob.update({
        where: { id: jobId },
        data: { currentStep: stepNumber },
      })

      if (stepNumber === 2) {
        await executeStep2WithValidation(jobId, stepNumber, ctx)
      } else if (voice && stepNumber === VOICE_STEPS.take) {
        await runTake(ctx, voice)
      } else if (voice && stepNumber === VOICE_STEPS.core) {
        await runCoreFacts(ctx, voice)
      } else {
        let result: StepRunResult | null = null
        if (RESEARCH_MODE === 'retrieval' && SOURCE_VERIFY_STEPS.has(stepNumber)) {
          result = await runRetrievalStep(jobId, stepNumber, ctx)
        }
        // Voice path: the writer and the fact check run on their own prompts; the correction
        // step changes only the sentences the fact check failed.
        const voiceRewrite = voice ? voiceRewriters(ctx, voice) : null
        if (!result && voice && stepNumber === 11) result = await runVoiceCorrection(ctx, voice)
        if (!result && voice && (stepNumber === 9 || stepNumber === 10)) {
          result = await new StepRunner(jobId, stepNumber, ctx, { templateKey: stepNumber === 9 ? 'av_writer' : 'av_fact_check' }).execute()
        }
        if (!result) result = await new StepRunner(jobId, stepNumber, ctx).execute()

        // Strip local-intent keyword modifiers ("near me" etc.) from plain-text keyword steps
        let stepOutput = result.output
        if (stepNumber === 3 || stepNumber === 6) {
          stepOutput = sanitizeKeywordText(stepOutput, stepNumber, jobId)
        }


        // Voice path, straight after the writer and before the fact check: source wording and
        // heading echoes are restated as the author, so the fact check reads the final wording.
        if (voice && stepNumber === 9) {
          const before = stepOutput
          stepOutput = await runOwnWords(ctx, voice, stepOutput)
          if (stepOutput !== before) {
            await prisma.pipelineStep.updateMany({ where: { jobId, stepNumber, status: 'completed' }, data: { output: stepOutput } })
          }
        }

        if (HEDGE_GATE_STEPS.has(stepNumber) && process.env.HEDGE_GATE !== '0') {
          try {
            const g = voiceRewrite ? await gateHedges(stepOutput, { jobId, stepNumber }, voiceRewrite.hedge, { keepNoise: voiceRewrite.keepNoise }) : await gateHedges(stepOutput, { jobId, stepNumber })
            if (g.changed) {
              stepOutput = g.text
              await prisma.pipelineStep.updateMany({
                where: { jobId, stepNumber, status: 'completed' },
                data: { output: stepOutput },
              })
            }
            logger.info(
              { jobId, stepNumber, flagged: g.flagged, rewritten: g.rewritten, deleted: g.deleted, kept: g.kept, boundaryKept: g.boundaryKept, noiseRemoved: g.noiseRemoved, llmCalls: g.llmCalls, cost: g.cost },
              '[executor] hedge gate ran',
            )
          } catch (err) {
            logger.warn({ jobId, stepNumber, err }, '[executor] hedge gate failed — output kept as-is')
          }
        }

        if (EDITOR_PASS_STEPS.has(stepNumber) && process.env.EDITOR_PASS !== '0') {
          try {
            const e = await runEditorPass(stepOutput, { jobId, stepNumber }, voiceRewrite ? { sentence: voiceRewrite.sentence, paragraph: voiceRewrite.paragraph, exempt: voiceRewrite.exempt } : {})
            if (e.changed) {
              stepOutput = e.text
              await prisma.pipelineStep.updateMany({
                where: { jobId, stepNumber, status: 'completed' },
                data: { output: stepOutput },
              })
            }
            logger.info(
              {
                jobId,
                stepNumber,
                glyphsRemoved: e.glyphsRemoved,
                phraseFlagged: e.phraseFlagged,
                sourceFlagged: e.sourceFlagged,
                rewritten: e.rewritten,
                deleted: e.deleted,
                kept: e.kept,
                repeatedOpeners: e.repeatedOpeners,
                openersRewritten: e.openersRewritten,
                sectionsWithoutPresence: e.sectionsWithoutPresence,
                presenceAdded: e.presenceAdded,
                llmCalls: e.llmCalls,
                cost: e.cost,
              },
              '[executor] editor pass ran',
            )
          } catch (err) {
            logger.warn({ jobId, stepNumber, err }, '[executor] editor pass failed — output kept as-is')
          }
        }

        // Voice path, after the standard gates: the regulator's question on the author's convictions,
        // then the author's habits back to their own rate. Both change single sentences only.
        if (voice && stepNumber === 11) {
          const before = stepOutput
          const bs = await brandSettingsForUser(userId).catch(() => null)
          stepOutput = await runBeliefCheck(ctx, voice, stepOutput, jurisdictionFor(bs?.geolocation))
          stepOutput = await runContainment(ctx, voice, stepOutput)
          stepOutput = await runHabitTrim(ctx, voice, stepOutput)
          if (stepOutput !== before) {
            await prisma.pipelineStep.updateMany({ where: { jobId, stepNumber, status: 'completed' }, data: { output: stepOutput } })
          }
        }

        // The voice path never hands the whole draft to a rewriting model, so there is no lost boundary line to restore.
        if (!voice && stepNumber === 11 && process.env.BOUNDARY_RESTORE !== '0') {
          try {
            const b = restoreBoundary(ctx.completedSteps.get(9) ?? '', stepOutput)
            if (b.changed) {
              stepOutput = b.text
              await prisma.pipelineStep.updateMany({ where: { jobId, stepNumber, status: 'completed' }, data: { output: stepOutput } })
            }
            logger.info({ jobId, stepNumber, draftHad: b.draftHad, editedHad: b.editedHad, restored: b.changed, lost: b.lost }, '[executor] boundary check')
          } catch (err) {
            logger.warn({ jobId, stepNumber, err }, '[executor] boundary restore failed — output kept as-is')
          }
        }

        if (DASH_SANITIZE_STEPS.has(stepNumber)) {
          try {
            const s = await sanitizeDashes(stepOutput, { jobId, stepNumber })
            if (s.changed) {
              stepOutput = s.text
              await prisma.pipelineStep.updateMany({
                where: { jobId, stepNumber, status: 'completed' },
                data: { output: stepOutput },
              })
              logger.info(
                { jobId, stepNumber, llmCalls: s.llmCalls, kept: s.kept },
                '[executor] dash-sanitized step output',
              )
            }
          } catch (err) {
            logger.warn({ jobId, stepNumber, err }, '[executor] dash sanitize failed — output kept as-is')
          }
        }

        ctx.completedSteps.set(stepNumber, stepOutput)
        if (result.parsedOutput !== undefined) {
          ctx.parsedSteps.set(stepNumber, result.parsedOutput)
        }

        // Capture grounding sources from Gemini search steps for Tier 1 citations
        if (GROUNDING_CAPTURE_STEPS.has(stepNumber) && result.groundingSources?.length) {
          try {
            const resolved = await resolveGroundingUrls(result.groundingSources, stepNumber, jobId)
            if (!ctx.researchSources) ctx.researchSources = []
            const existing = new Set(ctx.researchSources.map((s) => s.url))
            for (const src of resolved) {
              if (!existing.has(src.url)) {
                ctx.researchSources.push(src)
                existing.add(src.url)
              }
            }
          } catch (err) {
            logger.warn({ jobId, stepNumber, err }, '[executor] grounding URL resolution failed — continuing')
          }
        }

        // B16: fact sources — grounding supports pair each span of the research
        // text with the pages Google retrieved for it; the verifier checks identity,
        // tier and support, applies the rulings, and the surviving fact→source pairs
        // are persisted (step 121) for the inserter and the fact checker.
        if (SOURCE_VERIFY_STEPS.has(stepNumber) && process.env.SOURCE_VERIFY !== '0') {
          try {
            let supports: GroundingSupportPages[] = []
            if (result.groundingSupports?.length && result.groundingChunkUris?.length) {
              const urls = await resolveChunkUrisIndexed(result.groundingChunkUris)
              supports = result.groundingSupports.map((su) => ({ text: su.text, urls: su.chunkIndices.map((i) => urls[i]).filter((u): u is string => !!u) }))
              // The model sometimes copies the redirect URI itself into a tag; swap in the real page.
              result.groundingChunkUris.forEach((uri, i) => {
                if (uri && urls[i] && stepOutput.includes(uri)) stepOutput = stepOutput.split(uri).join(urls[i]!)
              })
            }
            const support = process.env.SOURCE_SUPPORT === '0' ? undefined : (fact: string, url: string) => checkSupport(fact, url, { jobId, stepNumber })
            const retrieved = result.retrieved
            const quoteCheck = retrieved?.length ? (quote: string, url: string) => quoteInPage(quote, url) : undefined
            const vertical = await verticalForUser(ctx.userId).catch(() => null)
            const v = await verifyFactSources(stepOutput, { jobId, stepNumber }, undefined, { supports, support, retrieved, quoteCheck, vertical })
            if (v.text !== stepOutput) {
              stepOutput = v.text
              ctx.completedSteps.set(stepNumber, stepOutput)
              await prisma.pipelineStep.updateMany({ where: { jobId, stepNumber, status: 'completed' }, data: { output: stepOutput } })
            }
            logger.info({ jobId, stepNumber, supports: supports.length, ...v.stats }, '[executor] fact sources verified')
            const prior: FactSource[] = JSON.parse(ctx.completedSteps.get(121) ?? '[]')
            const merged = [...prior]
            for (const src of v.sources) if (!merged.some((m) => m.url === src.url && m.fact === src.fact)) merged.push(src)
            await persistSyntheticStep(jobId, ctx, 121, JSON.stringify(merged))

            // Floor: after the second research step, fill from PubMed when thin.
            if (stepNumber === 8 && merged.length < SOURCE_FLOOR) {
              const outline = ctx.completedSteps.get(4) ?? ctx.completedSteps.get(1) ?? ''
              const headings = outline.split(/\n/).map((l) => l.replace(/^#+\s*|^\s*[-*\d.)]+\s*/g, '').trim()).filter((l) => l.length > 12 && l.length < 120).slice(0, 8)
              const fill = await pubmedFill(headings, ctx.topicText, SOURCE_FLOOR - merged.length, undefined, { jobId })
              if (fill.length) await persistSyntheticStep(jobId, ctx, 122, JSON.stringify(fill))
              logger.info({ jobId, verified: merged.length, floor: SOURCE_FLOOR, filled: fill.length }, '[executor] source floor check')
            }
          } catch (err) {
            logger.warn({ jobId, stepNumber, err }, '[executor] source verification failed — output kept as-is')
          }
        }
      }
    } catch (err) {
      logger.error({ jobId, stepNumber, err }, '[executor] step failed — aborting pipeline')
      await prisma.articleJob.update({
        where: { id: jobId },
        data: { status: 'failed' },
      })
      await updateJobMetrics(jobId)
      throw err
    }

    // Update metrics after each step
    await updateJobMetrics(jobId)
  }

  await ensurePhaseAInlineCitations(jobId, ctx)

  // Persist accumulated research sources so the approval service can reconstruct them.
  // Stored as step 120 (synthetic, not a real LLM step) to avoid schema changes.
  if (ctx.researchSources?.length) {
    const sourcesJson = JSON.stringify(ctx.researchSources)
    await prisma.pipelineStep.upsert({
      where: { jobId_stepNumber: { jobId, stepNumber: 120 } },
      create: {
        jobId,
        stepNumber: 120,
        stepName: 'research_sources',
        status: 'completed',
        output: sourcesJson,
        completedAt: new Date(),
      },
      update: { output: sourcesJson, completedAt: new Date() },
    })
    logger.info({ jobId, count: ctx.researchSources.length }, '[executor] persisted research sources as step 120')
  }

  // Phase A complete → hand off to the automated quality gate. The job sits in a
  // dedicated 'reviewing' status (not 'completed') so the UI never shows it as
  // "awaiting manual approval" while the gate evaluates / rewrites / re-gates.
  await prisma.articleJob.update({
    where: { id: jobId },
    data: { status: 'reviewing', currentStep: 12 },
  })
  logger.info({ jobId }, '[executor] Phase A complete — handing off to quality gate (status=reviewing)')

  try {
    const boss = await getBoss()
    await boss.send(QUEUES.ARTICLE_QUALITY_GATE, { jobId })
    logger.info({ jobId }, '[executor] enqueued quality gate')
  } catch (err) {
    // Fallback only: if we can't enqueue the gate, drop to 'completed' so the
    // article can still be approved manually.
    logger.error({ jobId, err }, '[executor] failed to enqueue quality gate — falling back to manual approval (status=completed)')
    await prisma.articleJob
      .update({ where: { id: jobId }, data: { status: 'completed' } })
      .catch(() => {})
  }
}

/**
 * Robustly extract the primary keyword string from whatever JSON shape an LLM returns.
 * Handles all observed Gemini / OpenAI response variants:
 *   { primary_keyword: "string" }
 *   { primary_keyword: { keyword: "string", ... } }
 *   { keyword_research: { primary_keyword: { keyword: "string" } } }
 *   { keywords: [{ type: "Primary Keyword", keyword: "string" }, ...] }
 */
function extractPrimaryKeyword(parsed: Record<string, unknown> | undefined): string | undefined {
  if (!parsed) return undefined

  // Helper to unwrap a leaf that may be a plain string or an object with a keyword/value/term field
  function unwrap(v: unknown): string | undefined {
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>
      const leaf = o.keyword ?? o.value ?? o.term ?? o.phrase
      if (typeof leaf === 'string' && leaf.trim()) return leaf.trim()
    }
    return undefined
  }

  // 1. Top-level primary_keyword / primaryKeyword / "Primary Keyword"
  const direct =
    unwrap(parsed.primary_keyword) ??
    unwrap(parsed.primaryKeyword) ??
    unwrap(parsed['Primary Keyword'])
  if (direct) return direct

  // 2. Wrapped inside a keyword_research object: { keyword_research: { primary_keyword: ... } }
  if (parsed.keyword_research && typeof parsed.keyword_research === 'object') {
    const kr = extractPrimaryKeyword(parsed.keyword_research as Record<string, unknown>)
    if (kr) return kr
  }

  // 3. keywords array: [{ type: "Primary Keyword", keyword: "..." }]
  if (Array.isArray(parsed.keywords)) {
    const kwArray = parsed.keywords as Array<Record<string, unknown>>
    const pkEntry = kwArray.find((k) => {
      const t = String(k.type ?? k.keyword_type ?? k.category ?? '').toLowerCase()
      return t.includes('primary')
    })
    const candidate = pkEntry ?? kwArray[0]
    if (candidate) {
      const kw = unwrap(candidate.keyword ?? candidate.value ?? candidate.term ?? candidate)
      if (kw) return kw
    }
  }

  return undefined
}

/** Special handling for Step 2: retry up to 3 times if the primary keyword is not unique. */
async function executeStep2WithValidation(
  jobId: string,
  stepNumber: number,
  ctx: PipelineContext,
): Promise<void> {
  for (let attempt = 1; attempt <= MAX_KEYWORD_RETRIES; attempt++) {
    // Delete any failed or previous attempt for this step
    await prisma.pipelineStep.deleteMany({
      where: { jobId, stepNumber, status: { not: 'completed' } },
    })

    const result = await new StepRunner(jobId, stepNumber, ctx).execute()

    // Sanitize local-intent modifiers ("near me" etc.) from all keyword values
    const rawParsed = result.parsedOutput as Record<string, unknown> | undefined
    const sanitizedParsed = rawParsed ? sanitizeKeywordJson(rawParsed, jobId) : undefined
    ctx.completedSteps.set(stepNumber, sanitizedParsed ? JSON.stringify(sanitizedParsed) : result.output)
    if (sanitizedParsed !== undefined) {
      ctx.parsedSteps.set(stepNumber, sanitizedParsed)
    }

    const parsed = sanitizedParsed
    const primaryKeyword = extractPrimaryKeyword(parsed)

    if (!primaryKeyword) {
      logger.warn({ jobId, attempt }, '[executor] step 2 produced no primary keyword — retrying')
      await prisma.pipelineStep.deleteMany({ where: { jobId, stepNumber } })
      ctx.completedSteps.delete(stepNumber)
      ctx.parsedSteps.delete(stepNumber)
      continue
    }

    const validation = await validatePrimaryKeywordUniqueness(primaryKeyword, ctx.userId, jobId)
    if (validation.isUnique) {
      // Upsert a partial SitePage so future jobs' Step 2 can see this keyword
      await prisma.sitePage.upsert({
        where: { jobId },
        create: {
          jobId,
          userId: ctx.userId,
          slug: `pending-${jobId.slice(0, 8)}`,
          title: ctx.topicText,
          primaryKeyword: primaryKeyword.toLowerCase().trim(),
        },
        update: { primaryKeyword: primaryKeyword.toLowerCase().trim() },
      })

      // Invalidate the excluded keywords cache so subsequent steps see the new keyword
      ctx.excludedKeywordsCache = undefined
      return
    }

    // Duplicate keyword — add to topic's exclusion list and retry
    logger.info(
      { jobId, attempt, primaryKeyword, conflict: validation.conflict },
      '[executor] primary keyword duplicate — adding to excluded list and retrying',
    )
    await prisma.topic.update({
      where: { id: ctx.topicId },
      data: { excludedKeywords: { push: primaryKeyword } },
    })
    ctx.excludedKeywordsCache = undefined

    // Delete the step so the runner creates a fresh one next iteration
    await prisma.pipelineStep.deleteMany({ where: { jobId, stepNumber } })
    ctx.completedSteps.delete(stepNumber)
    ctx.parsedSteps.delete(stepNumber)
  }

  throw new DuplicateKeywordError('(exhausted)')
}

/** Sum step costs/tokens and write to ArticleJob. */
async function updateJobMetrics(jobId: string): Promise<void> {
  const steps = await prisma.pipelineStep.findMany({
    where: { jobId, status: 'completed' },
    select: { cost: true, totalTokens: true },
  })
  const totalCost = steps.reduce((s, r) => s + (r.cost ?? 0), 0)
  const totalTokens = steps.reduce((s, r) => s + (r.totalTokens ?? 0), 0)
  await prisma.articleJob.update({
    where: { id: jobId },
    data: { totalCost, totalTokens },
  })
}

/** True when every URL appears as the href of an anchor (string match including query strings). */
function htmlHasCitationAnchorsForUrls(html: string, urls: string[]): boolean {
  return urls.every((url) => {
    if (!url) return false
    const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`<a\\b[^>]*href\\s*=\\s*(["'])${escaped}\\1`, 'i')
    return re.test(html)
  })
}

/**
 * After Phase A steps 0–12: validate citations and insert inline links into Step 11 HTML.
 *
 * Two-tier approach:
 *   Tier 1 (inline) — research sources gathered from Gemini search grounding (Steps 6, 7, 8, 10)
 *   Tier 2 (bottom-of-page) — Step 12 citations, kept separate
 *
 * If research sources are available, they are used as the primary inline citation pool.
 * Step 12 citations are used as fallback when no research sources exist.
 */
/**
 * B21: retrieval-first research for steps 7/8. It never hands over to the grounded step
 * (Veit, 2026-11-24): a thin feed is used as it is, and when nothing was found the step
 * says so and the article is written without sourced facts.
 */
const NO_FACTS_NOTE = '(No sourced facts were found for this part of the article. Write it from the practitioner\'s own knowledge and state no statistics, study results or figures.)'

async function emptyRetrievalStep(jobId: string, stepNumber: number, t0: number): Promise<StepRunResult> {
  const durationMs = Date.now() - t0
  await prisma.pipelineStep.upsert({
    where: { jobId_stepNumber: { jobId, stepNumber } },
    create: { jobId, stepNumber, stepName: stepNumber === 7 ? 'find_faq_facts' : 'find_article_facts', status: 'completed', provider: 'retrieval', model: 'serp+pubmed+flash-lite', output: NO_FACTS_NOTE, startedAt: new Date(t0), completedAt: new Date(), cost: 0, duration: durationMs },
    update: { status: 'completed', output: NO_FACTS_NOTE, completedAt: new Date(), cost: 0, duration: durationMs, errorMessage: null, provider: 'retrieval', model: 'serp+pubmed+flash-lite' },
  })
  return { output: NO_FACTS_NOTE, inputTokens: 0, outputTokens: 0, cost: 0, durationMs, provider: 'retrieval', model: 'serp+pubmed+flash-lite', groundingSources: [], groundingSupports: [], groundingChunkUris: [], retrieved: [] }
}

async function runRetrievalStep(jobId: string, stepNumber: number, ctx: PipelineContext): Promise<StepRunResult> {
  const units = researchUnitsFor(stepNumber, ctx.completedSteps)
  if (units.length === 0) {
    logger.warn({ jobId, stepNumber }, '[executor] retrieval research: no units to research; the article is written without sourced facts for this step')
    return emptyRetrievalStep(jobId, stepNumber, Date.now())
  }
  const bs = await prisma.brandSettings.findUnique({ where: { userId: ctx.userId }, select: { industry: true, geolocation: true } })
  const t0 = Date.now()
  await prisma.pipelineStep.upsert({
    where: { jobId_stepNumber: { jobId, stepNumber } },
    create: { jobId, stepNumber, stepName: stepNumber === 7 ? 'find_faq_facts' : 'find_article_facts', status: 'running', provider: 'retrieval', model: 'serp+pubmed+flash-lite', startedAt: new Date() },
    update: { status: 'running', startedAt: new Date(), errorMessage: null, provider: 'retrieval', model: 'serp+pubmed+flash-lite' },
  })
  let r: Awaited<ReturnType<typeof runRetrievalResearch>>
  try {
    r = await runRetrievalResearch({ jobId, stepNumber, units, topic: ctx.topicText, industry: bs?.industry ?? '', vertical: await verticalForUser(ctx.userId).catch(() => null), measures: measurementSystemFor(bs?.geolocation), english: process.env.STEP_NOTES === '0' ? undefined : readerEnglishFor(bs?.geolocation), location: jurisdictionFor(bs?.geolocation), searchLocale: bs?.geolocation ? serpGeoFor(bs.geolocation) : undefined })
  } catch (err) {
    logger.warn({ jobId, stepNumber, err }, '[executor] retrieval research failed; the article is written without sourced facts for this step')
    return emptyRetrievalStep(jobId, stepNumber, t0)
  }
  await recordLLMUsage(ctx.userId, `article_step_${stepNumber}_retrieval`, {
    content: '',
    tokens: { input: r.tokens.input, output: r.tokens.output, total: r.tokens.input + r.tokens.output },
    cost: r.cost,
    model: 'gemini-3.1-flash-lite',
    provider: 'gemini',
    finishReason: 'stop',
  })
  // A thin feed stays thin (Veit, 2026-11-24). The grounded step used to take over here; on the hyperbaric
  // bench article it returned no grounding, was split per unit, and a third of the identifiers it produced
  // pointed at unrelated papers, at twice the cost. The article is written from the vetted facts there are.
  if (r.facts.length < RETRIEVAL_MIN_FACTS) {
    logger.warn({ jobId, stepNumber, min: RETRIEVAL_MIN_FACTS, ...r.stats }, '[executor] retrieval feed is thin; writing with the vetted facts found')
  }
  if (r.facts.length === 0) return emptyRetrievalStep(jobId, stepNumber, t0)
  const durationMs = Date.now() - t0
  await prisma.pipelineStep.update({
    where: { jobId_stepNumber: { jobId, stepNumber } },
    data: { status: 'completed', output: r.text, completedAt: new Date(), inputTokens: r.tokens.input, outputTokens: r.tokens.output, cost: r.cost, duration: durationMs },
  })
  logger.info({ jobId, stepNumber, ...r.stats, cost: Number(r.cost.toFixed(4)), durationMs }, '[executor] retrieval research used')
  return {
    output: r.text,
    inputTokens: r.tokens.input,
    outputTokens: r.tokens.output,
    cost: r.cost,
    durationMs,
    provider: 'retrieval',
    model: 'serp+pubmed+flash-lite',
    groundingSources: r.chunkUris.map((u) => ({ title: '', uri: u })),
    groundingSupports: r.supports.map((su) => ({ text: su.text, chunkIndices: su.urls.map((u) => r.chunkUris.indexOf(u)).filter((i) => i >= 0) })),
    groundingChunkUris: r.chunkUris,
    retrieved: r.facts.map((f) => ({ fact: f.fact, url: f.url, title: f.title, quote: f.quote })),
  }
}

/** Store a code-produced artefact as a synthetic step (same pattern as step 120). */
async function persistSyntheticStep(jobId: string, ctx: PipelineContext, stepNumber: number, output: string): Promise<void> {
  ctx.completedSteps.set(stepNumber, output)
  await prisma.pipelineStep.upsert({
    where: { jobId_stepNumber: { jobId, stepNumber } },
    create: { jobId, stepNumber, stepName: stepNumber === 121 ? 'verified_fact_sources' : 'pubmed_fill_sources', status: 'completed', output },
    update: { output, status: 'completed' },
  })
}

async function ensurePhaseAInlineCitations(jobId: string, ctx: PipelineContext): Promise<void> {
  const step11Raw = ctx.completedSteps.get(11) ?? ctx.completedSteps.get(9) ?? ''
  if (!step11Raw.trim()) return

  const normalized = cleanStepOutput(step11Raw)

  // B12 citation pool: the curated step-12 list (authority ≥ 7) first, then
  // grounding sources that pass the domain policy; everything else is logged
  // and dropped. Grounding titles are host names, so matching titles are
  // fetched for the survivors (the inserter needs something to match claims
  // against — "nih.gov" × 21 is why it invented links in B11).
  const researchPairs = (ctx.researchSources ?? []).map((s) => ({ title: s.title, url: s.url }))

  // B16: the fact is the unit of citation. Verified fact sources (steps 7/8,
  // identity + support checked) and the PubMed fill lead the pool; grounding
  // pages follow. Step 12 is retired: nothing in the pool is typed by a model.
  const factSources = loadFactSources(ctx.completedSteps)
  const curatedPairs: Array<{ title: string; url: string }> = []
  const poolVertical = await verticalForUser(ctx.userId).catch(() => null)
  const ranked = rankCitationPool([...factSources.map((f) => ({ title: f.title, url: f.url })), ...curatedPairs], researchPairs, undefined, poolVertical)
  logger.info(
    {
      jobId,
      factSources: factSources.length,
      curated: curatedPairs.length,
      grounding: researchPairs.length,
      pool: ranked.pool.length,
      rejected: ranked.rejected.length,
      rejectedHosts: ranked.rejected.map((r) => { try { return new URL(r.url).hostname } catch { return r.url.slice(0, 30) } }),
    },
    '[executor] step 12.5 — citation pool after domain policy',
  )
  if (ranked.pool.length === 0) return
  const candidatePairs = await enrichTitles(ranked.pool.map((c) => ({ title: c.title, url: c.url })))

  let validated: Awaited<ReturnType<typeof validateCitationUrls>>
  try {
    validated = await validateCitationUrls(candidatePairs, jobId)
  } catch (err) {
    logger.warn({ jobId, err }, '[executor] step 12.5 — citation validation failed, skipping')
    return
  }

  const live = validated.filter((c) => c.status !== 'dead')
  const deadCount = validated.length - live.length
  if (deadCount > 0) {
    logger.warn({ jobId, deadCount }, '[executor] step 12.5 — omitted dead citation URLs')
  }
  if (live.length === 0) return

  const urls = live.map((c) => c.url)
  if (htmlHasCitationAnchorsForUrls(normalized, urls)) {
    logger.info({ jobId }, '[executor] step 12.5 — inline citations already present, skipping')
    return
  }

  logger.info({ jobId, count: live.length, curatedInPool: ranked.pool.filter((c) => c.origin === 'curated').length }, '[executor] step 12.5 — using citation pool')

  try {
    // B16 order: the model pass runs FIRST on the non-fact pool (it regenerates
    // the article and cannot be trusted to keep links), then the fact sources
    // are anchored deterministically on its output.
    const norm = (u: string) => u.trim().replace(/\/$/, '')
    const liveUrls = new Set(live.map((c) => norm(c.url)))
    const factUrls = new Set(factSources.map((f) => norm(f.url)))
    const anchorable = factSources.filter((f) => liveUrls.has(norm(f.url)))
    const leftovers = live.filter((c) => !factUrls.has(norm(c.url)))
    let working = normalized
    // Research that returns verified facts (retrieval) links a fact, on the sentence that states it, and nothing
    // else. The model pass below is for research without verified facts. Run on top of verified facts it took the
    // pages no fact survived from and wrote sentences of its own to carry their links: a dictionary line on
    // drowning from a 2003 WHO document, a second definition of a disc two sentences after the first, a link to
    // page 23 of a topic listing (bench 5, 2026-11-30). It also regenerates the article, which on the author-voice
    // path is no longer the author's text.
    if (leftovers.length > 0 && anchorable.length === 0) {
      const r = await insertInlineCitations(normalized, leftovers, jobId, ctx)
      working = r.linkedHtml
    } else if (leftovers.length > 0) {
      logger.info({ jobId, leftovers: leftovers.length, factSources: anchorable.length }, '[executor] step 12.5 — pages without a verified fact are not linked')
    }
    // Word matching proposes sentence-and-fact pairs, a small model confirms each one (2026-11-24). If the
    // model cannot be reached the strict word rule stands in: fewer links, never a wrong one.
    const judgeSpend = { cost: 0, input: 0, output: 0 }
    const anchored = await anchorFactSourcesJudged(
      working,
      anchorable,
      liveAnchorJudge((cost, tokens) => {
        judgeSpend.cost += cost
        judgeSpend.input += tokens.input
        judgeSpend.output += tokens.output
      }),
    )
    if (judgeSpend.cost > 0) {
      await recordLLMUsage(ctx.userId, 'article_citation_anchor', {
        content: '',
        tokens: { input: judgeSpend.input, output: judgeSpend.output, total: judgeSpend.input + judgeSpend.output },
        cost: judgeSpend.cost,
        model: 'gemini-3.1-flash-lite',
        provider: 'gemini',
        finishReason: 'stop',
      }).catch((err) => logger.warn({ jobId, err }, '[executor] step 12.5 — could not record the anchor judge cost'))
    }
    logger.info(
      { jobId, factSources: anchorable.length, proposed: anchored.proposed, confirmed: anchored.confirmed, judged: anchored.judged, placed: anchored.placed.length, unplaced: anchored.unplaced.length, leftovers: leftovers.length, judgeCost: Number(judgeSpend.cost.toFixed(4)) },
      '[executor] step 12.5 — fact sources anchored',
    )
    const linkedHtml = anchored.html
    const insertedCount = (linkedHtml.match(/<a\b[^>]*href="https?:\/\//gi) ?? []).length
    const anchoredUrls = anchored.placed
    await persistSyntheticStep(jobId, ctx, 123, JSON.stringify(anchoredUrls))
    if (linkedHtml === normalized) {
      logger.warn({ jobId, insertedCount }, '[executor] step 12.5 — no HTML change from citation inserter')
      return
    }
    ctx.completedSteps.set(11, linkedHtml)
    await prisma.pipelineStep.updateMany({
      where: { jobId, stepNumber: 11, status: 'completed' },
      data: { output: linkedHtml },
    })
    logger.info({ jobId, insertedCount, total: live.length }, '[executor] step 12.5 — inline citations inserted')
  } catch (err) {
    logger.warn({ jobId, err }, '[executor] step 12.5 — citation insertion failed, continuing')
    return
  }

  await updateJobMetrics(jobId)
}
