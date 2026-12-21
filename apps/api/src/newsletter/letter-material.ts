/**
 * Which story or view of the owner's a letter is built around: one that belongs to the week's topic, or none
 * (Veit, 2026-12-21: "why does every article carry the 45 min session statement and the statement that people
 * sell 30 day plans? The article should be about the content, not a pitch about the practice.").
 *
 * Until now every letter was built around one piece of the owner's material, taken in turn. An account with
 * little material (the demo practice: one view on quick-fix sellers, a few stories, and two "myths" that are the
 * same view again) got that view in three letters out of four, on topics it had nothing to do with: a letter on
 * a cold neck spent a hundred words on "a 30-visit plan sold on day one".
 *
 * So a small model reads the week's topic and the material and says, for each piece, whether it belongs to the
 * topic and whether it is about the trade (what others sell, how they bill, how the owner's practice differs).
 * The letter then gets the first piece that
 *   - fits the topic ("when in doubt, it does not fit"),
 *   - has not been in one of the account's recent letters (MATERIAL_REST), and
 *   - if it is about the trade: only where no other issue within a month has one (Veit: "once a month is okay").
 * Where none passes, the letter is about the topic alone, in the owner's voice.
 *
 * What was used is noted in the issue's plan (issue-plan.ts: IssuePlan.material). On only where its prompt row
 * exists (nl_letter_material_pick); without it the material is taken in turn as before.
 */
import { prisma } from '@omniply/shared'
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { logger } from '../lib/logger'
import { runNewsletterJsonPrompt } from './llm'
import { storedPlan, type IssuePlan } from './issue-plan'
import type { LetterMaterial, MaterialCandidate } from './letter-inputs'

export const MATERIAL_PICK_KEY = 'nl_letter_material_pick'

export const MATERIAL_PICK_SYSTEM = 'You judge whether a story or a view belongs to the topic of a letter. You answer in JSON only.'

export const MATERIAL_PICK_PROMPT = `A business in the {{industry}} field sends a personal letter from its owner to its email list. This week's letter is about:

TOPIC: {{topic}}
ANGLES: {{angles}}

Below are things the owner has told us: stories from their life and work, and views they hold. One of them may be built into this week's letter, but only if it truly belongs to this topic.

Answer two questions for each item.

FITS: does the item belong to this week's topic, so that a reader would find it natural in a letter about exactly this? It fits when it is about the same part of life, the same part of the body or the same habit, or when it makes the very point of the topic. An item about something else does not fit, even where a clever bridge could be built to it. When in doubt, it does not fit.

TRADE: is the item about the trade itself: how other practitioners or businesses work, sell or bill, what is wrong with the industry, how the owner's own practice works, or how it differs from the others? A story from the owner's life, a view about health, habits or the body, and a myth about the body are not about the trade.

ITEMS
{{items}}

Output STRICT JSON only (no markdown fences, no commentary), in exactly this shape, with one entry for every item:
{"items": [{"n": 1, "fits": false, "trade": true}]}`

/** A piece of material is not used again within this many of the account's issues (fewer where it holds fewer pieces). */
export const MATERIAL_REST = 8
/** A piece about the trade appears at most once within this many days of issues (Veit, 2026-12-21: "once a month is okay"). */
export const TRADE_DAYS = 30

export interface Judgement {
  fits: boolean
  trade: boolean
}

/** What the model answered, by item number (1-based). An item it left out counts as not fitting. Pure. */
export function readJudgements(data: unknown, howMany: number): Judgement[] {
  const out: Judgement[] = Array.from({ length: howMany }, () => ({ fits: false, trade: false }))
  const list = (data as { items?: unknown } | null)?.items
  if (!Array.isArray(list)) return out
  for (const x of list) {
    const e = x as { n?: unknown; fits?: unknown; trade?: unknown } | null
    const n = typeof e?.n === 'number' ? e.n : Number.parseInt(String(e?.n), 10)
    if (!Number.isInteger(n) || n < 1 || n > howMany) continue
    out[n - 1] = { fits: e?.fits === true, trade: e?.trade === true }
  }
  return out
}

