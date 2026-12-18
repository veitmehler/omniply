/**
 * The recipe of an issue: simple, cookable as written, and checked (Veit, 2026-12-18, after a read of all 33
 * recipes production had written: "make sure that they make sense and are actually doable").
 *
 * What that read found. All 33 could be cooked, about ten had a real flaw, and one was unsafe for its readers:
 *   - a children's "Homework Hot Chocolate" with maca root powder, in the prenatal and pediatric calendar;
 *   - a tablespoon of whole cloves in a pot of cider (the two other ciders took three and six cloves);
 *   - a vinaigrette with more vinegar than oil, whose two tablespoons of oil were used in three places;
 *   - garlic and rosemary warmed "without browning" and then crumbled as "crispy";
 *   - a step that read "among the four... squash halves";
 *   - "about 25 minutes" for a slaw that rests for 30, "under 10 minutes" for a snack that needs a hot oven;
 *   - 15 ingredients on average, 24 in a stew, and a whole turkey with a 24-hour brine in a weekday issue.
 * Two causes: the researcher was told to find three recipes "that could be fused into one", and the writer had no
 * rules at all. And nothing read a recipe before it went to every client of the calendar.
 *
 * Now the researcher looks for ONE plain, well-tested version and for where the dish goes wrong; the writer has
 * rules (how many ingredients and steps, honest times, every ingredient used, no health supplements); a few
 * things are counted in code; and one check reads the recipe as a cook would. A recipe that fails is written once
 * more with the errors named. One that fails twice is not printed: the issue goes without it and the topic's
 * research says why. A recipe is written once per calendar topic and shared by every client, so the check costs a
 * cent or two per topic, not per newsletter.
 *
 * Health words: the NAME may carry the label of the calendar's idea (Veit, 2026-12-18: "I think 'Detox' or 'Immune
 * Boosting' in the name are fine for recipes"). The text promises nothing for the reader's health.
 *
 * The texts below are the source of the prompt rows (nl_recipe_researcher, nl_recipe_writer_system/_user,
 * nl_recipe_check). The check is on only where its row exists.
 */
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { logger } from '../lib/logger'
import { runNewsletterJsonPrompt } from './llm'

export const RECIPE_RESEARCHER_KEY = 'nl_recipe_researcher'
export const RECIPE_WRITER_SYSTEM_KEY = 'nl_recipe_writer_system'
export const RECIPE_WRITER_USER_KEY = 'nl_recipe_writer_user'
export const RECIPE_CHECK_KEY = 'nl_recipe_check'

export const RECIPE_RESEARCHER_SYSTEM = 'You are an experienced home-cooking editor who researches recipes using live web data.'
export const RECIPE_RESEARCHER_PROMPT = `Research the recipe idea: {{recipeHint}}

Using live search, find how good home cooks make this dish, and return ONE plain, well-tested version of it:
- the ingredients with amounts for 4 servings (for a drink or a snack: a sensible batch),
- the steps, with temperatures, times and what done looks like,
- the active time and the total time, with any resting, chilling or marinating.

Then, under "## Where it goes wrong", list up to three points where this dish commonly fails (an amount, a time, a technique) and what the right value is.

Prefer the plain classic over a showpiece: few ingredients from an ordinary supermarket, ordinary equipment. Do not combine several recipes into one.`

export const MAX_INGREDIENTS = 12
/** What the code counts as too many: the limit and a little room for salt, pepper, oil and water. */
export const MAX_INGREDIENT_LINES = 15
export const MAX_STEPS = 8

