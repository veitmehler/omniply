/**
 * Flat per-unit prices for image and video generation, and nothing else: no imports, so the measuring point
 * (lib/net/call-stats.ts) can price a picture without a circle of imports. lib/media-costs.ts re-exports all of
 * it and holds the recorders.
 *
 * These providers bill per unit, not per token, so the token cost table can't price them. ALL estimates live
 * HERE: correct a price once and every recorder follows (cost audit 2026-10-09).
 */
export const MEDIA_COST_USD = {
  // Gemini 3.1 Flash Image, one 1K image. Google's pricing page (read 2026-11-25): "$0.067 per 1K image";
  // its own report for 2026-11-24 billed six images at $0.40. The earlier $0.039 was the retired 2.5 rate.
  'gemini-image': 0.067,
  // Gemini 3.1 Flash Lite Image: "Equivalent to $0.0336 per 1K resolution image" (Google, read 2026-11-25).
  // Used for article featured images since that day (Veit); covers and diagrams stay on Flash.
  'gemini-image-lite': 0.0336,
  // fal.ai models (estimates from fal pricing pages; adjust here).
  'fal-flux-pro': 0.05,
  // FLUX.1 [dev]: "$0.025 per megapixel", rounded up; our 16:9 images are under one megapixel (fal, read 2026-11-25).
  'fal-flux-dev': 0.025,
  'fal-flux-schnell': 0.003,
  'fal-recraft': 0.04,
  'fal-seedance-video': 0.186,
} as const

export type MediaKind = keyof typeof MEDIA_COST_USD

/**
 * The fal model used when a Gemini image fails, and for newsletter article images.
 * It was fal-ai/flux-pro until 2026-11-25, when fal's own page for that endpoint read "This model is no
 * longer supported". FLUX.1 [dev] is supported, takes the same parameters we already send (28 steps,
 * guidance 3.5 are its defaults) and costs half; a live call with those parameters returned 1024x576.
 */
export const FAL_IMAGE_MODEL = 'fal-ai/flux/dev'

/** Which Gemini image price applies to a model id. */
export function geminiImageKind(model: string): 'gemini-image' | 'gemini-image-lite' {
  return /flash-lite-image/i.test(model) ? 'gemini-image-lite' : 'gemini-image'
}

/** Flat estimate for one generated asset, by provider and model id. */
export function mediaCostFor(provider: 'gemini' | 'fal-ai', model: string): number {
  if (provider === 'gemini') return MEDIA_COST_USD[geminiImageKind(model)]
  const m = model.toLowerCase()
  if (m.includes('seedance')) return MEDIA_COST_USD['fal-seedance-video']
  if (m.includes('schnell')) return MEDIA_COST_USD['fal-flux-schnell']
  if (m.includes('recraft')) return MEDIA_COST_USD['fal-recraft']
  if (m.includes('flux/dev')) return MEDIA_COST_USD['fal-flux-dev']
  if (m.includes('birefnet')) return 0.002 // background removal, priced per megapixel; small
  return MEDIA_COST_USD['fal-flux-pro']
}
