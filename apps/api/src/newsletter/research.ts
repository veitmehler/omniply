/**
 * Shared per-topic research for the newsletter pipeline (Phase 1b).
 *
 * `ensureTopicResearch(topicId)` computes the SHARED layer — video + recipe +
 * teaser source URLs/extracts — once per (calendar, topic) and writes it to
 * NewsletterTopic.research. It's idempotent (skips when researchStatus is already
 * 'complete') and fault-tolerant (each sub-researcher can fail to absent without
 * aborting the others; status is complete | partial | failed).
 *
 * The per-customer VOICED content (Phase 1c) reads this research and never
 * re-does it, so it's cheap across many customers on the same calendar.
 */
import type { NewsletterCalendar, NewsletterTopic } from '@prisma/client'
import { Prisma } from '@prisma/client'
import {
  prisma,
  downloadImageFromUrl,
  generateWithFalAI,
  uploadBufferWithKey,
  deleteOldVersions,
  brandSettingsForUser,
} from '@omniply/shared'
import { getSystemApiKey } from '../lib/system-keys'
import { cleanTextOutput } from '../article-pipeline/output-cleaner'
import { logger } from '../lib/logger'
import { dropReason } from './dropped'
import { runNewsletterPrompt, runNewsletterWriterJson } from './llm'
import {
  isOxylabsConfigured,
  googleSearch,
  youtubeSearch,
  scrapeUrl,
  urlStatus,
} from './oxylabs'
import { decodeEntities } from './render'
import { overlayPlayButton, overlayTitleBanner, vtoken } from './image-overlay'
import { specializationLabel } from './calendar-routing'
import { MAX_SOURCE_TRIES, addressIsAPractice, checkTeaserSource, teaserSourceCheckOn } from './teaser-source'
import { onAlignedSite, sourceOf, trustedCandidates, trustedSitesOn } from './teaser-sites'
import { CATALOG_TEASERS_PER_ISSUE, catalogCandidates, catalogOn, noteCatalogUse } from './teaser-catalog'
import { looserWordings, rewordOn } from './teaser-reword'
import { recipeFromPool } from './recipe-pool'
import { RECIPE_RESEARCHER_KEY, RECIPE_WRITER_SYSTEM_KEY, RECIPE_WRITER_USER_KEY, checkRecipe, recipeCheckOn, recipeErrorsInWords, recipeNotes, type RecipeError, type RecipeText } from './recipe'
import { FAL_IMAGE_MODEL } from '../lib/media-costs'
import { runInCostScope, withCostPart } from '../lib/cost-scope'

const NL_IMAGE_SIZE = 'landscape_16_9'

const NL_IMAGE_MODEL = FAL_IMAGE_MODEL
const SOCIAL_DOMAINS = [
  'youtube.com',
  'youtu.be',
  'facebook.com',
  'instagram.com',
  'medium.com',
  'linkedin.com',
  'twitter.com',
  'x.com',
  'tiktok.com',
  'pinterest.com',
  'reddit.com',
  'snapchat.com',
  'whatsapp.com',
]

// ── Research result shape (stored as NewsletterTopic.research JSON) ────────────

export interface VideoResearch {
  url: string | null
  title: string | null
  thumbnailUrl: string | null
  s3Url: string | null
  manual: boolean // true when no video was found — a human supplies one later
}

export interface RecipeResearch {
  /** Set where the recipe comes from the prepared set (recipe-pool.ts): its id there. */
  poolId?: string
  title: string | null
  intro: string
  ingredients: string
  instructions: string
  imageUrl: string | null
}

export interface TeaserSource {
  /** Where the page was found: the article catalog of the owner's sites, the list of trusted sites, or the open search. */
  from?: 'catalog' | 'list' | 'search'
  /** Set where no article was found for the angle itself: the looser wording the page was found with (teaser-reword.ts). */
  askedAs?: string
  bullet: string
  url: string
  extract: string
  headline: string | null // the source article's real title (og:title/<title>/<h1>)
  image: string | null // the source's og:image (for the cover tile), if any
  /** One plain sentence on what the article gives its reader, from the page check (teaser-source.ts). Pages checked before 2026-12-23 have none. */
  gives?: string
}

