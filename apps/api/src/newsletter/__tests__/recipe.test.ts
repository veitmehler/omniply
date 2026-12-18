import { beforeEach, describe, expect, it, vi } from 'vitest'

// The recipes are simple, cookable as written and checked (Veit, 2026-12-18, after a read of all 33 recipes
// production had written). The name may carry a health label; the text promises nothing.
const jsonPrompt = vi.fn()
const resolve = vi.fn()
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../lib/prompt-resolver', () => ({ resolvePromptByKey: (...a: unknown[]) => resolve(...a) }))
vi.mock('../llm', () => ({ runNewsletterJsonPrompt: (...a: unknown[]) => jsonPrompt(...a) }))

import {
  RECIPE_CHECK_SYSTEM_PROMPT,
  RECIPE_RESEARCHER_PROMPT,
  RECIPE_WRITER_SYSTEM_PROMPT,
  RECIPE_WRITER_USER_PROMPT,
  checkRecipe,
  keepRecipeErrors,
  readRecipeErrors,
  recipeCheckOn,
  recipeErrorsInCode,
  recipeLines,
  recipeNotes,
  type RecipeText,
} from '../recipe'

const GOOD: RecipeText = {
  title: 'Detox Celeriac and Apple Slaw',
  intro: '<h2>Detox Celeriac and Apple Slaw</h2><p>Crunchy, sharp and a little sweet, and there is nothing to cook.</p><p>Serves 4. Active time 15 minutes, 35 minutes in all.</p>',
  ingredients: '<ul><li>1 medium celeriac, peeled</li><li>2 tart apples</li><li>Juice of 1 lemon</li><li>2 tablespoons olive oil</li><li>1 teaspoon Dijon mustard</li><li>1/2 cup chopped parsley</li><li>Salt and pepper</li></ul>',
  instructions: '<ol><li>Cut the celeriac and the apples into matchsticks and toss them with the lemon juice.</li><li>Whisk the olive oil with the mustard, salt and pepper and pour it over.</li><li>Let it stand for 20 minutes, then fold in the parsley.</li></ol>',
}
const ctx = { recipeHint: 'Detox celeriac and apple slaw', industry: 'Wellness & Recovery', who: 'active adults' }
const said = (errors: unknown[]) => ({ data: { errors }, response: { cost: 0.015 } })

beforeEach(() => {
  jsonPrompt.mockReset()
  resolve.mockReset().mockResolvedValue({ isActive: true })
})

describe('the recipe prompts', () => {
  it('ask for one plain version, not three fused into one', () => {
    expect(RECIPE_RESEARCHER_PROMPT).toContain('return ONE plain, well-tested version of it')
    expect(RECIPE_RESEARCHER_PROMPT).toContain('Do not combine several recipes into one.')
    expect(RECIPE_RESEARCHER_PROMPT).toContain('Where it goes wrong')
    expect(RECIPE_RESEARCHER_PROMPT).not.toMatch(/fused/)
  })
  it('give the writer its rules: short, honest times, every ingredient used, no supplements', () => {
    expect(RECIPE_WRITER_SYSTEM_PROMPT).toContain('At most 12 ingredients')
    expect(RECIPE_WRITER_SYSTEM_PROMPT).toContain('at most 8 steps')
    expect(RECIPE_WRITER_SYSTEM_PROMPT).toContain('Every ingredient in the list is used in a step')
    expect(RECIPE_WRITER_SYSTEM_PROMPT).toContain('Honest times')
    expect(RECIPE_WRITER_SYSTEM_PROMPT).toContain('No supplements and no powders sold for health')
    expect(RECIPE_WRITER_SYSTEM_PROMPT).toContain("'Serves 4. Active time 15 minutes, 40 minutes in all.'")
    expect(RECIPE_WRITER_USER_PROMPT).toContain('{{checkNotes}}')
  })
  it("lets the name carry 'Detox' or 'Immune-Boosting' and keeps promises out of the text", () => {
    expect(RECIPE_WRITER_SYSTEM_PROMPT).toContain("It may carry the label of the idea ('Detox', 'Immune-Boosting').")
    expect(RECIPE_WRITER_SYSTEM_PROMPT).toContain("It promises nothing for the reader's health")
    expect(RECIPE_CHECK_SYSTEM_PROMPT).toContain("The NAME of the recipe is exempt: a label such as 'Detox' or 'Immune-Boosting' in the name is allowed.")
    // 'Recovery & Wellness' is a kind of business: the check once took it for readers recovering from addiction and objected to a liqueur.
    expect(RECIPE_CHECK_SYSTEM_PROMPT).toContain("never a place for addiction or illness")
  })
})

