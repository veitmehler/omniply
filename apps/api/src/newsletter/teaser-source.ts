/**
 * Is this page fit to be linked from a teaser? (Veit, 2026-12-18: "we should check the teaser links that these are
 * valid articles and don't go to competitors".)
 *
 * A teaser sends the reader to somebody else's article. The article was picked by a small model from a list of web
 * addresses alone, without anyone reading the page. Of the 160 teaser links production held on 2026-12-18, at
 * least 11 went to ANOTHER PRACTICE'S own website (other chiropractors, a physical-therapy clinic, a massage
 * studio), and a few to shops (a desk seller, a garden-lighting company): a clinic's newsletter sending its
 * readers to a competitor. And nothing kept out a page that argues against the profession itself, which the
 * research of the articles never cites (research-source-fitness).
 *
 * So the page that was picked is read once before it is used: a practice's own site, a shop, a page critical of
 * the profession and a page that is no article are turned down, and the next candidate is tried. A site whose
 * address says outright that it is a practice of the same profession is not even fetched. This happens once per
 * calendar topic, which every client of the calendar shares, with a small model: a fraction of a cent per topic.
 *
 * On only where its prompt row exists (nl_teaser_source_check). The row needs room to answer (2,000 tokens): the
 * small model thinks before it writes, and with 600 its one-line verdict was cut off in twelve of 160 cases.
 */
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { logger } from '../lib/logger'
import { runNewsletterJsonPrompt } from './llm'

export const TEASER_SOURCE_CHECK_KEY = 'nl_teaser_source_check'

export const TEASER_SOURCE_CHECK_SYSTEM = 'You decide whether a web page is a fit article for a business newsletter to link to. You answer in JSON only.'

export const TEASER_SOURCE_CHECK_PROMPT = `A business in the {{industry}} field wants to link to this page from its email newsletter, for this angle: {{bulletPoint}}

URL: {{url}}{{siteNote}}
PAGE TITLE: {{title}}
START OF THE PAGE:
{{extract}}

Give ONE verdict:
- "practice": the page is on the website of a practice, clinic or studio that sells care or treatment to its own patients or clients: a chiropractor, a physical therapist, a massage or acupuncture practice, a med spa, a wellness or recovery center, a private medical or dental practice. Such a site is a competitor of the business, however good the article is. NOT this: large hospital systems, universities, government sites, professional associations, publishers, news sites and health magazines.
- "shop": the page is there to sell: a product page, a store's home page, an app-store listing, a buying guide on a seller's own site, or any page of a company that sells health products or treatments (supplements, medicines, medical devices). An article on a company's blog that informs the reader without pushing the company's own product is NOT this, and neither is a buying guide by a publisher that compares the products of several makers.
- "critical": the page argues that the {{industry}} profession or its usual services do not work, are unsafe or are a scam.
- "not_article": there is no readable article here: an error, access-denied or cookie notice, raw code, a login or paywall notice, a list of links, a video-only page, a forum thread, a user manual; or the page is about something that has nothing to do with the angle (another meaning of the same words).
- "ok": none of the above: an informative article by a publisher, an institution or an independent author.

Where the verdict is "ok", also say in "gives" what the article gives its reader: ONE plain sentence of at most 30 words that a newsletter could print under the article's title. It begins with "This article" and says what the article covers, as the page itself has it, also where that is a little different from the angle above. It promises nothing for the reader's health, gives no advice of its own, and names no price and no business. For every other verdict "gives" is an empty text.

Output STRICT JSON only (no markdown fences, no commentary), in exactly this shape:
{"verdict": "ok" | "practice" | "shop" | "critical" | "not_article", "why": "one short sentence", "gives": "one sentence, or empty"}`

/**
 * Said to the check about a page on a site the owner chose himself (teaser-sites.ts: ALIGNED_SITES): such a site
 * may be run by a practitioner and may sell supplements, and that is known. The page itself is still judged.
 * Veit, 2026-12-19: "A buying guide would be fine, but a product page of a single supplement, for example, would
 * not be."
 * 2026-12-28: an article on such a site that sells the site's own supplements in its own text is not wanted
 * either (a client's assistant found one under a teaser). The check also reads the ARTICLE now: on these sites
 * the first few thousand characters of a page are the shop's menu (articlePart).
 */
export const APPROVED_SITE_NOTE = `
NOTE: this site is on the business's own list of approved sources. Do not answer "practice" or "shop" because of who runs the site or what else it sells. Judge this page alone: a page that presents or sells one single product (one supplement, one device) and a store page are still "shop"; a buying guide or roundup that compares several products is an article, and an article is an article. An article that goes on to recommend the site's OWN products to the reader by name (its own supplements, its own collection, with a link, a price or a call to buy) is "shop" as well: the menu and the shop links around the article do not count, what the article's own text tells the reader to buy does.`