export const RECIPE_WRITER_SYSTEM_PROMPT = `You write the recipe in this week's email newsletter of a business in the {{industry}} field. Its readers: {{who}}. They read it on a phone and cook it on an ordinary evening.

Write ONE recipe for the idea below, from the research. A home cook must be able to make it exactly as it is written.
RECIPE IDEA: {{recipeHint}}
RESEARCH:
{{recipeResearch}}

THE RECIPE
- Simple. At most ${MAX_INGREDIENTS} ingredients (salt, pepper, water and cooking oil are not counted), all from an ordinary supermarket, and at most ${MAX_STEPS} steps with ordinary kitchen equipment. One dish, not several fused into one: leave out the extras the research offers.
- For 4 servings, or a sensible batch for a drink or a snack. Say how many it serves.
- Every ingredient in the list is used in a step, and every step uses only what is in the list. Where one ingredient is used in two places, each step says how much of it.
- Every step that cooks says how hot, how long, and what done looks like. Take amounts, temperatures and times from the research, and mind what it lists under 'Where it goes wrong'.
- Honest times: the active time and the total time count preheating, resting, chilling and marinating.
- Promise only what the method gives: nothing is called crispy that was not crisped, nothing a 'quick' dish that waits an hour.
- No supplements and no powders sold for health: no protein powder, maca, collagen, adaptogens, MCT oil or the like. Where the idea or the readers point to children or to pregnancy, nothing they should not have.

THE WORDS
- The name is short: the dish and at most two of its ingredients. It may carry the label of the idea ('Detox', 'Immune-Boosting').
- The introduction is two or three sentences on how it tastes and why it is easy. It promises nothing for the reader's health: it does not say that the dish or an ingredient heals, cures, treats, prevents, cleanses, detoxifies, fights inflammation, boosts or supports an organ or the immune system, sharpens the mind, or works like medicine. A plain fact about the food is fine ('lentils are rich in fiber').
- After the introduction comes one line of its own in exactly this form: 'Serves 4. Active time 15 minutes, 40 minutes in all.'
- Cups, tablespoons and teaspoons; oven temperatures in °F with °C in brackets. No em dashes or en dashes.

Uniqueness: do NOT duplicate any of these previously-used recipe titles:
{{previousRecipeTitles}}

Output STRICT JSON only (no fences, no commentary) in EXACTLY this shape:
{"recipe_intro": "HTML: <h2> name, then one <p> introduction, then one <p> with the servings and the times", "recipe_ingredients": "HTML <ul><li> only", "recipe_instructions": "HTML <ol><li> only"}
Use ONLY <h2>/<ul>/<ol>/<li>/<p> — no <body>/<article>.`

export const RECIPE_WRITER_USER_PROMPT = `Write the recipe based on the context provided in the system instructions.
{{checkNotes}}
Output STRICT JSON only in the shape defined there.`

export const RECIPE_CHECK_SYSTEM_PROMPT = `You are the test cook who reads a recipe before a newsletter prints it. Cook it in your head, step by step, exactly as written, and report what goes wrong. You do not judge taste or style and you suggest no other dish.

THE KINDS OF ERROR

1. ingredient: a step uses something the list does not hold; the list holds something no step uses; or an ingredient is used in several places and the amounts do not add up to the amount listed.
2. quantity: an amount that is plainly wrong for this dish and would spoil it: far too much of a strong spice, more vinegar than oil in a dressing, too little liquid for the grain to cook, salt by the tablespoon where a teaspoon is meant.
3. method: a step that cannot work as written or contradicts another step; a result the method cannot give (called crispy, never crisped; called smooth, nothing to blend it with); a step that cooks without a temperature or a time; food that would not be safely cooked through.
4. time: the servings line is missing, or the active or total time it gives is not what the steps add up to, counting preheating, resting, chilling and marinating. Allow a difference of ten minutes or a quarter.
5. unsafe: a supplement or a powder sold for health (protein powder, maca, collagen, adaptogens, MCT oil), or something the readers named below should not have (for children or in pregnancy: alcohol that is not cooked off, raw egg, unpasteurized juice or cheese). The field and the readers are named as a business category and say nothing about anyone's health: a 'recovery' or 'wellness' center is a studio for massage, sauna and the like, never a place for addiction or illness. Wine or a liqueur in cooking is not an error for adult readers.
6. claim: the introduction or a step promises something for the reader's health: that the dish or an ingredient heals, cures, treats, prevents, cleanses, detoxifies, fights inflammation, boosts or supports an organ or the immune system, sharpens the mind, or works like medicine. The NAME of the recipe is exempt: a label such as 'Detox' or 'Immune-Boosting' in the name is allowed. A plain fact about the food ('rich in fiber', 'a source of vitamin C') is fine.
7. language: a broken or unfinished sentence, a stray '...', a word that makes no sense where it stands.

HOW TO WORK
- Report an error only if you can quote the exact words and say in one sentence what is wrong and what the right value or wording would be. If you are in real doubt, leave it out: a recipe that a careful home cook would get right is not an error.
- Quote the shortest passage that shows the error, copied character for character.

Output STRICT JSON only (no markdown fences, no commentary), in exactly this shape:
{"errors": [{"check": "ingredient" | "quantity" | "method" | "time" | "unsafe" | "claim" | "language", "quote": "exact words from the recipe", "why": "one sentence"}]}
A recipe without errors gets {"errors": []}.`

