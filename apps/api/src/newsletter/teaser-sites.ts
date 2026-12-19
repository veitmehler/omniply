/**
 * The sites a teaser may link to (Veit, 2026-12-19: "pre-curate ... a clean curated list and we know exactly what
 * goes into the issues", then "Yes to both, and if you can, maybe expand the list of valid sites").
 *
 * A teaser's article used to be found by an open web search. Half of what came back was unfit: other practices'
 * own sites, shops, blocked pages. Single articles cannot be curated ahead (about 7,500 links a year, and pages
 * move), but the SITES can: the search for an angle now runs inside this list, and only where the list has
 * nothing fit does the open search take over, still behind the page check (teaser-source.ts).
 *
 * What a test on 45 real angles showed (staging, 2026-12-19), and what the list does about it:
 *  - Searching inside the list found a fit article for 43 of 45 angles; the open search had nothing from the list
 *    for 19 of them. So the search itself is restricted, not its results filtered.
 *  - Addresses are EXACT. "nih.gov" and "harvard.edu" let in a research-paper archive and an astrophysics
 *    database; here it is health.harvard.edu, nia.nih.gov and so on, and nothing else under those names.
 *  - Five sites supplied nearly every article. So each search mixes three of the broad sites, which have something
 *    on almost any angle, with one of the owner's own choices and four of the others, in an order that differs from angle to angle, and a site an
 *    issue has used already goes to the back: the teasers of an issue do not all come from one place.
 *
 * The readable list, with what was left out on purpose and why, is .documentation/teaser-sources/trusted-sites.md.
 * Switched off with NEWSLETTER_TEASER_SITES=off.
 */

/** Sites with an article on almost any everyday health angle. */
export const BROAD_SITES = [
  'healthline.com',
  'health.harvard.edu',
  'health.clevelandclinic.org',
  'my.clevelandclinic.org',
  'webmd.com',
  'mayoclinic.org',
  'medicalnewstoday.com',
  'verywellhealth.com',
  'verywellfit.com',
  'verywellmind.com',
  'everydayhealth.com',
  'hopkinsmedicine.org',
  'uclahealth.org',
  'medlineplus.gov',
  'nhs.uk',
  'sleepfoundation.org',
  'self.com',
  'prevention.com',
]

/**
 * Integrative and natural health, chiropractic and osteopathy (Veit, 2026-12-19: "Dr. Mercola's website, Dr.
 * Hyman's website, and ... a few other alternative health authority sites that are large and have credibility ...
 * These are sites of chiropractors or osteopaths that do have the credibility for health articles that align with
 * our websites"). They are the owner's own choice of source, so one of them is in every search, and the page check
 * does not turn their pages down for who runs the site or what else it sells (teaser-source.ts: approvedSite).
 */
export const ALIGNED_SITES = [
  'articles.mercola.com',
  'mercola.com',
  'drhyman.com',
  'draxe.com',
  'drweil.com',
  'chriskresser.com',
  'drjockers.com',
  'drperlmutter.com',
  'mindbodygreen.com',
  'wellnessmama.com',
  'westonaprice.org',
  'ifm.org',
  'osteopathic.org',
  'icpa4kids.com',
  'pathwaystofamilywellness.org',
  'palmer.edu',
  'dynamicchiropractic.com',
]

/** Sites that are strong on their own subject. */
export const SPECIALIST_SITES = [
  // Hospitals and medical schools (patient education)
  'hss.edu',
  'pennmedicine.org',
  'cedars-sinai.org',
  'nyulangone.org',
  'massgeneral.org',
  'michiganmedicine.org',
  'wexnermedical.osu.edu',
  'health.ucdavis.edu',
  'utswmed.org',
  'rush.edu',
  'nm.org',
  'houstonmethodist.org',
  'henryford.com',
  'geisinger.org',
  'intermountainhealthcare.org',
  'uhhospitals.org',
  'bswhealth.com',
  'piedmont.org',
  'sharp.com',
  'scripps.org',
  'mayoclinichealthsystem.org',
  'hsph.harvard.edu',
  // Children and parents
  'healthychildren.org',
  'kidshealth.org',
  'chop.edu',
  'childrenshospital.org',
  'nationwidechildrens.org',
  'seattlechildrens.org',
  'choc.org',
  'childmind.org',
  'zerotothree.org',
  'commonsensemedia.org',
  'pbs.org',
  // Government and public health
  'nia.nih.gov',
  'niams.nih.gov',
  'nccih.nih.gov',
  'newsinhealth.nih.gov',
  'cdc.gov',
  'health.gov',
  'osha.gov',
  'womenshealth.gov',
  'nutrition.gov',
  'myplate.gov',
  'foodsafety.gov',
  'nhtsa.gov',
  'healthdirect.gov.au',
  'betterhealth.vic.gov.au',
  'pregnancybirthbaby.org.au',
  'nhsinform.scot',
  'hse.gov.uk',
  'healthlinkbc.ca',
  'myhealth.alberta.ca',
  'ccohs.ca',
  // Professional bodies and non-profits
  'handsdownbetter.org',
  'acatoday.org',
  'f4cp.org',
  'arthritis.org',
  'versusarthritis.org',
  'heart.org',
  'thensf.org',
  'sleepeducation.org',
  'orthoinfo.aaos.org',
  'sportsmed.org',
  'nata.org',
  'acefitness.org',
  'acsm.org',
  'eatright.org',
  'marchofdimes.org',
  'acog.org',
  'lamaze.org',
  'tommys.org',
  'ncoa.org',
  'healthinaging.org',
  'aarp.org',
  'nsc.org',
  'safekids.org',
  'mindful.org',
  'greatergood.berkeley.edu',
  'apa.org',
  'helpguide.org',
  'mhanational.org',
  'bonehealthandosteoporosis.org',
  'diabetes.org',
  'lung.org',
  'amtamassage.org',
  'uhms.org',
  // Health and lifestyle publishers
  'spine-health.com',
  'healthcentral.com',
  'eatingwell.com',
  'runnersworld.com',
  'bicycling.com',
  'outsideonline.com',
  'yogajournal.com',
  'triathlete.com',
  'backpacker.com',
  'parents.com',
  'whattoexpect.com',
  'babycenter.com',
  'verywellfamily.com',
  'todaysparent.com',
  'psychologytoday.com',
  'psychcentral.com',
  'theconversation.com',
  'npr.org',
  'health.usnews.com',
  'realsimple.com',
  'menshealth.com',
  'womenshealthmag.com',
  'shape.com',
  'wellandgood.com',
  'thehealthy.com',
  'goodhousekeeping.com',
  'today.com',
  'cnn.com',
  'bbc.com',
  'consumerreports.org',
  'time.com',
]