export type SourceVerdict = 'ok' | 'practice' | 'shop' | 'critical' | 'not_article'
const VERDICTS: SourceVerdict[] = ['ok', 'practice', 'shop', 'critical', 'not_article']

/**
 * How many candidate pages are fetched and read for one teaser before it is given up. Read over the 160 pages
 * production's teasers linked to (2026-12-18), about half were fit; six tries leave a teaser without a page in
 * roughly one case in fifty.
 */
export const MAX_SOURCE_TRIES = 6

/**
 * A web address that says outright that it is a practice of the client's own kind ("chirovb.com",
 * "formchiropractickc.com"): not worth a fetch. Deliberately narrow; everything else is for the check to read.
 * Pure.
 */
export function addressIsAPractice(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return /chiro/.test(host)
  } catch {
    return false
  }
}

/** What the check answered; anything unreadable counts as not fit. Pure. */
export function readVerdict(data: unknown): { verdict: SourceVerdict; why: string; gives: string } | null {
  const v = (data as { verdict?: unknown; why?: unknown } | null)?.verdict
  if (typeof v !== 'string' || !VERDICTS.includes(v as SourceVerdict)) return null
  const why = (data as { why?: unknown }).why
  return { verdict: v as SourceVerdict, why: typeof why === 'string' ? why.trim().slice(0, 240) : '', gives: v === 'ok' ? readGives((data as { gives?: unknown }).gives) : '' }
}

/**
 * The one sentence on what the article gives its reader (Veit, 2026-12-23: a page that is only loosely about the
 * angle is still linked, so the teaser must promise what the PAGE holds). It is shown to the teaser writer and
 * printed as it is in the fallback teaser (teaser-check.ts), so anything that is not one plain sentence is dropped:
 * no markup, no line breaks, no price, at most 45 words. Pure.
 */
export function readGives(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const s = raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  if (!s || s.split(' ').length > 45 || /[$€£]\s?\d|\bfree\b/i.test(s)) return ''
  return /[.!?]$/.test(s) ? s : `${s}.`
}

/** The check is on: its prompt row exists and is active. */
export async function teaserSourceCheckOn(): Promise<boolean> {
  const row = await resolvePromptByKey(TEASER_SOURCE_CHECK_KEY, {}).catch(() => null)
  return !!row?.isActive
}

/** How much of the page the check reads. */
const CHECK_CHARS = 4500

/**
 * The page from where its article begins. Many pages open with the site's menu, and on a site with a shop that
 * menu alone fills what the check is shown. Where the page's title stands in the text again (the article's own
 * heading), the text is taken from there; otherwise the page as it is. Pure.
 */
export function articlePart(extract: string, title: string | null | undefined): string {
  const head = String(title ?? '').split(/\s+[|–—-]\s+/)[0].trim().toLowerCase().slice(0, 40)
  if (head.length < 12) return extract
  const at = extract.toLowerCase().indexOf(head)
  return at > 200 ? extract.slice(at) : extract
}

export interface TeaserCandidate {
  url: string
  title: string | null
  extract: string
  bullet: string
  industry: string
  /** The page is on a site the owner named as a source himself. */
  approvedSite?: boolean
}

/**
 * Read one candidate page. Never throws: a check that cannot be run has cleared nothing, so the page counts as
 * not fit and the next candidate gets its turn.
 */
export async function checkTeaserSource(c: TeaserCandidate): Promise<{ ok: boolean; verdict: SourceVerdict | 'unchecked'; why: string; gives?: string }> {
  try {
    const { data } = await runNewsletterJsonPrompt(TEASER_SOURCE_CHECK_KEY, {
      industry: c.industry || 'health and wellness',
      bulletPoint: c.bullet,
      url: c.url,
      siteNote: c.approvedSite ? APPROVED_SITE_NOTE : '',
      title: c.title ?? '(none)',
      extract: articlePart(c.extract, c.title).slice(0, CHECK_CHARS),
    })
    const read = readVerdict(data)
    if (!read) return { ok: false, verdict: 'unchecked', why: 'the check gave no verdict' }
    return { ok: read.verdict === 'ok', verdict: read.verdict, why: read.why, ...(read.gives ? { gives: read.gives } : {}) }
  } catch (err) {
    logger.warn({ err, url: c.url }, '[newsletter/teaser-source] the source check could not be run')
    return { ok: false, verdict: 'unchecked', why: 'the check could not be run' }
  }
}