/**
 * The piece this letter gets, or null for none. `recentKeys` = the material of the account's recent letters, the
 * latest first. Among the pieces that pass, the one that has waited longest wins (never used before the rest). Pure.
 */
export function chooseAmong(candidates: MaterialCandidate[], judged: Judgement[], recentKeys: string[], tradeAllowed: boolean): (MaterialCandidate & { trade: boolean }) | null {
  const rest = Math.min(Math.max(candidates.length - 1, 0), MATERIAL_REST)
  const resting = new Set(recentKeys.slice(0, rest))
  const waited = (key: string): number => {
    const at = recentKeys.indexOf(key)
    return at < 0 ? Number.MAX_SAFE_INTEGER : at
  }
  let best: (MaterialCandidate & { trade: boolean }) | null = null
  candidates.forEach((c, i) => {
    const j = judged[i]
    if (!j?.fits || resting.has(c.key) || (j.trade && !tradeAllowed)) return
    if (!best || waited(c.key) > waited(best.key)) best = { ...c, trade: j.trade }
  })
  return best
}

/** The pick by fit is on: its prompt row is there and active. Never throws. */
export async function materialPickOn(): Promise<boolean> {
  if (process.env.NEWSLETTER_MATERIAL_PICK === 'off') return false
  const row = await resolvePromptByKey(MATERIAL_PICK_KEY, {}).catch(() => null)
  return !!row?.isActive
}

export interface MaterialPick {
  material: LetterMaterial
  /** For the issue's plan: what was used, or null for none. */
  used: IssuePlan['material']
}

/**
 * Choose the letter's material by fit. Null where the pick is off (the caller keeps the material taken in turn).
 * Where the model cannot be asked, the letter gets none: a letter about its topic alone is always right. Never throws.
 */
export async function pickFittingMaterial(input: {
  userId: string
  newsletterId: string
  topicDate: Date
  topic: string
  angles: string[]
  industry: string
  candidates: MaterialCandidate[]
  record?: (response: unknown) => Promise<void>
}): Promise<MaterialPick | null> {
  const none: MaterialPick = { material: { kind: 'none', text: '' }, used: null }
  try {
    if (!(await materialPickOn())) return null
    if (!input.candidates.length) return none
    const { data, response } = await runNewsletterJsonPrompt(MATERIAL_PICK_KEY, {
      industry: input.industry || 'health and wellness',
      topic: input.topic,
      angles: input.angles.filter(Boolean).join('; ') || '(none given)',
      items: input.candidates.map((c, i) => `${i + 1}. (${c.kind}) ${c.text}`).join('\n\n'),
    })
    if (input.record) await input.record(response).catch(() => {})
    const judged = readJudgements(data, input.candidates.length)

    // What the account's recent letters used, the latest first; and whether an issue near this one in the calendar
    // already carries a piece about the trade.
    const [recent, near] = await Promise.all([
      prisma.newsletter.findMany({ where: { userId: input.userId, id: { not: input.newsletterId } }, orderBy: { createdAt: 'desc' }, select: { plan: true }, take: 40 }),
      prisma.newsletter.findMany({
        where: {
          userId: input.userId,
          id: { not: input.newsletterId },
          topic: { date: { gte: new Date(input.topicDate.getTime() - TRADE_DAYS * 86_400_000), lte: new Date(input.topicDate.getTime() + TRADE_DAYS * 86_400_000) } },
        },
        select: { plan: true },
        take: 60,
      }),
    ])
    const recentKeys = recent.map((r) => storedPlan(r.plan)?.material?.key).filter((k): k is string => !!k)
    const tradeAllowed = !near.some((r) => storedPlan(r.plan)?.material?.trade === true)
    const chosen = chooseAmong(input.candidates, judged, recentKeys, tradeAllowed)
    if (!chosen) return none
    return { material: { kind: chosen.kind, text: chosen.text }, used: { key: chosen.key, kind: chosen.kind, trade: chosen.trade } }
  } catch (err) {
    logger.warn({ topic: input.topic, err }, '[newsletter/letter-material] the material could not be judged: the letter gets none')
    return none
  }
}
