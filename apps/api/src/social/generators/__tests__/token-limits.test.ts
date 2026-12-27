import { describe, it, expect } from 'vitest'
import { storyArcMaxTokens, batchedCaptionsMaxTokens, REEL_BULLETS_MAX_TOKENS, CAPTION_THINKING_ROOM } from '../token-limits'
import { thinkingConfigFor } from '../../../article-pipeline/llm/anthropic-models'

// What the calls took on staging on 2026-12-27 when no limit stopped them (thinking and text together).
const SEEN = { arcTwoParts: 7570, arcFourParts: 13160, fourCaptions: 3049, reelBullets: 450 }

describe('room for the social writer to think', () => {
  it('gives a story arc well over what it was seen to take', () => {
    expect(storyArcMaxTokens(2)).toBe(12000)
    expect(storyArcMaxTokens(4)).toBe(24000)
    expect(storyArcMaxTokens(2)).toBeGreaterThan(SEEN.arcTwoParts * 1.5)
    expect(storyArcMaxTokens(4)).toBeGreaterThan(SEEN.arcFourParts * 1.5)
    // Never below the two-part size, whatever is asked for.
    expect(storyArcMaxTokens(1)).toBe(12000)
  })

  it('leaves a caption call of up to three slots exactly as it was: it does not think, and it was fine', () => {
    for (const n of [1, 2, 3]) {
      expect(batchedCaptionsMaxTokens(n)).toBe(512 * n)
      expect(thinkingConfigFor('claude-sonnet-5-5', batchedCaptionsMaxTokens(n))?.type).not.toBe('adaptive')
    }
  })

  it('gives a caption call room from the size at which it thinks', () => {
    expect(batchedCaptionsMaxTokens(4)).toBe(2048 + CAPTION_THINKING_ROOM)
    expect(batchedCaptionsMaxTokens(4)).toBeGreaterThan(SEEN.fourCaptions * 2)
    expect(batchedCaptionsMaxTokens(6)).toBe(3072 + CAPTION_THINKING_ROOM)
  })

  it('gives the reel bullets room too', () => {
    expect(REEL_BULLETS_MAX_TOKENS).toBeGreaterThan(SEEN.reelBullets * 10)
  })
})