describe('what the code counts', () => {
  it('passes a short recipe with its servings line', () => {
    expect(recipeErrorsInCode(GOOD)).toEqual([])
    expect(recipeLines(GOOD.ingredients)).toHaveLength(7)
  })
  it('finds what production printed: a supplement, a sentence that breaks off, a list of 24, no servings line', () => {
    const cocoa = { ...GOOD, ingredients: `${GOOD.ingredients}<ul><li>1 teaspoon maca root powder</li></ul>` }
    expect(recipeErrorsInCode(cocoa).map((e) => `${e.check}:${e.quote}`)).toEqual(['unsafe:maca'])
    const squash = { ...GOOD, instructions: '<ol><li>Divide the mixture among the four... squash halves.</li></ol>' }
    expect(recipeErrorsInCode(squash).map((e) => e.check)).toEqual(['language'])
    const stew = { ...GOOD, ingredients: `<ul>${'<li>1 thing</li>'.repeat(24)}</ul>` }
    expect(recipeErrorsInCode(stew)[0]).toMatchObject({ check: 'ingredient' })
    expect(recipeErrorsInCode(stew)[0].why).toContain('24 ingredients')
    const noLine = { ...GOOD, intro: '<h2>Slaw</h2><p>It comes together in about 25 minutes.</p>' }
    expect(recipeErrorsInCode(noLine).map((e) => e.check)).toEqual(['time'])
  })
})

describe('what the test cook reports', () => {
  it('counts only errors of the known kinds that quote the recipe', () => {
    const errors = readRecipeErrors({ errors: [{ check: 'quantity', quote: 'Juice of 1 lemon', why: 'fine' }, { check: 'taste', quote: 'Crunchy', why: 'no such kind' }, { check: 'method', quote: 'simmer for two hours', why: 'not in this recipe' }, { check: 'method', quote: '', why: 'no quote' }] })
    expect(errors.map((e) => e.check)).toEqual(['quantity', 'method'])
    expect(keepRecipeErrors(errors, GOOD).map((e) => e.quote)).toEqual(['Juice of 1 lemon'])
  })
  it("does not take 'Detox' in the name for a claim, and does take a promise in the introduction for one", () => {
    const inName = [{ check: 'claim' as const, quote: 'Detox', why: 'promises detoxification' }]
    expect(keepRecipeErrors(inName, GOOD)).toEqual([])
    const promising = { ...GOOD, intro: GOOD.intro.replace('and there is nothing to cook.', 'and it supports liver health.') }
    expect(keepRecipeErrors([{ check: 'claim', quote: 'supports liver health', why: 'a promise' }], promising)).toHaveLength(1)
    // Another kind of error in the name still counts.
    expect(keepRecipeErrors([{ check: 'language', quote: 'Detox Celeriac and Apple Slaw', why: 'w' }], GOOD)).toHaveLength(1)
  })
  it('hands the cook the recipe as plain lines, with the readers and the idea', async () => {
    jsonPrompt.mockResolvedValueOnce(said([]))
    const cost = vi.fn()
    expect(await checkRecipe(GOOD, ctx, cost)).toEqual({ errors: [] })
    const brief = jsonPrompt.mock.calls[0][1] as Record<string, string>
    expect(brief.name).toBe('Detox Celeriac and Apple Slaw')
    expect(brief.intro).not.toContain('Detox Celeriac')
    expect(brief.ingredients.split('\n')[0]).toBe('- 1 medium celeriac, peeled')
    expect(brief.steps.split('\n')[2]).toBe('3. Let it stand for 20 minutes, then fold in the parsley.')
    expect(brief.who).toBe('active adults')
    expect(cost).toHaveBeenCalledWith(0.015)
  })
  it('never passes a recipe whose check could not be run, and still reports what the code found', async () => {
    jsonPrompt.mockRejectedValueOnce(new Error('overloaded'))
    const out = await checkRecipe({ ...GOOD, ingredients: `${GOOD.ingredients}<ul><li>1 scoop protein powder</li></ul>` }, ctx)
    expect(out.problem).toContain('could not be run')
    expect(out.errors.map((e) => e.check)).toEqual(['unsafe'])
  })
  it('names the errors for the writer who writes the recipe again', () => {
    expect(recipeNotes([])).toBe('')
    expect(recipeNotes([{ check: 'quantity', quote: '1 tablespoon whole cloves', why: 'Far too many; use 6 cloves.' }])).toContain("- '1 tablespoon whole cloves': Far too many; use 6 cloves.")
  })
  it('is on only where its row exists', async () => {
    expect(await recipeCheckOn()).toBe(true)
    resolve.mockResolvedValue(null)
    expect(await recipeCheckOn()).toBe(false)
  })
})
