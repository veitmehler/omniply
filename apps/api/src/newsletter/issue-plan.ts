/**
 * The plan of an issue: which everyday moment each section may open on and which comparison it may use (Veit,
 * 2026-12-21: "we are carrying the same type of metaphor from beginning to end ... does it make sense to craft a
 * per section metaphor step before we write anything", fed "the previous 3 or 5 editions, so we also don't repeat
 * metaphors newsletter edition after newsletter edition"; his rulings: yes, a cap of four comparisons per issue).
 *
 * Every section of an issue is written by its own call and none sees the others. On the topic "Why your neck hurts
 * more in cold weather" the letter had a "rusty gate hinge", the first teaser a "tight rope", the second a
 * "drawbridge with its chains pulled tight" and the joke "a door in a haunted house"; "shoulders creep up toward
 * your ears" stood in three sections, and four of them opened on a cold morning by the car. So one small call
 * comes first. It gives each section a moment of its own and at most one comparison from its own area of life,
 * leaves some sections plain (four comparisons an issue at most), and stays away from what the account's last
 * five issues used. Each writer is handed its own line and told what the other sections have.
 *
 * The plan is kept with the issue (Newsletter.plan): a section written again later gets the same line, and the
 * next issues read it as "already used".
 *
 * On only where its prompt row exists (nl_issue_plan); off with NEWSLETTER_ISSUE_PLAN=off. Without a plan every
 * writer works as before.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@omniply/shared'
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { logger } from '../lib/logger'
import { runNewsletterJsonPrompt } from './llm'

export const ISSUE_PLAN_KEY = 'nl_issue_plan'

export const ISSUE_PLAN_SYSTEM = 'You plan the opening moments and the comparisons of one email newsletter so that its sections do not repeat each other. You answer in JSON only.'

export const ISSUE_PLAN_PROMPT = `One issue of an email newsletter from a business in the {{industry}} field. Its readers: {{who}}.

TOPIC OF THE ISSUE: {{topic}}

The sections are written by different writers who do not see each other's work. Left alone, they all open on the same everyday moment and reach for the same comparison. You give each section its own.

SECTIONS
{{sections}}

Decide two things for each section.

SCENE: the everyday moment the section may open on: where the reader is and what they are doing, in a few plain words, for example: "waiting in line outside a haunted house with friends". Name no day of the week, no clock time, and no town, district, street or venue. Keep to what readers of this kind really do in their own lives, away from the business itself, and to a moment in which the section's own subject comes up. The joke always gets a scene. Of the other sections at most {{maxScenes}} get one, each a different one: no two share a place or an activity. For all the rest write "none": they open straight on their point or on a question.

COMPARISON: the one everyday comparison the section may use to make its point. Name what is compared and, in brackets, the area of life the image comes from, in one short line, for example: "tight neck muscles as a clenched fist (the body)". Keep it simple and familiar, an image anyone has seen, without details stacked onto it. Every comparison comes from a different area of life: the kitchen, the garden, the weather, traffic, sport, music, tools, travel, money, animals and so on. At most {{maxComparisons}} sections get a comparison; for all the others write "none". A plain section is a good section.

Stay away from everything under ALREADY USED. These moments and comparisons stood in this newsletter's recent issues: do not use them again, in the same or in a similar form.

ALREADY USED
{{alreadyUsed}}

Output STRICT JSON only (no markdown fences, no commentary), in exactly this shape, with one entry for every section listed above under the same name:
{"sections": {"letter": {"scene": "one short line or none", "comparison": "one short line or none"}, "second": {"scene": "...", "comparison": "none"}}}`

/** How many sections of an issue may carry a comparison (Veit, 2026-12-21: "cap of four"). */
export const MAX_COMPARISONS = 4
/**
 * How many sections besides the joke may open on a planned scene. In the first proof every section got one, and
 * every section then opened the same way ("It's Tuesday, 2:30 in the afternoon. You're at your standing desk...").
 */
export const MAX_SCENES = 3
/** How many earlier issues the plan stays away from (Veit: "the previous 3 or 5 editions"). */
export const PLAN_MEMORY = 5

export type PlanSection = 'letter' | 'second' | 'teaser1' | 'teaser2' | 'teaser3' | 'joke'
export const PLAN_SECTIONS: PlanSection[] = ['letter', 'second', 'teaser1', 'teaser2', 'teaser3', 'joke']

export interface SectionPlan {
  /** The moment the section may open on; '' = it opens on its point. */
  scene: string
  /** The one comparison the section may use; '' = none. */
  comparison: string
}

