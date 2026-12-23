/**
 * Flat per-unit costs for image/video generation (cost audit 2026-10-09).
 *
 * These providers bill per unit, not per token, so the token cost table
 * can't price them. ALL estimates live HERE — correct a price once and
 * every recorder follows. Recording mirrors the carousel.ts pattern the
 * audit found (the one image site that was already tracked).
 */
import { recordLLMUsage } from './llm-usage'
import { recordProviderSpend } from './net/call-stats'

export { MEDIA_COST_USD, FAL_IMAGE_MODEL, geminiImageKind, mediaCostFor, type MediaKind } from './media-prices'
import { MEDIA_COST_USD, mediaCostFor, type MediaKind } from './media-prices'

/** One llm_usage row per generated asset; never throws. */
export async function recordMediaCost(
  userId: string | null | undefined,
  source: string,
  kind: MediaKind,
  model: string,
): Promise<void> {
  await recordLLMUsage(userId, source, {
    content: '',
    tokens: { input: 0, output: 0, total: 0 },
    cost: MEDIA_COST_USD[kind],
    model,
    provider: kind.startsWith('fal') ? 'fal-ai' : 'gemini',
    finishReason: 'stop',
  })
}

/**
 * Count one generated asset in the spend ledger (ProviderSpend). Registered as
 * the shared image helpers' listener at boot, and called directly by the three
 * sites that talk to fal without the helper.
 */
export function recordMediaSpend(provider: 'gemini' | 'fal-ai', model: string): void {
  recordProviderSpend(provider, model, mediaCostFor(provider, model))
}
