/**
 * Recipes from a prepared set (Veit, 2026-12-18: "should we simply prepare a whole set of recipes that our system
 * draws from instead of running an AI for each newsletter of each client? ... The rest of the newsletter is then
 * original content, so it wouldn't really jump out, especially if the clinics are in very different places.").
 *
 * Until now every calendar topic had a recipe written for it by the recipe writer: 2,790 recipes a year across the
 * twelve calendars, each a search, a writer, a check and a picture, and a recipe that failed its check left the
 * issue without one. A prepared set is written once, read by a person, has its pictures, and cannot fail: the
 * recipe of an issue is simply the next one of the set.
 *
 * How a topic gets its recipe:
 *  - The set is chosen by the calendar's hemisphere and the season of the topic's date (the winter set is written
 *    in American measures for the northern calendars, the summer set in metric for the southern ones).
 *  - A recipe is used ONCE per calendar: no client sees one twice ("We should have unique ones in every newsletter
 *    issue").
 *  - Where the calendar's own idea was a drink, a snack or a dish, a recipe of that kind is taken if one is left.
 *  - Each calendar starts at its own place in the set, so two calendars do not walk through it in step.
 *  - Where the set has nothing left for that calendar and season, the recipe writer writes one as before.
 *  - The sets serve issues dated from 1 January 2027 on (Veit, 2026-12-18: "by the first 2 months of recipes, I
 *    mean starting from January 2027 onwards"); December 2026 keeps the recipe writer, so the sets are not used
 *    up before the two months they were sized for.
 *
 * The recipes are in recipe-pool-data.ts, which is generated from .documentation/recipe-pool/ (the readable lists
 * are there too). Switched off with NEWSLETTER_RECIPE_POOL=off.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@omniply/shared'
import { RECIPE_POOL } from './recipe-pool-data'

export type Season = 'winter' | 'spring' | 'summer' | 'autumn'
export type Hemisphere = 'north' | 'south'
export type RecipeKind = 'dish' | 'drink' | 'snack'

export interface PoolRecipe {
  id: string
  hemisphere: Hemisphere
  season: Season
  kind: RecipeKind
  title: string
  intro: string
  ingredients: string
  instructions: string
  imageUrl: string | null
}

const NORTH: Season[] = ['winter', 'winter', 'spring', 'spring', 'spring', 'summer', 'summer', 'summer', 'autumn', 'autumn', 'autumn', 'winter']
const OPPOSITE: Record<Season, Season> = { winter: 'summer', summer: 'winter', spring: 'autumn', autumn: 'spring' }

/** The season of a date where the calendar's readers live. Pure. */
export function seasonOf(date: Date, hemisphere: Hemisphere): Season {
  const north = NORTH[date.getUTCMonth()]
  return hemisphere === 'south' ? OPPOSITE[north] : north
}

const DRINK_RE = /\b(?:water|tea|smoothie|cider|milk|latte|cooler|juice|hot chocolate|cocoa|lemonade|drink|chai|refresher|sparkler|fizz|punch|tonic)\b/i
const SNACK_RE = /\b(?:bites?|bars?|trail mix|muffins?|popsicles?|ice pops?|bark|granola|hummus|dip|salsa|cookies?|toast|parfaits?|pudding|oats|oatmeal|porridge|pancakes?|crackers?|snack)\b/i

/** What kind of recipe the calendar's idea asks for. Pure. */
export function kindOfIdea(idea: string | null | undefined): RecipeKind {
  const text = String(idea ?? '')
  if (DRINK_RE.test(text)) return 'drink'
  if (SNACK_RE.test(text)) return 'snack'
  return 'dish'
}

/** A small stable number from a text, so each calendar starts at its own place in the set. Pure. */
export function startOf(seed: string, length: number): number {
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0
  return length ? h % length : 0
}

export interface PickInput {
  hemisphere: Hemisphere
  season: Season
  kind: RecipeKind
  /** Ids this calendar has used already (and the other recipe of this very issue). */
  used: Set<string>
  /** The calendar's id: decides where in the set it starts. */
  seed: string
}

/** The next recipe of the set for this calendar; null where none is left for the season. Pure. */
export function pickFromPool(pool: PoolRecipe[], input: PickInput): PoolRecipe | null {
  const fits = pool.filter((r) => r.hemisphere === input.hemisphere && r.season === input.season)
  if (!fits.length) return null
  const from = startOf(input.seed, fits.length)
  const inOrder = [...fits.slice(from), ...fits.slice(0, from)].filter((r) => !input.used.has(r.id))
  return inOrder.find((r) => r.kind === input.kind) ?? inOrder[0] ?? null
}

/** The first day an issue takes its recipe from the set. */
export const POOL_STARTS = new Date('2027-01-01T00:00:00Z')

/** The set is in use unless it is switched off. */
export function recipePoolOn(): boolean {
  return process.env.NEWSLETTER_RECIPE_POOL !== 'off' && RECIPE_POOL.length > 0
}

/** The ids of the set's recipes that the calendar's other topics hold already. */
export async function usedPoolIds(calendarId: string, exceptTopicId: string): Promise<Set<string>> {
  const rows = await prisma.$queryRaw<Array<{ a: string | null; b: string | null }>>(
    Prisma.sql`select research->'recipe'->>'poolId' as a, research->'recipe2'->>'poolId' as b from newsletter_topics where "calendarId" = ${calendarId} and id <> ${exceptTopicId} and research is not null`,
  )
  const used = new Set<string>()
  for (const r of rows) {
    if (r.a) used.add(r.a)
    if (r.b) used.add(r.b)
  }
  return used
}

export interface PoolTopic {
  id: string
  date: Date
  calendarId: string | null
  calendar: { hemisphere: string | null } | null
}

/**
 * The recipe of the set for one slot of a topic; null where the set does not serve this topic (no calendar, no
 * hemisphere, switched off, nothing left), and the recipe writer takes over. `taken` holds what the topic's other
 * slot got, and what this call picks is added to it.
 */
export async function recipeFromPool(topic: PoolTopic, idea: string | null | undefined, taken: Set<string>): Promise<PoolRecipe | null> {
  if (!recipePoolOn() || !topic.calendarId || topic.date < POOL_STARTS) return null
  const hemisphere = topic.calendar?.hemisphere
  if (hemisphere !== 'north' && hemisphere !== 'south') return null
  const used = await usedPoolIds(topic.calendarId, topic.id)
  for (const id of taken) used.add(id)
  const picked = pickFromPool(RECIPE_POOL, { hemisphere, season: seasonOf(topic.date, hemisphere), kind: kindOfIdea(idea), used, seed: topic.calendarId })
  if (picked) taken.add(picked.id)
  return picked
}