export const RECIPE_CHECK_USER_PROMPT = `READERS: {{who}} (the newsletter of a business in the {{industry}} field)
THE IDEA THE RECIPE WAS WRITTEN FOR: {{recipeHint}}

NAME: {{name}}
INTRODUCTION:
{{intro}}

INGREDIENTS:
{{ingredients}}

STEPS:
{{steps}}

Check the recipe. Output STRICT JSON only, in the shape the system instructions define.`

export type RecipeCheckKind = 'ingredient' | 'quantity' | 'method' | 'time' | 'unsafe' | 'claim' | 'language'
const KINDS: RecipeCheckKind[] = ['ingredient', 'quantity', 'method', 'time', 'unsafe', 'claim', 'language']

export interface RecipeError {
  check: RecipeCheckKind
  quote: string
  why: string
}

export interface RecipeText {
  title: string | null
  intro: string
  ingredients: string
  instructions: string
}

/** The lines of a piece of recipe HTML, as a reader sees them. Pure. */
export function recipeLines(html: string): string[] {
  return String(html ?? '')
    .replace(/<\/(?:li|p|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;|&rsquo;|&lsquo;/g, "'")
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

const SUPPLEMENT_RE = /\b(?:maca|ashwagandha|adaptogen\w*|protein powder|collagen (?:powder|peptides)|mct oil|cbd|reishi|lion's mane|creatine|spirulina powder)\b/i
const SERVES_RE = /\b(?:serves|makes)\s+(?:about\s+)?\d/i
const TIMES_RE = /\bactive time\b[^.]*\d[^.]*\b(?:in all|total)\b/i

/** What can be counted without a cook: too long, a health supplement, a line that breaks off, no servings line. Pure. */
export function recipeErrorsInCode(recipe: RecipeText): RecipeError[] {
  const out: RecipeError[] = []
  const ingredients = recipeLines(recipe.ingredients)
  const steps = recipeLines(recipe.instructions)
  const intro = recipeLines(recipe.intro.replace(/<h2[^>]*>[\s\S]*?<\/h2>/i, ''))
  if (!ingredients.length || !steps.length) out.push({ check: 'language', quote: recipe.title ?? '', why: 'The recipe has no ingredients or no steps.' })
  if (ingredients.length > MAX_INGREDIENT_LINES) out.push({ check: 'ingredient', quote: ingredients[ingredients.length - 1], why: `The list has ${ingredients.length} ingredients; a newsletter recipe has at most ${MAX_INGREDIENTS}, not counting salt, pepper, water and oil. Leave out the extras.` })
  if (steps.length > MAX_STEPS + 1) out.push({ check: 'method', quote: steps[steps.length - 1], why: `The recipe has ${steps.length} steps; at most ${MAX_STEPS}. Make it simpler.` })
  for (const line of [...ingredients, ...steps, ...intro]) {
    const supplement = line.match(SUPPLEMENT_RE)
    if (supplement) out.push({ check: 'unsafe', quote: supplement[0], why: 'A supplement or a powder sold for health does not belong in a newsletter recipe. Leave it out.' })
    const broken = line.match(/\S+\s*(?:\.\.\.|…)\s*\S*/)
    if (broken) out.push({ check: 'language', quote: broken[0], why: 'The sentence breaks off here.' })
  }
  const about = intro.join(' ')
  if (!SERVES_RE.test(about) || !TIMES_RE.test(about)) out.push({ check: 'time', quote: intro[intro.length - 1] ?? recipe.title ?? '', why: "The line with the servings and the times is missing. It reads: 'Serves 4. Active time 15 minutes, 40 minutes in all.'" })
  return out
}

/** What the checker answered, as errors of the known kinds that carry a quote. Pure. */
export function readRecipeErrors(data: unknown): RecipeError[] {
  const list = (data as { errors?: unknown } | null)?.errors
  if (!Array.isArray(list)) return []
  return list
    .map((e) => e as { check?: unknown; quote?: unknown; why?: unknown })
    .filter((e) => typeof e?.quote === 'string' && e.quote.trim() && KINDS.includes(e.check as RecipeCheckKind))
    .map((e) => ({ check: e.check as RecipeCheckKind, quote: String(e.quote).trim(), why: typeof e.why === 'string' ? e.why.trim() : '' }))
}

const loose = (s: string): string => s.toLowerCase().replace(/[‘’`´]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim()

/** Only errors whose quoted words stand in the recipe count; a 'claim' that quotes nothing but the name is none. Pure. */
export function keepRecipeErrors(errors: RecipeError[], recipe: RecipeText): RecipeError[] {
  const name = loose(recipe.title ?? '')
  const rest = loose([...recipeLines(recipe.intro.replace(/<h2[^>]*>[\s\S]*?<\/h2>/i, '')), ...recipeLines(recipe.ingredients), ...recipeLines(recipe.instructions)].join(' '))
  return errors.filter((e) => {
    const q = loose(e.quote).replace(/[.…,;:!?]+$/g, '')
    if (q.length < 3) return false
    if (rest.includes(q)) return true
    // The name may carry a health label (Veit, 2026-12-18); any other error in the name counts.
    return name.includes(q) && e.check !== 'claim'
  })
}

/** The errors of a turned-down version, for the writer who writes the recipe again. '' when there are none. Pure. */
export function recipeNotes(errors: RecipeError[]): string {
  if (!errors.length) return ''
  const lines = errors.slice(0, 10).map((e) => `- '${e.quote.replace(/\s+/g, ' ').slice(0, 200)}': ${e.why}`)
  return `\nA FIRST VERSION WAS TURNED DOWN BY THE TEST COOK FOR THESE ERRORS. Write the recipe again; none of them may come back:\n${lines.join('\n')}\n`
}

/** One line per error, for the topic's research record. Pure. */
export function recipeErrorsInWords(errors: RecipeError[]): string {
  return errors.map((e) => `[${e.check}] '${e.quote.replace(/\s+/g, ' ').slice(0, 120)}': ${e.why}`).join(' | ').slice(0, 1200)
}

/** The recipe check is on: its prompt row exists and is active. */
export async function recipeCheckOn(): Promise<boolean> {
  const row = await resolvePromptByKey(RECIPE_CHECK_KEY, {}).catch(() => null)
  return !!row?.isActive
}

export interface RecipeCheckContext {
  recipeHint: string
  industry: string
  who: string
}

/** Check one version of a recipe: what the code can count, and what a cook would notice. Never throws. */
export async function checkRecipe(recipe: RecipeText, ctx: RecipeCheckContext, onCost?: (cost: number) => void): Promise<{ errors: RecipeError[]; problem?: string }> {
  const inCode = recipeErrorsInCode(recipe)
  try {
    const { data, response } = await runNewsletterJsonPrompt(RECIPE_CHECK_KEY, {
      who: ctx.who || 'adults',
      industry: ctx.industry,
      recipeHint: ctx.recipeHint,
      name: recipe.title ?? '',
      intro: recipeLines(recipe.intro.replace(/<h2[^>]*>[\s\S]*?<\/h2>/i, '')).join('\n'),
      ingredients: recipeLines(recipe.ingredients).map((l) => `- ${l}`).join('\n'),
      steps: recipeLines(recipe.instructions).map((l, i) => `${i + 1}. ${l}`).join('\n'),
    })
    onCost?.(Number(response.cost) || 0)
    return { errors: [...inCode, ...keepRecipeErrors(readRecipeErrors(data), recipe)] }
  } catch (err) {
    const problem = err instanceof Error ? err.message : String(err)
    logger.warn({ err }, '[newsletter/recipe] the recipe check could not be run')
    return { errors: inCode, problem: `the recipe check could not be run: ${problem.split('\n')[0].slice(0, 200)}` }
  }
}