export interface TopicResearch {
  video?: VideoResearch
  recipe?: RecipeResearch
  recipe2?: RecipeResearch
  teaserSources?: TeaserSource[]
  /** Why a part of the research is missing, by part (recipe, recipe2, video, teaserSources). Kept so a newsletter that lacks the part can say why. */
  problems?: Record<string, string>
}

/**
 * Minimal industry/specialization context the research/writer steps need — a
 * real NewsletterCalendar row for admin-curated topics, or one synthesized from
 * the account's own BrandSettings for account-scoped override topics (which
 * have no calendar at all). Any `NewsletterCalendar` already satisfies this.
 */
export interface TopicVoiceContext {
  industry: string
  specializationKey: string | null
}

/** Resolve the industry/specialization context for a topic, calendar-routed or account-scoped. */
export async function topicVoiceContext(
  topic: NewsletterTopic & { calendar: NewsletterCalendar | null },
): Promise<TopicVoiceContext> {
  if (topic.calendar) return { industry: topic.calendar.industry, specializationKey: topic.calendar.specializationKey }
  if (!topic.accountId) return { industry: '', specializationKey: null }
  const account = await prisma.account.findUnique({ where: { id: topic.accountId }, select: { ownerUserId: true } })
  const brand = account?.ownerUserId ? await brandSettingsForUser(account.ownerUserId) : null
  return { industry: brand?.industry ?? '', specializationKey: brand?.primarySpecialization ?? null }
}

// ── Video ─────────────────────────────────────────────────────────────────────

interface OEmbed {
  title?: string
  thumbnail_url?: string
}