export interface IssuePlan {
  sections: Partial<Record<PlanSection, SectionPlan>>
  /** The personal material the letter was given (letter-material.ts): its key, and whether it is about the trade. */
  material?: { key: string; kind: string; trade: boolean } | null
}

const isNone = (s: string): boolean => /^(?:none|no|n\/a|-|—)?\.?$/i.test(s.trim())

const DAY = '(?:mon|tues|wednes|thurs|fri|satur|sun)day'
const CLOCK = '\\d{1,2}(?::\\d{2})?\\s*(?:a\\.?m\\.?|p\\.?m\\.?)'
/**
 * A planned scene without the day and the clock time the planner likes to put in front of it ("Friday 8:00 PM
 * outside a haunted house" → "outside a haunted house"): the writers copied them, and three sections of an issue
 * opened with a timestamp. Pure.
 */
export function withoutTimestamp(scene: string): string {
  const cleaned = scene
    .replace(new RegExp(`^(?:every\\s+|on\\s+(?:a\\s+)?)?(?:${DAY}s?(?:\\s+(?:morning|afternoon|evening|night))?)?,?\\s*(?:(?:at\\s+)?${CLOCK})?[,:]?\\s*`, 'i'), '')
    .replace(new RegExp(`\\s*(?:on\\s+(?:a\\s+)?${DAY}|at\\s+${CLOCK}|${CLOCK})\\b`, 'gi'), '')
    .replace(/\s+/g, ' ')
    .replace(/^[,.\s]+|[,\s]+$/g, '')
  return cleaned.length >= 8 ? cleaned : scene
}
const line = (x: unknown): string => {
  const s = typeof x === 'string' ? x.replace(/\s+/g, ' ').trim() : ''
  return isNone(s) ? '' : s.slice(0, 200)
}

/**
 * What the planner answered, for the sections that were asked for. A comparison beyond the cap is dropped (the
 * later sections lose theirs first), a scene beyond its cap likewise, and so is the second use of one scene or
 * comparison. Pure.
 */
export function readPlan(data: unknown, asked: PlanSection[]): IssuePlan['sections'] {
  const got = (data as { sections?: Record<string, { scene?: unknown; comparison?: unknown }> } | null)?.sections
  const out: IssuePlan['sections'] = {}
  if (!got || typeof got !== 'object') return out
  const seen = new Set<string>()
  const once = (s: string): string => {
    const k = s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    if (!k || seen.has(k)) return ''
    seen.add(k)
    return s
  }
  let comparisons = 0
  let scenes = 0
  for (const name of asked) {
    const entry = got[name]
    if (!entry || typeof entry !== 'object') continue
    let scene = once(withoutTimestamp(line(entry.scene)))
    // The joke keeps its scene; of the others only so many open on one, so that the issue's openings differ.
    if (scene && name !== 'joke') {
      if (scenes >= MAX_SCENES) scene = ''
      else scenes++
    }
    let comparison = name === 'joke' ? '' : once(line(entry.comparison))
    if (comparison && comparisons >= MAX_COMPARISONS) comparison = ''
    if (comparison) comparisons++
    out[name] = { scene, comparison }
  }
  return out
}

/** A stored plan read back from the database; null where the column holds nothing usable. Pure. */
export function storedPlan(value: unknown): IssuePlan | null {
  const v = value as IssuePlan | null
  if (!v || typeof v !== 'object' || !v.sections || typeof v.sections !== 'object') return null
  const sections: IssuePlan['sections'] = {}
  for (const name of PLAN_SECTIONS) {
    const s = v.sections[name]
    if (s && typeof s === 'object') sections[name] = { scene: line(s.scene), comparison: line(s.comparison) }
  }
  // No note of the material at all (an issue planned while the pick by fit was off) is not the same as "none".
  if (!('material' in v)) return { sections }
  const m = v.material
  const material = m && typeof m === 'object' && typeof m.key === 'string' ? { key: m.key, kind: String(m.kind ?? ''), trade: m.trade === true } : null
  return { sections, material }
}

/** The lines of earlier plans, for ALREADY USED. Pure. */
export function alreadyUsedText(earlier: IssuePlan[]): string {
  const lines: string[] = []
  for (const plan of earlier) {
    for (const name of PLAN_SECTIONS) {
      const s = plan.sections[name]
      if (s?.scene) lines.push(`- moment: ${s.scene}`)
      if (s?.comparison) lines.push(`- comparison: ${s.comparison}`)
    }
  }
  return [...new Set(lines)].join('\n') || '(nothing yet: this is among the first issues)'
}

/**
 * What one writer is told: its own moment and comparison, and what the other sections have. '' where the issue
 * has no plan or the plan has nothing for this section, and the writer then works as before. Pure.
 */
