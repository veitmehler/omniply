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
 *  - Five sites supplied nearly every article. So the first search always covers the core sites, a second search
 *    covers the owner's own choices, their results are read in turn, and a site an issue has used already goes to
 *    the back: the teasers of an issue do not all come from one place.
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
  'osteopathic.org',
  'icpa4kids.com',
  'palmer.edu',
  'dynamicchiropractic.com',
  // Added on his word of 2026-12-19 ("all of those sites should be on the list"; a site's stance on vaccines is
  // "not a deal breaker because it doesn't have anything to do with the angle itself"). Each address was checked
  // on 2026-12-19: it answers and lists its pages. pathwaystofamilywellness.org did not answer and was taken out.
  'drberg.com',
  'drwillcole.com',
  'drmindypelz.com',
  'thedr.com',
  'drknews.com',
  'drpeterosborne.com',
  'drrobertsilverman.com',
  'thedo.osteopathic.org',
  'amymyersmd.com',
  'terrywahls.com',
  'thyroidpharmacist.com',
  'zachbushmd.com',
  'spinalresearch.com.au',
  'drtenpenny.com',
  // Taken off on his word of 2026-12-22 ("drop those 3 sites if we can't catalogue them"): ifm.org and drruscio.com
  // refuse every automated request, academyofosteopathy.org lists no pages, so none of them ever reached the catalog.
  // Refuses a plain request and answers the fetching service (checked 2026-12-19; Veit: "if you can find
  // drjohnbergman.com and naturalheartdoctor.com somehow and get them into there, that would be good. If not, we
  // just drop them"). drjohnbergman.com answers too but has no articles (20 pages, his content is video): dropped.
  'naturalheartdoctor.com',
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

/**
 * The six sites that supplied nearly every fit article in the test on 45 real angles. They are in the first search
 * for every angle: a first version that spread each search over three broad sites, one of the owner's choices and
 * four others found an article for only 18 of 24 angles (staging, 2026-12-19), against 43 of 45 with these six in
 * front, and never reached one of the owner's sites.
 */
export const CORE_SITES = ['healthline.com', 'health.harvard.edu', 'health.clevelandclinic.org', 'my.clevelandclinic.org', 'webmd.com', 'mayoclinic.org']

/** How many searches one angle may cost inside the list, and how many pages are read. */
export const MAX_SITE_SEARCHES = 3
export const MAX_TRUSTED_TRIES = 5
const WANTED_CANDIDATES = 4
const SITES_PER_SEARCH = 8

/** The host of a web address without "www."; '' where it is none. Pure. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

/**
 * The organization behind an address, for "has this issue used this source already": health.clevelandclinic.org
 * and my.clevelandclinic.org are one source to a reader, and so are mercola.com and articles.mercola.com. Pure.
 */
export function sourceOf(url: string): string {
  const parts = hostOf(url).split('.')
  if (parts.length <= 2) return parts.join('.')
  const twoPartEnding = parts[parts.length - 1].length === 2 && ['com', 'org', 'gov', 'co', 'net', 'edu', 'ac'].includes(parts[parts.length - 2])
  return parts.slice(twoPartEnding ? -3 : -2).join('.')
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
 * The sites to search for one angle, search by search. Pure.
 *  1. the six core sites and two more of the broad ones;
 *  2. eight of the owner's own choices;
 *  3. four more broad sites and four of the specialist ones (only searched when the first two gave too little).
 * Which of the others are taken, and in what order, belongs to the angle: the same angle, the same sites.
 */
export function siteGroupsFor(angle: string): string[][] {
  const otherBroad = shuffled(BROAD_SITES.filter((x) => !CORE_SITES.includes(x)), angle)
  const aligned = shuffled(ALIGNED_SITES, `${angle}+`)
  const special = shuffled(SPECIALIST_SITES, `${angle}#`)
  return [
    [...CORE_SITES, ...otherBroad.slice(0, SITES_PER_SEARCH - CORE_SITES.length)],
    aligned.slice(0, SITES_PER_SEARCH),
    [...otherBroad.slice(2, 6), ...special.slice(0, 4)],
  ]
}

/** The search for an angle inside a group of sites. Pure. */
export function siteQuery(angle: string, sites: string[]): string {
  return `${angle.replace(/\s+/g, ' ').trim()} (${sites.map((s) => `site:${s}`).join(' OR ')})`
}

/**
 * The candidate pages for an angle, in the order to read them. `search` is the web search (one call per group of
 * sites). The core search and the search on the owner's own sites both run; their results are taken in turn (the
 * best of the one, the best of the other, the second of the one, and so on), so a page from the owner's sites is
 * read early and not only when everything else failed. The third search runs only when those two gave too little.
 * Pages of a source this issue has used already are left out (`usedHosts` holds sources: sourceOf): an issue
 * links to a website once (Veit, 2026-12-19: "only one per website"). Never throws: a search that fails gives
 * nothing.
 */
export async function trustedCandidates(angle: string, usedHosts: Set<string>, search: (query: string) => Promise<string[]>): Promise<string[]> {
  const [core, own, rest] = siteGroupsFor(angle)
  const listed = async (sites: string[]): Promise<string[]> => {
    try {
      return [...new Set((await search(siteQuery(angle, sites))).filter(onTrustedSite))]
    } catch {
      return []
    }
  }
  const [a, b] = await Promise.all([listed(core), listed(own)])
  const found: string[] = []
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    for (const u of [a[i], b[i]]) if (u && !found.includes(u)) found.push(u)
  }
  if (found.length < WANTED_CANDIDATES) for (const u of await listed(rest)) if (!found.includes(u)) found.push(u)
  return found.filter((u) => !usedHosts.has(sourceOf(u))).slice(0, MAX_TRUSTED_TRIES)
}