async function fetchYouTubeOEmbed(videoUrl: string): Promise<OEmbed | null> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`,
      { signal: controller.signal },
    )
    clearTimeout(timer)
    if (!res.ok) return null
    return (await res.json()) as OEmbed
  } catch {
    return null
  }
}

async function thumbnailToS3(topicId: string, thumbnailUrl: string | null): Promise<string | null> {
  if (!thumbnailUrl) return null
  // Composite a play button over the thumbnail so it reads as a video.
  const withPlay = await overlayPlayButton(thumbnailUrl, `${topicId}/video-thumb`)
  if (withPlay) return withPlay
  // Fallback: store the plain thumbnail if the overlay step failed.
  try {
    const buf = await downloadImageFromUrl(thumbnailUrl)
    const base = `newsletter/${topicId}/video-thumb-`
    const key = `${base}${vtoken()}.jpg`
    const { url } = await uploadBufferWithKey(key, buf, 'image/jpeg')
    await deleteOldVersions(base, key)
    return url
  } catch (err) {
    logger.warn({ topicId, err }, '[newsletter/research] thumbnail S3 upload failed (non-fatal)')
    return null
  }
}

export async function researchVideo(
  topic: NewsletterTopic,
  voice: TopicVoiceContext,
): Promise<VideoResearch> {
  // Explicit override → use it directly; oEmbed only enriches title/thumbnail.
  if (topic.videoUrl) {
    const oe = await fetchYouTubeOEmbed(topic.videoUrl)
    const s3Url = await thumbnailToS3(topic.id, oe?.thumbnail_url ?? null)
    return {
      url: topic.videoUrl,
      title: oe?.title ?? null,
      thumbnailUrl: oe?.thumbnail_url ?? null,
      s3Url,
      manual: false,
    }
  }

  if (!(await isOxylabsConfigured())) {
    return { url: null, title: null, thumbnailUrl: null, s3Url: null, manual: true }
  }

  // Phase 1: AI-generated query. Phase 2: raw topic title.
  const spec = await specializationLabel(voice.specializationKey)
  let hit = null
  try {
    const { content } = await runNewsletterPrompt('nl_youtube_query', {
      topic: topic.topic,
      industry: voice.industry,
      specialization: spec,
      who: spec,
    })
    const query = cleanTextOutput(content)
    if (query) hit = await youtubeSearch(query)
  } catch (err) {
    logger.warn({ topicId: topic.id, err }, '[newsletter/research] youtube AI-query phase failed')
  }
  if (!hit) {
    try {
      hit = await youtubeSearch(topic.topic)
    } catch (err) {
      logger.warn({ topicId: topic.id, err }, '[newsletter/research] youtube raw-topic phase failed')
    }
  }

  if (!hit) {
    return { url: null, title: null, thumbnailUrl: null, s3Url: null, manual: true }
  }

  // Enrich the search hit the same way as an explicit override: oEmbed for a
  // clean title, deterministic ytimg thumbnail (fallback to oEmbed's).
  const oe = await fetchYouTubeOEmbed(hit.url)
  const thumb = hit.thumbnailUrl ?? oe?.thumbnail_url ?? null
  const s3Url = await thumbnailToS3(topic.id, thumb)
  return { url: hit.url, title: (oe?.title ?? hit.title) ? decodeEntities(oe?.title ?? hit.title ?? '') : null, thumbnailUrl: thumb, s3Url, manual: false }
}

/** "Find another" (review UX): next search hit not in `excludeUrls`. */
export async function findAlternateVideo(
  topicId: string,
  excludeUrls: string[],
): Promise<VideoResearch | null> {
  const topic = await prisma.newsletterTopic.findUnique({ where: { id: topicId }, include: { calendar: true } })
  if (!topic) return null
  const excludeIds = excludeUrls
    .map((u) => /(?:v=|youtu\.be\/)([\w-]{11})/.exec(u)?.[1])
    .filter((x): x is string => !!x)
  const hit = await youtubeSearch(topic.topic, excludeIds)
  if (!hit) return null
  const oe = await fetchYouTubeOEmbed(hit.url)
  const thumb = hit.thumbnailUrl ?? oe?.thumbnail_url ?? null
  const s3Url = await thumbnailToS3(topic.id, thumb)
  return { url: hit.url, title: oe?.title ? decodeEntities(oe.title) : null, thumbnailUrl: thumb, s3Url, manual: false }
}

/** "Use my link" (review UX): explicit URL → enriched VideoResearch. */
export async function explicitVideo(topicId: string, url: string): Promise<VideoResearch> {
  const oe = await fetchYouTubeOEmbed(url)
  const s3Url = await thumbnailToS3(topicId, oe?.thumbnail_url ?? null)
  return {
    url,
    title: oe?.title ? decodeEntities(oe.title) : null,
    thumbnailUrl: oe?.thumbnail_url ?? null,
    s3Url,
    manual: false,
  }
}

// ── Recipe ──────────────────────────────────────────────────────────────────

function firstH2(html: string): string | null {
  const m = html.match(/<h2[^>]*>(.*?)<\/h2>/is)
  if (!m) return null
  return m[1].replace(/<[^>]+>/g, '').trim() || null
}

/**
 * Research, write and check one recipe (shared, neutral voice), without its picture. Throws where the recipe
 * fails its check in two versions or the check cannot be run: the caller leaves the recipe out and notes why.
 */
export async function writeRecipe(
  hint: string,
  voice: TopicVoiceContext,
  priorTitles: string[],
  log: Record<string, unknown> = {},
): Promise<RecipeText & { attempts: number; turnedDown?: RecipeError[] }> {
  // 1. Grounded research: one plain, well-tested version and where the dish goes wrong (recipe.ts).
  const { content: research } = await runNewsletterPrompt(RECIPE_RESEARCHER_KEY, { recipeHint: hint }, { useSearch: true })

  // 2. Write (two-key system/user split). Shared content → neutral voice.
  const who = await specializationLabel(voice.specializationKey)
  const write = async (notes: string): Promise<RecipeText> => {
    const { data } = await runNewsletterWriterJson<{
      recipe_intro?: string
      recipe_ingredients?: string
      recipe_instructions?: string
    }>(RECIPE_WRITER_SYSTEM_KEY, RECIPE_WRITER_USER_KEY, {
      recipeHint: hint,
      recipeResearch: research,
      previousRecipeTitles: priorTitles.join('\n'),
      industry: voice.industry,
      specialization: who,
      who,
      writingStyle: '',
      checkNotes: notes,
    })
    const intro = data.recipe_intro ?? ''
    return { title: firstH2(intro), intro, ingredients: data.recipe_ingredients ?? '', instructions: data.recipe_instructions ?? '' }
  }
  const first = await write('')

  // 3. The test cook (recipe.ts): a recipe that fails is written once more with the errors named; one that fails
  // twice is not printed, and the topic's research says why. On only where the check's prompt row exists.
  if (!(await recipeCheckOn())) return { ...first, attempts: 1 }
  const ctx = { recipeHint: hint, industry: voice.industry, who }
  const one = await checkRecipe(first, ctx)
  // A check that could not be run has cleared nothing.
  if (!one.errors.length && one.problem) throw new Error(one.problem)
  if (!one.errors.length) return { ...first, attempts: 1 }
  logger.warn({ ...log, errors: one.errors }, '[newsletter/research] recipe turned down by its check: writing again')
  const second = await write(recipeNotes(one.errors))
  const two = await checkRecipe(second, ctx)
  if (two.errors.length) throw new Error(`the recipe did not pass its check in two versions: ${recipeErrorsInWords(two.errors)}`)
  if (two.problem) throw new Error(two.problem)
  return { ...second, attempts: 2, turnedDown: one.errors }
}

/**
 * Research + write one recipe (shared, neutral voice), with its picture. `slot` namespaces the S3
 * image key so recipe and recipe2 don't collide. Used for both CSV recipe columns.
 */
export async function researchOneRecipe(
  hint: string,
  voice: TopicVoiceContext,
  priorTitles: string[],
  topicId: string,
  slot: 'recipe' | 'recipe2',
): Promise<RecipeResearch | null> {
  if (!hint) return null
  const { title, intro, ingredients, instructions } = await writeRecipe(hint, voice, priorTitles, { topicId, slot })

  // 3. Image (16:9, non-fatal) — overlay the recipe name as a navy banner.
  let imageUrl: string | null = null
  try {
    const { content: imgPrompt } = await runNewsletterPrompt('nl_recipe_image_prompt', {
      recipeContent: `${intro}\n${ingredients}`,
    })
    const falKey = await getSystemApiKey('fal-ai')
    if (falKey && imgPrompt.trim()) {
      const buf = await generateWithFalAI(falKey, cleanTextOutput(imgPrompt), NL_IMAGE_MODEL, NL_IMAGE_SIZE)
      const dataUri = `data:image/jpeg;base64,${buf.toString('base64')}`
      // Composite the recipe name onto the image; fall back to the plain upload.
      imageUrl = title ? await overlayTitleBanner(dataUri, title, `${topicId}/${slot}`) : null
      if (!imageUrl) {
        const base = `newsletter/${topicId}/${slot}-`
        const key = `${base}${vtoken()}.jpg`
        const { url } = await uploadBufferWithKey(key, buf, 'image/jpeg')
        await deleteOldVersions(base, key)
        imageUrl = url
      }
    }
  } catch (err) {
    logger.warn({ topicId, slot, err }, '[newsletter/research] recipe image failed (non-fatal)')
  }

  return { title, intro, ingredients, instructions, imageUrl }
}

// ── Teaser sources ────────────────────────────────────────────────────────────

function isUsableUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    if (!host.endsWith('.com')) return false
    return !SOCIAL_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))
  } catch {
    return false
  }
}

/** Extract the source article's real headline (og:title → <title> → first <h1>) + og:image. */
export function extractMeta(html: string): { headline: string | null; image: string | null } {
  if (!html) return { headline: null, image: null }
  const meta = (prop: string): string | null => {
    const re = new RegExp(
      `<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']+)["']`,
      'i',
    )
    const m = html.match(re) ?? html.match(
      new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${prop}["']`, 'i'),
    )
    return m ? m[1].trim() : null
  }
  const clean = (s: string | null) =>
    s ? s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim() || null : null

  const ogTitle = clean(meta('og:title'))
  const titleTag = clean((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]) ?? null)
  const h1 = clean((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]) ?? null)
  const image = meta('og:image')
  return { headline: cleanHeadline(ogTitle || titleTag || h1), image: image || null }
}