export function planFor(section: PlanSection, plan: IssuePlan | null): string {
  const mine = plan?.sections[section]
  if (!plan || !mine) return ''
  const others: string[] = []
  for (const name of PLAN_SECTIONS) {
    if (name === section) continue
    const s = plan.sections[name]
    if (s?.scene) others.push(s.scene)
    if (s?.comparison) others.push(s.comparison)
  }
  const lines = ['SCENE AND COMPARISON (planned for the whole issue, so that its sections differ from each other):']
  if (mine.scene) lines.push(`- If you open on an everyday moment, it is this one: ${mine.scene}. Tell it in your own words, and name no day of the week, no clock time and no town, district or street.`)
  else if (section !== 'joke') lines.push('- Open straight on the point or on a question, without an everyday scene.')
  // A joke lives on its own comic images: it gets its moment and the list of what to stay away from, and no more.
  if (section !== 'joke') {
    lines.push(
      mine.comparison
        ? `- The one comparison you may use: ${mine.comparison}. Work it into a sentence of your own, once, in a way that shows plainly it is a comparison ('like', 'the way', 'as ... as'), so that no reader takes it for something that is really there. Do not lead into it with 'Picture', 'Imagine' or 'Think of'. Use no other comparison, simile or metaphor.`
        : '- Use no comparison, simile or metaphor in this section. Say it plainly.',
    )
  }
  if (others.length) lines.push(`- The other sections of this issue use the following. Stay away from all of it, in these or in similar words:\n${others.map((o) => `  · ${o}`).join('\n')}`)
  return `\n${lines.join('\n')}\n`
}

/** The hook of a teaser follows its plan: a comparison where it has one, else its moment, else a question. Pure. */
export function hookFor(section: PlanSection, plan: IssuePlan | null, otherwise: string): string {
  const mine = plan?.sections[section]
  if (!mine) return otherwise
  return mine.comparison ? 'metaphor' : mine.scene ? 'scene' : 'question'
}

/** The plan is on: not turned off by the environment, and its prompt row is there and active. Never throws. */
export async function issuePlanOn(): Promise<boolean> {
  if (process.env.NEWSLETTER_ISSUE_PLAN === 'off') return false
  const row = await resolvePromptByKey(ISSUE_PLAN_KEY, {}).catch(() => null)
  return !!row?.isActive
}

/** The plans of the account's most recent issues, this one left out. Never throws. */
export async function recentPlans(userId: string, exceptNewsletterId: string, howMany = PLAN_MEMORY): Promise<IssuePlan[]> {
  try {
    const rows = await prisma.newsletter.findMany({
      where: { userId, id: { not: exceptNewsletterId }, plan: { not: Prisma.DbNull } },
      orderBy: { createdAt: 'desc' },
      select: { plan: true },
      take: howMany * 3,
    })
    return rows.map((r) => storedPlan(r.plan)).filter((p): p is IssuePlan => !!p).slice(0, howMany)
  } catch (err) {
    logger.warn({ userId, err }, '[newsletter/issue-plan] earlier plans could not be read')
    return []
  }
}

export interface PlanInput {
  topic: string
  industry: string
  who: string
  /** What each section is, in one line, by its name. Only these sections are planned. */
  sections: Partial<Record<PlanSection, string>>
}

/**
 * Plan the issue. Null where the plan is off, the planner fails or answers nothing usable: the issue is then
 * written without a plan, as before. Never throws.
 */
export async function makeIssuePlan(input: PlanInput, earlier: IssuePlan[], record?: (response: unknown) => Promise<void>): Promise<IssuePlan | null> {
  try {
    if (!(await issuePlanOn())) return null
    const asked = PLAN_SECTIONS.filter((s) => input.sections[s])
    if (!asked.length) return null
    const { data, response } = await runNewsletterJsonPrompt(ISSUE_PLAN_KEY, {
      industry: input.industry || 'health and wellness',
      who: input.who || 'the people on its email list',
      topic: input.topic,
      sections: asked.map((s) => `- ${s}: ${input.sections[s]}`).join('\n'),
      maxComparisons: String(MAX_COMPARISONS),
      maxScenes: String(MAX_SCENES),
      alreadyUsed: alreadyUsedText(earlier),
    })
    if (record) await record(response).catch(() => {})
    const sections = readPlan(data, asked)
    return Object.keys(sections).length ? { sections } : null
  } catch (err) {
    logger.warn({ topic: input.topic, err }, '[newsletter/issue-plan] the issue could not be planned: writing without a plan')
    return null
  }
}
