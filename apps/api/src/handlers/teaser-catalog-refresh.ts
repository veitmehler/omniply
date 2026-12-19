import { logger } from '../lib/logger'
import { catalogSwitchedOn, refreshCatalog } from '../newsletter/teaser-catalog'

/**
 * Weekly: the new articles of the owner's own sites go into the teaser catalog (newsletter/teaser-catalog.ts).
 * Does nothing while the catalog is off (its prompt row is missing or NEWSLETTER_TEASER_CATALOG=off), so a deploy
 * alone never starts reading the sites.
 */
export async function teaserCatalogRefreshHandler(): Promise<void> {
  if (!(await catalogSwitchedOn())) {
    logger.info('[teaser-catalog-refresh] the catalog is off: nothing read')
    return
  }
  await refreshCatalog()
}