/**
 * Strip a source page's site-branding suffix from a headline:
 * "Title | Site Name" / "Title - Brand" / "Title – Brand" → "Title".
 * Conservative: only drops a pipe tail, or a dash tail of ≤5 words.
 */
export function cleanHeadline(s: string | null): string | null {
  if (!s) return s
  let out = s.trim()
  const pipe = out.lastIndexOf(' | ')
  if (pipe > 0) out = out.slice(0, pipe).trim()
  out = out.replace(/\s+[–—-]\s+[^–—-]{1,40}$/, (tail) => {
    const words = tail.replace(/^\s+[–—-]\s+/, '').trim().split(/\s+/)
    return words.length <= 5 ? '' : tail
  })
  return out.trim() || s
}

/**
 * Pull readable text from h1/h2/h3/p/li into a normalized block (capped).
 *
 * Script, style and similar blocks are taken out first, and a tag must be exactly one of the five: the pattern
 * used to read "<link ...>" as a list item and "<path>" as a paragraph, and then swallowed everything up to the
 * next closing tag, scripts included. About 27 of the 160 teaser pages production held on 2026-12-18 had raw code
 * as their text, and their teasers were written from it.
 */
export function extractReadable(html: string): string {
  if (!html) return ''
  const blocks: string[] = []
  const clean = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
  const re = /<(h1|h2|h3|p|li)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(clean)) !== null) {
    const tag = m[1].toLowerCase()
    const text = m[2]
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!text) continue
    if (tag === 'h1') blocks.push(`# Article Title: ${text}`)
    else if (tag === 'h2') blocks.push(`## ${text}`)
    else if (tag === 'h3') blocks.push(`### ${text}`)
    else if (tag === 'li') blocks.push(`- ${text}`)
    else blocks.push(text)
    if (blocks.join('\n').length > 8000) break
  }
  return blocks.join('\n').slice(0, 8000)
}

