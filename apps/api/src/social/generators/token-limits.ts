/**
 * Token limits of the social writer's calls that think before they write (Veit, 2026-12-27: "increase the max
 * tokens so we don't get cut off for thinking").
 *
 * On Sonnet 5.x a call with a limit of 2,048 tokens or more thinks first, and the thinking shares the limit with
 * the text (anthropic-models.ts). The limits here were sized for Sonnet 4.5, which did not think. Measured on
 * staging on 2026-12-27, six articles, same code:
 *  - story arc, two parts (limit was 4,000, retry 5,000): the limit was hit on 3 of 4 clinic articles and the arc
 *    failed outright on 2. Given room it took 3,562 to 7,570 tokens.
 *  - story arc, four parts (limit was 8,000): took 6,916 and 13,160 tokens.
 *  - four captions in one call (limit was 2,048): hit the limit 6 times of 6 and returned nothing usable; given
 *    room it took 2,402 to 3,049.
 *  - reel bullets (limit was 2,048): 248 to 450 tokens, never close, but it thinks too.
 * A second run the same day, on the first raised limits, took 9,614 tokens for a two-part arc, so the arc's
 * ceiling went up once more. The limits leave the largest need seen well over one and a half times. A limit is a ceiling, not a spend: only tokens
 * actually produced are billed.
 */
import { SMALL_CALL_THINKING_OFF_BELOW } from '../../article-pipeline/llm/anthropic-models'

/** Room for the thinking of one caption call, on top of the captions themselves. */
export const CAPTION_THINKING_ROOM = 6000
const CAPTION_TOKENS_PER_SLOT = 512

/** A story arc of `beatCount` parts: 16,000 for the clinics' two parts, 32,000 for four. */
export function storyArcMaxTokens(beatCount: number): number {
  return 8000 * Math.max(2, beatCount)
}

/**
 * Several captions in one call. Up to three slots the call stays under the size at which the model thinks, and it
 * keeps its old limit and its old behavior (those calls were fine). From four slots on it thinks, so it gets room.
 */
export function batchedCaptionsMaxTokens(slotCount: number): number {
  const text = CAPTION_TOKENS_PER_SLOT * Math.max(1, slotCount)
  return text >= SMALL_CALL_THINKING_OFF_BELOW ? text + CAPTION_THINKING_ROOM : text
}

export const REEL_BULLETS_MAX_TOKENS = 6144
