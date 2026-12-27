/**
 * The photo behind each slide of a photo carousel (the newsletter days' midday post). Veit, 2026-12-27: the photos
 * stay for this one post type, on the Lite picture model: half the price (3.4 against 6.7 cents), and on the same
 * nine slides made both ways the same day no worse to look at. Set CAROUSEL_PHOTO_MODEL to go back.
 */
export const CAROUSEL_PHOTO_MODEL = process.env.CAROUSEL_PHOTO_MODEL?.trim() || 'gemini-3.1-flash-lite-image'

/** Both picture models paint made-up brand names on boots, tires and insoles when they are not told otherwise. */
export const NO_BRAND_RULE = 'No brand names, no logos and no readable text anywhere in the picture.'

/** What the picture model is asked for one slide's photo: the planner's instruction, and the rule. Pure. */
export function carouselPhotoPrompt(imagePrompt: string | null | undefined, headline: string | null | undefined): string {
  const base = (imagePrompt || headline || '').trim()
  return base ? `${base.replace(/\s+$/, '')}${/[.!?]$/.test(base) ? '' : '.'} ${NO_BRAND_RULE}` : ''
}
