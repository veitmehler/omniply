/**
 * A second try for an angle no article was found for (Veit, 2026-12-19: "find maybe another couple of articles
 * loosely related or angles loosely related if we can't fill up 3 teasers").
 *
 * Some calendar angles are too narrow for any article ("Setting up gaming and screen time stations correctly",
 * "Using a thick-barreled pen for easier grip"). By hand, the first one found its page as soon as it was asked
 * as "Ergonomic screen and gaming setup for kids and teens". This does the same: a small model gives two looser
 * wordings of the angle, the wider subject it belongs to, and each is looked up the usual way (catalog, trusted
 * sites, open search, every page read and checked). The teaser stays under the calendar's own angle.
 *
 * It runs only for an angle that found nothing, so it costs nothing on a normal issue. On only where its prompt
 * row exists (nl_teaser_angle_reword); off with NEWSLETTER_TEASER_REWORD=off.
 */
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { logger } from '../lib/logger'
import { runNewsletterJsonPrompt } from './llm'

export const TEASER_REWORD_KEY = 'nl_teaser_angle_reword'

export const TEASER_REWORD_SYSTEM = 'You reword the angle of a newsletter so that an article can be found for it. You answer in JSON only.'

export const TEASER_REWORD_PROMPT = `A business in the {{industry}} field looked for an article to link to for this angle of its email newsletter and found none:

ANGLE: {{angle}}

The angle is too narrow. Give two other wordings that are loosely related to it: the wider subject the angle belongs to, the way a reader would search for it. Keep the same reader and the same part of everyday life. Do not name a product or a brand.

- For the angle 'Setting up gaming and screen time stations correctly': 'Ergonomic screen setup for kids and teens' and 'Healthy posture for children during screen time'.
- For the angle 'Using a thick-barreled pen for easier grip': 'Easing hand pain when writing by hand' and 'Hand and wrist stretches for people who write a lot'.

Output STRICT JSON only (no markdown fences, no commentary), in exactly this shape:
{"wordings": ["first wording", "second wording"]}`

/** How many looser wordings are tried for one angle. */
export const MAX_REWORDINGS = 2

/** What the model answered: real sentences that are not the angle again, each once, two at most. Pure. */
export function readWordings(data: unknown, angle: string): string[] {
  const list = (data as { wordings?: unknown } | null)?.wordings
  if (!Array.isArray(list)) return []
  const same = (a: string, b: string): boolean => a.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === b.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const out: string[] = []
  for (const x of list) {
    if (typeof x !== 'string') continue
    const w = x.replace(/\s+/g, ' ').trim()
    if (w.length < 8 || w.length > 140) continue
    if (same(w, angle) || out.some((o) => same(o, w))) continue
    out.push(w)
  }
  return out.slice(0, MAX_REWORDINGS)
}

/** The second try is on: not turned off by the environment, and its prompt row is there and active. Never throws. */
export async function rewordOn(): Promise<boolean> {
  if (process.env.NEWSLETTER_TEASER_REWORD === 'off') return false
  const row = await resolvePromptByKey(TEASER_REWORD_KEY, {}).catch(() => null)
  return !!row?.isActive
}

/** Up to two looser wordings of an angle that found no article. Empty where the model gives none. Never throws. */
export async function looserWordings(angle: string, industry: string): Promise<string[]> {
  try {
    const { data } = await runNewsletterJsonPrompt(TEASER_REWORD_KEY, { industry: industry || 'health and wellness', angle })
    return readWordings(data, angle)
  } catch (err) {
    logger.warn({ angle, err }, '[newsletter/teaser-reword] no looser wordings: the angle stays without a page')
    return []
  }
}