/**
 * Read one candidate page and have the check judge it; null where it cannot be read or is not fit. `ownSite` tells
 * the check that the page is on a site the owner chose himself (teaser-source.ts: APPROVED_SITE_NOTE).
 */
async function fitTeaserPage(url: string, bullet: string, voice: TopicVoiceContext, ownSite: boolean): Promise<TeaserSource | null> {
  let html = ''
  try {
    html = (await scrapeUrl(url)).html
  } catch (err) {
    logger.warn({ bullet, url, err }, '[newsletter/research] teaser page could not be fetched: trying the next one')
    return null
  }
  const extract = extractReadable(html)
  if (!extract) return null
  const { headline, image } = extractMeta(html)
  const title = headline ? decodeEntities(headline) : headline
  const fit = await checkTeaserSource({ url, title, extract: decodeEntities(extract), bullet, industry: voice.industry, approvedSite: ownSite })
  if (!fit.ok) {
    logger.info({ bullet, url, verdict: fit.verdict, why: fit.why }, '[newsletter/research] teaser page turned down: trying the next one')
    return null
  }
  return { bullet, url, extract: decodeEntities(extract), headline: title, image, ...(fit.gives ? { gives: fit.gives } : {}) }
}

/**
 * The article for one angle from the catalog of the owner's own sites (teaser-catalog.ts): the catalog's picks are
 * read in order and the first page the check finds fit is taken. Null where the catalog has nothing fit.
 */
