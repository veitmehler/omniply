import { describe, it, expect } from 'vitest'
import { CAROUSEL_PHOTO_MODEL, NO_BRAND_RULE, carouselPhotoPrompt } from '../carousel-photo'
import { mediaCostFor } from '../../lib/media-prices'

describe('the photo behind a carousel slide', () => {
  it('is made by the Lite picture model, at about half the price', () => {
    expect(CAROUSEL_PHOTO_MODEL).toBe('gemini-3.1-flash-lite-image')
    expect(mediaCostFor('gemini', CAROUSEL_PHOTO_MODEL)).toBeLessThan(mediaCostFor('gemini', 'gemini-3.1-flash-image') * 0.55)
  })

  it('carries the rule against brand names, logos and text after the planner\'s instruction', () => {
    expect(carouselPhotoPrompt('A sturdy winter boot on a cedar floor. Style: editorial, bright.', null)).toBe(`A sturdy winter boot on a cedar floor. Style: editorial, bright. ${NO_BRAND_RULE}`)
    expect(carouselPhotoPrompt('A tire on a mountain road', null)).toBe(`A tire on a mountain road. ${NO_BRAND_RULE}`)
  })

  it('falls back to the slide\'s headline, and stays empty when there is nothing to draw from', () => {
    expect(carouselPhotoPrompt('', 'The Three Jobs of Footwear')).toBe(`The Three Jobs of Footwear. ${NO_BRAND_RULE}`)
    // Empty stays empty: the picture function then uses its own neutral background instruction.
    expect(carouselPhotoPrompt(null, null)).toBe('')
  })
})