export const TRUSTED_SITES = [...BROAD_SITES, ...ALIGNED_SITES, ...SPECIALIST_SITES]

/** How many searches one angle may cost inside the list, and how many pages are read. */
export const MAX_SITE_SEARCHES = 3
export const MAX_TRUSTED_TRIES = 4
const WANTED_CANDIDATES = 4
const BROAD_PER_SEARCH = 3
const ALIGNED_PER_SEARCH = 1
const SPECIALIST_PER_SEARCH = 4

/** The host of a web address without "www."; '' where it is none. Pure. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

const LISTED = new Set(TRUSTED_SITES)

/** Is this page on a listed site? The address must be the listed one exactly, not something else under its name. Pure. */
export function onTrustedSite(url: string): boolean {
  const host = hostOf(url)
  return !!host && LISTED.has(host)
}

const ALIGNED = new Set(ALIGNED_SITES)

/** Is this page on one of the sites the owner named himself? Pure. */
export function onAlignedSite(url: string): boolean {
  return ALIGNED.has(hostOf(url))
}

/** The list is in use unless it is switched off. */
export function trustedSitesOn(): boolean {
  return process.env.NEWSLETTER_TEASER_SITES !== 'off'
}

/** A list in an order that depends on the text and on nothing else: the same angle, the same order. Pure. */
export function shuffled<T>(list: T[], seed: string): T[] {
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619) >>> 0
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    h = (Math.imul(h, 1664525) + 1013904223) >>> 0
    const j = h % (i + 1)
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

/**
 * The sites to search for one angle, search by search: each time three of the broad sites, one of the owner's own
 * choices and four of the others, in an order that belongs to this angle. Pure.
 */
export function siteGroupsFor(angle: string, searches = MAX_SITE_SEARCHES): string[][] {
  const broad = shuffled(BROAD_SITES, angle)
  const aligned = shuffled(ALIGNED_SITES, `${angle}+`)
  const special = shuffled(SPECIALIST_SITES, `${angle}#`)
  const groups: string[][] = []
  for (let k = 0; k < searches; k++) {
    groups.push([
      ...broad.slice(k * BROAD_PER_SEARCH, (k + 1) * BROAD_PER_SEARCH),
      ...aligned.slice(k * ALIGNED_PER_SEARCH, (k + 1) * ALIGNED_PER_SEARCH),
      ...special.slice(k * SPECIALIST_PER_SEARCH, (k + 1) * SPECIALIST_PER_SEARCH),
    ])
  }
  return groups.filter((g) => g.length > 0)
}

/** The search for an angle inside a group of sites. Pure. */
export function siteQuery(angle: string, sites: string[]): string {
  return `${angle.replace(/\s+/g, ' ').trim()} (${sites.map((s) => `site:${s}`).join(' OR ')})`
}

/**
 * The candidate pages for an angle, in the order to read them: pages on listed sites only, those of a site this
 * issue has not used yet first. `search` is the web search (one call per group of sites); it stops once there are
 * enough candidates. Never throws: a search that fails is skipped.
 */
export async function trustedCandidates(angle: string, usedHosts: Set<string>, search: (query: string) => Promise<string[]>): Promise<string[]> {
  const found: string[] = []
  for (const group of siteGroupsFor(angle)) {
    if (found.length >= WANTED_CANDIDATES) break
    let urls: string[] = []
    try {
      urls = await search(siteQuery(angle, group))
    } catch {
      continue
    }
    for (const u of urls) if (onTrustedSite(u) && !found.includes(u)) found.push(u)
  }
  const fresh = found.filter((u) => !usedHosts.has(hostOf(u)))
  const again = found.filter((u) => usedHosts.has(hostOf(u)))
  return [...fresh, ...again].slice(0, MAX_TRUSTED_TRIES)
}