async function teaserFromCatalog(bullet: string, voice: TopicVoiceContext, usedHosts: Set<string>): Promise<TeaserSource | null> {
  for (const url of await catalogCandidates(bullet, voice.industry, usedHosts)) {
    const page = await fitTeaserPage(url, bullet, voice, true)
    if (page) {
      await noteCatalogUse(url)
      return { ...page, from: 'catalog' }
    }
  }
  return null
}

/**
 * The article for one angle from the list of trusted sites (teaser-sites.ts): the search runs inside the list, the
 * candidates are read in order (a source this issue has not used yet first), and the first page the check finds
 * fit is taken. Null where the list has nothing fit for this angle; the open search then takes over.
 */
async function teaserFromTrustedSites(bullet: string, voice: TopicVoiceContext, usedHosts: Set<string>): Promise<TeaserSource | null> {
  for (const url of await trustedCandidates(bullet, usedHosts, (query) => googleSearch(query))) {
    const page = await fitTeaserPage(url, bullet, voice, onAlignedSite(url))
    if (page) return { ...page, from: 'list' }
  }
  return null
}

async function researchOneTeaser(
  bullet: string,
  voice: TopicVoiceContext,
  /** The sources this issue's other teasers link to: none of them is linked to a second time. */
  usedHosts: Set<string> = new Set(),
  /** false once the issue has as many teasers from the catalog as it may. */
  mayUseCatalog = true,
): Promise<TeaserSource | null> {
  // First the catalog of the owner's own sites (Veit, 2026-12-19): no web search, the article is picked for the
  // angle from everything those sites have published.
  if (mayUseCatalog && (await teaserSourceCheckOn()) && (await catalogOn())) {
    try {
      const own = await teaserFromCatalog(bullet, voice, usedHosts)
      if (own) return own
    } catch (err) {
      logger.warn({ bullet, err }, '[newsletter/research] the article catalog failed: searching instead')
    }
  }
  // Then inside the list of trusted sites; the open search below is the fallback for the rare angle the list has
  // nothing on. Both need the page check, so they are on only where the check is.
  if (trustedSitesOn() && (await teaserSourceCheckOn())) {
    try {
      const listed = await teaserFromTrustedSites(bullet, voice, usedHosts)
      if (listed) return listed
      logger.info({ bullet }, '[newsletter/research] no fit page on the trusted sites: open search')
    } catch (err) {
      logger.warn({ bullet, err }, '[newsletter/research] the search on the trusted sites failed: open search')
    }
  }
  let urls = await googleSearch(bullet)
  urls = urls.filter(isUsableUrl)
  if (urls.length === 0) return null

  // Validate via the proxy, require HTTP 200, collect up to 10 (cap attempts).
  const valid: string[] = []
  for (const u of urls.slice(0, 12)) {
    if (valid.length >= 10) break
    if ((await urlStatus(u)) === 200) valid.push(u)
  }
  if (valid.length === 0) return null

  // A practice of the client's own kind is a competitor: its pages are not offered to the selector at all. Neither
  // are the pages of a website this issue links to already (Veit, 2026-12-19: "only one per website").
  const offered = valid.filter((u) => !addressIsAPractice(u) && !usedHosts.has(sourceOf(u)))
  if (offered.length === 0) return null
  valid.length = 0
  valid.push(...offered)

  // Pick the best URL (fallback to the first valid one).
  let chosen = valid[0]
  try {
    const { content } = await runNewsletterPrompt('nl_teaser_url_selector', {
      bulletPoint: bullet,
      urlCount: String(valid.length),
      urls: valid.join('\n'),
      who: await specializationLabel(voice.specializationKey),
    })
    const picked = cleanTextOutput(content).trim()
    if (valid.includes(picked)) chosen = picked
  } catch (err) {
    logger.warn({ bullet, err }, '[newsletter/research] teaser URL selector failed — using first valid')
  }

  // The page that was picked is READ before it is used (teaser-source.ts): another practice's site, a shop, a
  // page critical of the profession and a page that is no article are turned down, and the next candidate gets
  // its turn. Without the check's prompt row the first readable page is taken, as before.
  const checked = await teaserSourceCheckOn()
  const inOrder = [chosen, ...valid.filter((u) => u !== chosen)].slice(0, MAX_SOURCE_TRIES)
  for (const url of inOrder) {
    let html = ''
    try {
      html = (await scrapeUrl(url)).html
    } catch (err) {
      logger.warn({ bullet, url, err }, '[newsletter/research] teaser page could not be fetched: trying the next one')
      continue
    }
    const extract = extractReadable(html)
    if (!extract) {
      if (!checked) return null
      continue
    }
    const { headline, image } = extractMeta(html)
    const title = headline ? decodeEntities(headline) : headline
    if (checked) {
      const fit = await checkTeaserSource({ url, title, extract: decodeEntities(extract), bullet, industry: voice.industry })
      if (!fit.ok) {
        logger.info({ bullet, url, verdict: fit.verdict, why: fit.why }, '[newsletter/research] teaser page turned down: trying the next one')
        continue
      }
    }
    return { bullet, url, extract: decodeEntities(extract), headline: title, image, from: 'search' }
  }
  return null
}

export async function researchTeaserSources(
  topic: NewsletterTopic,
  voice: TopicVoiceContext,
  /** Pages the issue links to already (when only some of its teasers are looked up): their websites are not used again. */
  alreadyLinked: string[] = [],
): Promise<TeaserSource[]> {
  if (!(await isOxylabsConfigured())) return []
  const bullets = [topic.bullet1, topic.bullet2, topic.bullet3].filter(Boolean)
  const out: TeaserSource[] = []
  const usedHosts = new Set<string>(alreadyLinked.map((u) => sourceOf(u)).filter(Boolean))
  let fromCatalog = 0
  for (const bullet of bullets) {
    try {
      let ts = await researchOneTeaser(bullet, voice, usedHosts, fromCatalog < CATALOG_TEASERS_PER_ISSUE)
      // Nothing for the angle as the calendar words it: a couple of looser wordings get a try (Veit, 2026-12-19),
      // so that an issue is not left with two teasers because one angle is too narrow for any article.
      if (!ts && (await rewordOn())) {
        for (const asked of await looserWordings(bullet, voice.industry)) {
          const loose = await researchOneTeaser(asked, voice, usedHosts, fromCatalog < CATALOG_TEASERS_PER_ISSUE)
          if (loose) {
            logger.info({ topicId: topic.id, bullet, asked, url: loose.url }, '[newsletter/research] teaser page found with a looser wording of the angle')
            ts = { ...loose, bullet, askedAs: asked }
            break
          }
        }
      }
      if (ts) {
        out.push(ts)
        usedHosts.add(sourceOf(ts.url))
        if (ts.from === 'catalog') fromCatalog++
      }
    } catch (err) {
      logger.warn({ topicId: topic.id, bullet, err }, '[newsletter/research] teaser source failed')
    }
  }
  return out
}

// ── Orchestrator ──────────────────────────────────────────────────────────────

async function priorRecipeTitles(calendarId: string | null, excludeTopicId: string): Promise<string[]> {
  if (!calendarId) return [] // account-scoped override topic — no shared calendar to dedupe against
  const rows = await prisma.newsletterTopic.findMany({
    where: { calendarId, id: { not: excludeTopicId }, research: { not: Prisma.JsonNull } },
    select: { research: true },
    take: 100,
  })
  const titles: string[] = []
  for (const r of rows) {
    const research = r.research as TopicResearch | null
    if (research?.recipe?.title) titles.push(research.recipe.title)
    if (research?.recipe2?.title) titles.push(research.recipe2.title)
  }
  return titles
}

export interface ResearchOutcome {
  status: 'complete' | 'partial' | 'failed'
  research: TopicResearch
}

/**
 * The shared research of one calendar topic. Its paid calls are counted for the TOPIC, not for the issue that
 * happened to ask first (lib/cost-scope.ts): every issue written from the topic rests on the same video, recipe
 * and teaser pages, so an issue's cost sheet shows this research as its own line with the issue's share.
 */
export async function ensureTopicResearch(topicId: string): Promise<ResearchOutcome> {
  return runInCostScope({ kind: 'newsletter-topic', refId: topicId }, () => researchTopic(topicId))
}

async function researchTopic(topicId: string): Promise<ResearchOutcome> {
  const topic = await prisma.newsletterTopic.findUnique({
    where: { id: topicId },
    include: { calendar: true },
  })
  if (!topic) throw new Error(`NewsletterTopic ${topicId} not found`)

  if (topic.researchStatus === 'complete') {
    return { status: 'complete', research: (topic.research as TopicResearch) ?? {} }
  }

  const voice = await topicVoiceContext(topic)
  const research: TopicResearch = {}
  const problems: Record<string, string> = {}

  // Video (always attempted).
  try {
    research.video = await withCostPart('video', () => researchVideo(topic, voice))
  } catch (err) {
    logger.warn({ topicId, err }, '[newsletter/research] video research threw')
    problems.video = dropReason(err)
  }

  // Recipes (each only when its column is populated). A recipe comes from the prepared set where the set has one
  // for this calendar and season (recipe-pool.ts: no search, no writer, cannot fail); otherwise it is written.
  const priors = topic.recipe || topic.recipe2 ? await priorRecipeTitles(topic.calendarId, topic.id) : []
  const takenFromPool = new Set<string>()
  const prepared = async (idea: string): Promise<RecipeResearch | null> => {
    try {
      const r = await recipeFromPool(topic, idea, takenFromPool)
      return r ? { poolId: r.id, title: r.title, intro: r.intro, ingredients: r.ingredients, instructions: r.instructions, imageUrl: r.imageUrl } : null
    } catch (err) {
      logger.warn({ topicId, err }, '[newsletter/research] the prepared recipe set could not be read: writing a recipe instead')
      return null
    }
  }
  if (topic.recipe) {
    try {
      const idea = topic.recipe
      const recipe = (await prepared(idea)) ?? (await withCostPart('recipe', () => researchOneRecipe(idea, voice, priors, topic.id, 'recipe')))
      if (recipe) {
        research.recipe = recipe
        if (recipe.title) priors.push(recipe.title)
      }
    } catch (err) {
      logger.warn({ topicId, err }, '[newsletter/research] recipe research threw')
      problems.recipe = dropReason(err)
    }
  }
  if (topic.recipe2) {
    try {
      const idea2 = topic.recipe2
      const recipe2 = (await prepared(idea2)) ?? (await withCostPart('recipe', () => researchOneRecipe(idea2, voice, priors, topic.id, 'recipe2')))
      if (recipe2) research.recipe2 = recipe2
    } catch (err) {
      logger.warn({ topicId, err }, '[newsletter/research] recipe2 research threw')
      problems.recipe2 = dropReason(err)
    }
  }

  // Teaser sources (one per bullet).
  try {
    research.teaserSources = await withCostPart('teaser pages', () => researchTeaserSources(topic, voice))
  } catch (err) {
    logger.warn({ topicId, err }, '[newsletter/research] teaser research threw')
    problems.teaserSources = dropReason(err)
  }

  // Completeness: a found-or-manual video, recipes iff required, all 3 teasers.
  const videoOk = !!research.video && (!!research.video.url || research.video.manual)
  const recipeOk = (!topic.recipe || !!research.recipe) && (!topic.recipe2 || !!research.recipe2)
  const teaserOk = (research.teaserSources?.length ?? 0) >= 3
  const anything =
    !!research.video || !!research.recipe || !!research.recipe2 || (research.teaserSources?.length ?? 0) > 0

  const status: ResearchOutcome['status'] =
    videoOk && recipeOk && teaserOk ? 'complete' : anything ? 'partial' : 'failed'
  if (Object.keys(problems).length) research.problems = problems

  await prisma.newsletterTopic.update({
    where: { id: topicId },
    data: { research: research as unknown as Prisma.InputJsonValue, researchStatus: status },
  })

  logger.info({ topicId, status }, '[newsletter/research] topic research written')
  return { status, research }
}
