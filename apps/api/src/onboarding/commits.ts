/**
 * Real commit bodies for the onboarding steps (onboarding plan Phases 4–7).
 * Kept out of flow.ts so the step machine stays readable.
 */
import { relativeLuminance, darkenHex, lightenHex } from '../article-pipeline/enrichment/diagram-theme'
import { pickBrandLogoForBackground } from '../newsletter/logo-process'
import { prisma, encrypt, ghlSettingsForUser, brandSettingsForUser } from '@omniply/shared'
import { logger } from '../lib/logger'
import { wpAuthForUser, getWpTaxonomyState, createWpCategories, seedWpTagsIfNone } from '../lib/wp-taxonomy'
import { getBoss, QUEUES } from '../queues/index'
import { getSystemApiKey } from '../lib/system-keys'
import { generateDiagramStyleGuideFromWebsite } from './diagram-style-gen'
import { generateArticleDisclaimer } from './article-disclaimer'
import { getGhlCredentials } from '../lib/ghl/settings'
import { listGhlAccounts } from '../lib/ghl/client'
import { assertSafeWpUrl } from '../lib/ssrf'
import { processLogo } from '../newsletter/logo-process'
import {
  generateWritingStyle,
  generateOfferDrafts,
  buildTemplatePreviewHtml,
  type BrandProfileDraft,
  type OfferDraft,
} from './synthesis'
import { effectiveHemisphere } from '../newsletter/calendar-routing'
import type { SemanticPalette } from './site-analysis'
import { accentFromHeader, nlLabelColorFor } from './palette-compose'
import type { StepContext } from './flow'

async function brandUpsert(userId: string, data: Record<string, unknown>): Promise<void> {
  await prisma.brandSettings.upsert({
    where: { userId },
    create: { userId, ...data },
    update: data,
  })
}

async function settingsUpsert(userId: string, data: Record<string, unknown>): Promise<void> {
  await prisma.settings.upsert({
    where: { userId },
    create: { userId, theme: 'light', sidebarState: 'open', ...data },
    update: data,
  })
}

/** business_confirm: persist identity basics; (re)start the crawl on a corrected URL. */
export async function commitBusinessConfirm(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as Record<string, string> & { confirmed?: boolean }
  const prefill = (ctx.stepData.ghlPrefill as Record<string, string>) ?? {}
  const merged = { ...prefill, ...a }
  if (!merged.organizationName?.trim()) return 'Business name is required'

  await brandUpsert(ctx.userId, {
    organizationName: merged.organizationName.trim(),
    geolocation: merged.address || null,
    // Settings + JSON-LD read organizationAddress; geolocation alone left the
    // "Business address" field empty (Veit, fresh-E2E Settings review).
    organizationAddress: merged.address || null,
    // Structured components (item 2): what the Settings section actually
    // edits — no more "re-enter in the new format" prompt.
    addressLine1: merged.addressLine1 || null,
    addressLocality: merged.addressCity || null,
    addressRegion: merged.addressState || null,
    postalCode: merged.addressPostal || null,
    organizationCountryCode: merged.country || null,
    defaultAuthorName: merged.contactName || null,
    // E-E-A-T author defaults derivable from the profile; LinkedIn/alumniOf
    // stay blank — we can't honestly derive personal facts, Settings is the
    // place to add them.
    defaultAuthorWebsite: merged.website || null,
    defaultAuthorJobTitle: 'Chiropractor',
    organizationWebsite: merged.website || null,
    // Phone + email ride the same GHL Business Profile prefill — leaving them
    // unmapped stranded the PDFs' call CTA and the chat KB without a number.
    organizationPhone: merged.phone || null,
    organizationEmail: merged.email || null,
    // GHL Business Profile social links (crawl-harvested ones land later at
    // brand_profile_confirm — the crawl hasn't finished when this step runs).
    ...socialRowsFrom((merged as unknown as { socials?: Record<string, string> }).socials),
  })
  if (merged.timezone) await settingsUpsert(ctx.userId, { socialTimezone: merged.timezone })

  // Friendly-name sync (Veit design 2026-10-14): the owner just confirmed the
  // patient-facing practice name. If it DIFFERS from GHL's Friendly Business
  // Name ({{location.name}} — what every snapshot SMS/email template renders),
  // the edit is the consent: push the confirmed name to the location so
  // patient messages never say "<Buyer>'s Account". Writes the location name
  // ONLY — the Legal Business Name (A2P/EIN) is never touched (and isn't even
  // reachable through this API surface). Best-effort; never blocks the step.
  const ghlFriendly = ((ctx.stepData.ghlLocationName as string | undefined) ?? '').trim()
  const confirmedName = merged.organizationName.trim()
  if (ghlFriendly && confirmedName.toLowerCase() !== ghlFriendly.toLowerCase()) {
    void (async () => {
      const { getGhlCredentials } = await import('../lib/ghl/settings')
      const creds = await getGhlCredentials(ctx.userId)
      if (!creds) return
      const res = await fetch(`https://services.leadconnectorhq.com/locations/${creds.locationId}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${creds.apiKey}`,
          Version: '2021-07-28',
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ name: confirmedName }),
      })
      if (res.ok) {
        ctx.stepData.ghlLocationName = confirmedName
        logger.info({ userId: ctx.userId, from: ghlFriendly, to: confirmedName }, '[onboarding] friendly business name synced to GHL')
      } else {
        logger.warn({ userId: ctx.userId, status: res.status }, '[onboarding] friendly-name sync failed (non-fatal)')
      }
    })().catch((err) => logger.warn({ err, userId: ctx.userId }, '[onboarding] friendly-name sync crashed (non-fatal)'))
  }

  const oldWebsite = (prefill.website ?? '').trim()
  const newWebsite = (merged.website ?? '').trim()
  ctx.stepData.ghlPrefill = merged
  if (newWebsite && (newWebsite !== oldWebsite || !ctx.stepData.crawlDone)) {
    const boss = await getBoss()
    await boss.send(
      QUEUES.ONBOARDING_CRAWL,
      { accountId: ctx.accountId, websiteUrl: newWebsite.startsWith('http') ? newWebsite : `https://${newWebsite}` },
      { singletonKey: `onboarding-crawl-${ctx.accountId}-${Date.now()}`, expireInSeconds: 15 * 60 },
    )
    ctx.stepData.crawlDone = false
  }
  return null
}

/** q_proof (fifth question): kick the synthesis job. */
export async function afterFifthQuestion(ctx: StepContext): Promise<void> {
  const boss = await getBoss()
  await boss.send(
    QUEUES.ONBOARDING_SYNTHESIS,
    { accountId: ctx.accountId },
    { singletonKey: `onboarding-synthesis-${ctx.accountId}`, expireInSeconds: 15 * 60 },
  )
}

/** Relative luminance of a #rrggbb color (0 = black, 1 = white). */
function hexLuminance(hex: string): number {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return 1
  const n = parseInt(m[1], 16)
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255
}

/**
 * Ink for the logo's DARK variant (shown on light backgrounds). Light-header
 * brands (cream sites) must not yield a light "dark" logo, so take the first
 * genuinely dark brand color, not the header color blindly.
 */
function darkInkFromPalette(p: SemanticPalette): string {
  const candidates = [p.headerBackground, p.button, p.accent].filter((c): c is string => Boolean(c))
  return candidates.find((c) => hexLuminance(c) < 0.4) ?? '#011328'
}

/** logo_confirm: chosen/uploaded URL → light/dark variants → nlLogoUrl. */
export async function commitLogoConfirm(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { chosenUrl?: string; none?: boolean }
  if (a.none) {
    ctx.stepData.logoChosen = null
    return null // org-name text header fallback; not a validator blocker if nlLogoUrl set later in settings
  }
  const source = a.chosenUrl?.trim()
  if (!source) return 'Pick a logo or choose "no logo"'
  const palette = (ctx.stepData.palette as SemanticPalette) ?? {}
  try {
    const processed = await processLogo(ctx.userId, source, darkInkFromPalette(palette), `onboarding/${ctx.accountId}/logo`)
    ctx.stepData.logoVariants = processed as unknown as Record<string, unknown>
    const light = (processed as { lightUrl?: string }).lightUrl
    const dark = (processed as { darkUrl?: string }).darkUrl
    const color = (processed as { colorUrl?: string }).colorUrl
    const colorLum = (processed as { colorLuminance?: number }).colorLuminance
    // Aspect-aware default width: a slim-tall mark (like a vertical icon) at
    // 180px wide would render enormous in the header (run-5 finding).
    const dims = processed as { contentWidth?: number; contentHeight?: number }
    const aspect = dims.contentWidth && dims.contentHeight ? dims.contentWidth / dims.contentHeight : 1
    const defaultWidth = aspect < 0.7 ? 100 : aspect < 1 ? 140 : 180
    ctx.stepData.logoWidthDefault = defaultWidth
    await brandUpsert(ctx.userId, {
      // The client's REAL logo is the default; the reveal step's explicit
      // variant choice can still swap to a silhouette.
      nlLogoUrl: color ?? light ?? source,
      nlLogoLightUrl: light ?? null,
      nlLogoDarkUrl: dark ?? null,
      nlLogoColorUrl: color ?? null,
      nlLogoColorLuminance: typeof colorLum === 'number' ? colorLum : null,
      nlLogoWidth: defaultWidth,
      // Schema publisher.logo: the real logo, not a silhouette.
      organizationLogoUrl: color ?? dark ?? light ?? source,
    })
  } catch (err) {
    logger.warn({ err }, '[onboarding] logo processing failed — using source as-is')
    await brandUpsert(ctx.userId, { nlLogoUrl: source, nlLogoWidth: 180, organizationLogoUrl: source })
  }
  ctx.stepData.logoChosen = source
  return null
}

/** photo: spokesperson photo → brandSettings.socialLogoUrl (quote-card avatar). */
export async function commitPhoto(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { url?: string; none?: boolean }
  if (a.none) return null // quote cards fall back to the logo
  const url = a.url?.trim()
  if (!url) return 'Upload a photo or skip this step'
  if (!/^https?:\/\//.test(url)) return "That doesn't look like an image URL"
  await brandUpsert(ctx.userId, { socialLogoUrl: url })
  return null
}

/** Coerce a platform→url map into the socialMediaLinks rows (empty → no-op patch). */
function socialRowsFrom(socials?: Record<string, string>): { socialMediaLinks?: { platform: string; url: string }[] } {
  const rows = Object.entries(socials ?? {})
    .filter(([, url]) => typeof url === 'string' && url.trim())
    .map(([platform, url]) => ({ platform, url: url.trim() }))
  return rows.length ? { socialMediaLinks: rows } : {}
}

/** brand_profile_confirm: persist the (possibly edited) profile; ready the reveal. */
export async function commitBrandProfile(ctx: StepContext, answer: unknown): Promise<string | null> {
  const edited = (answer ?? {}) as Partial<BrandProfileDraft> & { confirmed?: boolean }
  const draft = { ...((ctx.stepData.brandProfileDraft as BrandProfileDraft) ?? {}), ...edited }
  if (!draft.businessDescription?.trim() || !draft.who?.trim()) {
    return 'The profile needs at least a business description and target audience — fix those fields'
  }
  // Specializations come from registry CHECKBOXES (calendar-routing keys, no
  // free text). Primary = the detected one if still checked, else the first.
  const checked = Array.isArray(edited.specializations) ? edited.specializations.filter(Boolean) : draft.specializations ?? []
  if (checked.length === 0) return 'Check at least one specialization — it routes your content calendar'
  // Explicit client choice wins (item 3); detection is only the fallback.
  const chosen = (edited as { primarySpecialization?: string }).primarySpecialization
  const primary = chosen && checked.includes(chosen)
    ? chosen
    : checked.includes(draft.primarySpecialization ?? '')
      ? draft.primarySpecialization!
      : checked[0]
  // Wellness accounts pin the EXACT PlainLanguageConfig industry string —
  // the claims-policy injection matches it literally and silently skips on
  // anything else (funnel provisioning 2026-10-22; was a manual checklist flip).
  const committerVertical = await prisma.user
    .findUnique({ where: { id: ctx.userId }, select: { account: { select: { vertical: true } } } })
    .then((u) => u?.account?.vertical ?? 'chiro')
  await brandUpsert(ctx.userId, {
    businessDescription: draft.businessDescription,
    who: draft.who,
    ourExperience: draft.ourExperience ?? null,
    articleGoal: draft.articleGoal ?? null,
    specialInstructions: draft.specialInstructions ?? null,
    industry: committerVertical === 'wellness' ? 'Wellness & Recovery' : (draft.industry ?? null),
    primarySpecialization: primary,
    specializations: checked,
    specialization: primary,
    // Logistics-only FAQ pairs from synthesis → FAQPage schema (agent plan 3.1).
    ...(Array.isArray(ctx.stepData.clinicFaqsDraft) && (ctx.stepData.clinicFaqsDraft as unknown[]).length > 0
      ? { clinicFaqs: ctx.stepData.clinicFaqsDraft }
      : {}),
    // Authority pools (chiro port 2026-10-16): the five register pools in the
    // owner's own interview words, and the engine DEFAULT-ON for new accounts
    // (Veit 2026-10-16: "we don't accidentally want to forget to enable").
    // The enable guard checks existing state so a profile re-commit never
    // resets a live rotation bag.
    ...(ctx.stepData.authorityPoolsDraft && typeof ctx.stepData.authorityPoolsDraft === 'object'
      ? {
          authorityPools: ctx.stepData.authorityPoolsDraft,
          ...((await brandSettingsForUser(ctx.userId))?.authorityEngineState
            ? {}
            : { authorityEngineState: { bag: [], lastDrawn: null, enabled: true } }),
        }
      : {}),
    // Crawl-harvested socials (available only NOW — the crawl finishes after
    // business_confirm): site links win per-platform, GHL prefill fills gaps.
    ...socialRowsFrom({
      ...(((ctx.stepData.ghlPrefill as { socials?: Record<string, string> })?.socials) ?? {}),
      ...(((ctx.stepData.crawl as { socialLinks?: Record<string, string> })?.socialLinks) ?? {}),
    }),
    // E-E-A-T author credentials (Veit 2026-09-15: "super important for
    // Google credibility"): site-extracted, owner-confirmed on the card.
    ...(draft.authorAlmaMater?.trim() ? { defaultAuthorAlumniOf: draft.authorAlmaMater.trim() } : {}),
    ...(draft.authorLinkedIn?.trim() && /linkedin\.com\//i.test(draft.authorLinkedIn)
      ? { defaultAuthorLinkedIn: draft.authorLinkedIn.trim() }
      : {}),
  })
  ctx.stepData.brandProfileDraft = draft as unknown as Record<string, unknown>

  // Ready "the reveal": preview from palette + logo (manual palette fallback).
  const palette = { ...((ctx.stepData.palette as SemanticPalette) ?? {}) }
  // Extraction copies the SITE's header text color (black-on-teal happens);
  // the newsletter design rule is label-by-band-luminance. The user can still
  // override via the header-text swatch on the reveal card.
  ;(palette as { headerText?: string }).headerText = nlLabelColorFor(palette.headerBackground ?? '#0b2545')
  ;(palette as { buttonText?: string }).buttonText = nlLabelColorFor(palette.button ?? palette.accent ?? '#2a6f97')
  const prefill = (ctx.stepData.ghlPrefill as Record<string, string>) ?? {}
  const variants = (ctx.stepData.logoVariants as { lightUrl?: string; darkUrl?: string; colorUrl?: string; colorLuminance?: number } | undefined) ?? {}
  const logo =
    pickBrandLogoForBackground(
      {
        nlLogoColorUrl: variants.colorUrl,
        nlLogoColorLuminance: variants.colorLuminance,
        nlLogoLightUrl: variants.lightUrl,
        nlLogoDarkUrl: variants.darkUrl,
      },
      palette.headerBackground ?? '#0b2545',
    ) ?? (ctx.stepData.logoChosen as string | null)
  const detectedFont = ((ctx.stepData.crawl as { fontHints?: string[] })?.fontHints ?? [])[0] ?? null
  const logoWidthDefault = (ctx.stepData.logoWidthDefault as number | undefined) ?? 140
  ctx.stepData.templateDraft = {
    palette,
    logoUrl: logo,
    logoVariants: variants,
    logoLayout: 'replace',
    logoWidth: logoWidthDefault,
    fontFamily: detectedFont,
    organizationName: prefill.organizationName ?? 'Your Practice',
    previewHtml: buildTemplatePreviewHtml({
      organizationName: prefill.organizationName ?? 'Your Practice',
      logoUrl: logo,
      palette,
      logoLayout: 'replace',
      logoWidth: logoWidthDefault,
      footerLogoUrl: logo,
      fontFamily: detectedFont,
    }),
  }
  ctx.stepData.templateReady = true
  return null
}

/** template_reveal: write the nl* template fields; pre-generate the offer drafts. */
export async function commitTemplateReveal(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as {
    palette?: SemanticPalette
    logoVariant?: 'light' | 'dark' | 'color'
    logoLayout?: 'replace' | 'beside' | 'above'
    logoWidth?: number
    footerLogoVariant?: 'light' | 'dark' | 'color'
    footerLogoWidth?: number
    confirmed?: boolean
  }
  const draft = (ctx.stepData.templateDraft as { palette?: SemanticPalette }) ?? {}
  const palette: SemanticPalette = { ...(draft.palette ?? {}), ...(a.palette ?? {}) }

  // Honor the original/light/dark logo choice against the (possibly recolored)
  // header — and persist it so the newsletter render keeps making it.
  const variants = (ctx.stepData.logoVariants as { lightUrl?: string; darkUrl?: string; colorUrl?: string } | undefined) ?? {}
  const pickedLogo =
    a.logoVariant === 'dark' ? variants.darkUrl
    : a.logoVariant === 'light' ? variants.lightUrl
    : a.logoVariant === 'color' ? variants.colorUrl
    : null
  if (pickedLogo)
    await brandUpsert(ctx.userId, {
      nlLogoUrl: pickedLogo,
      nlHeaderLogoVariant: a.logoVariant === 'color' ? 'original' : a.logoVariant,
    })
  const tints = palette.sectionTints?.length ? palette.sectionTints : ['#f2f6fa', '#fdf6ee']
  const fonts = ((ctx.stepData.crawl as { fontHints?: string[] })?.fontHints ?? [])[0]

  // Diagrams inherit the approved palette (run-3 item 6): primary fill = the
  // header brand color, secondary = the accent. A near-white header (the
  // white template) would render invisible fills — then the accent takes
  // primary and a darkened accent becomes secondary.
  const isHex = (v: string | null | undefined): v is string => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v.trim())
  const headerHex = isHex(palette.headerBackground) ? palette.headerBackground.trim() : '#0b2545'
  // No accent in the approved palette: a shade of the brand's own header before our blue (palette-compose.ts).
  const accentHex = isHex(palette.accent) ? palette.accent.trim() : (accentFromHeader(palette.headerBackground) ?? '#2a6f97')
  const diagramPrimary = relativeLuminance(headerHex) > 0.8 ? accentHex : headerHex
  const diagramSecondary =
    diagramPrimary.toLowerCase() === accentHex.toLowerCase() ? darkenHex(accentHex, 20) : accentHex

  await brandUpsert(ctx.userId, {
    nlHeaderBgColor: palette.headerBackground ?? '#0b2545',
    nlFooterBgColor: palette.headerBackground ?? '#0b2545',
    nlLinkColor: palette.accent ?? accentHex,
    nlButtonColor: palette.button ?? null,
    // The user's "Button text" swatch pick wins; the white-preferring rule
    // (design 2026-09-14) is only the default when they never touched it.
    nlButtonTextColor:
      (palette as { buttonText?: string }).buttonText ??
      (palette.button ? nlLabelColorFor(palette.button) : null),
    nlHeaderTextColor: (palette as { headerText?: string }).headerText ?? '#ffffff',
    nlHeaderLogoLayout: a.logoLayout === 'beside' || a.logoLayout === 'above' ? a.logoLayout : 'replace',
    // Full template at onboarding (run-5): logo sizes, footer logo variant,
    // footer text color — the reveal card IS the template builder now.
    ...(typeof a.logoWidth === 'number' ? { nlLogoWidth: Math.min(600, Math.max(40, Math.round(a.logoWidth))) } : {}),
    ...(a.footerLogoVariant
      ? { nlFooterLogoVariant: a.footerLogoVariant === 'color' ? 'original' : a.footerLogoVariant }
      : {}),
    ...(typeof a.footerLogoWidth === 'number'
      ? { nlFooterLogoWidth: Math.min(500, Math.max(40, Math.round(a.footerLogoWidth))) }
      : {}),
    nlFooterTextColor: (palette as { footerText?: string }).footerText ?? '#ffffff',
    nlFontColor: '#222222',
    // Heading BANDS need vivid colors (render draws band text over them) —
    // the pale sectionTints were body-wash colors and produced near-white
    // bands with white text (run-5 finding). Derive vivid brand hues:
    // s1 = general bands, s2 = curated teasers, s3 = articles (dark ink),
    // s4 = recipes.
    nlSectionColor1: accentHex,
    nlSectionColor2: lightenHex(accentHex, 18),
    nlSectionColor3: relativeLuminance(headerHex) < 0.5 ? headerHex : darkenHex(accentHex, 30),
    nlSectionColor4: darkenHex(accentHex, 12),
    nlBandTextColor: '#ffffff',
    ...(fonts ? { nlFontFamily: fonts } : {}),
    diagramPrimaryColor: diagramPrimary,
    diagramSecondaryColor: diagramSecondary,
    diagramTextColor: '#222222',
    ...(fonts ? { diagramFontFamily: fonts } : {}),
  })
  ctx.stepData.paletteFinal = palette as unknown as Record<string, unknown>

  // Pre-generate offers so the next step is instant.
  try {
    const geminiKey = await getSystemApiKey('gemini')
    const profile = (ctx.stepData.brandProfileDraft as BrandProfileDraft) ?? null
    if (geminiKey && profile && !ctx.stepData.offerDrafts) {
      const prefill = (ctx.stepData.ghlPrefill as Record<string, string>) ?? {}
      const hemisphere = effectiveHemisphere(prefill.country, null) ?? 'south'
      ctx.stepData.offerDrafts = (await generateOfferDrafts(geminiKey, profile, hemisphere)) as unknown as Record<string, unknown>[]
    }
  } catch (err) {
    logger.warn({ err }, '[onboarding] offer generation failed — manual offers')
    ctx.stepData.offerDrafts = []
  }
  ctx.stepData.offersReady = true

  // Website-derived diagram style guide (Veit 2026-09-18, pre-launch): the
  // diagram colors are committed above, so the vision generator can run now.
  // Fire-and-forget: any failure leaves the field empty → branded jewel
  // fallback. Azavea is guarded inside the generator.
  void generateDiagramStyleGuideFromWebsite(ctx.userId).catch((err) =>
    logger.warn({ userId: ctx.userId, err }, '[onboarding] diagram style-guide generation failed'),
  )
  // Once-per-clinic article disclaimer (Veit 2026-09-19): generated +
  // validated here, stored on brandSettings, reused verbatim on every
  // publish. Deterministic house fallback inside — the field is always
  // populated after this step.
  void generateArticleDisclaimer(ctx.userId).catch((err) =>
    logger.warn({ userId: ctx.userId, err }, '[onboarding] article disclaimer generation failed'),
  )
  return null
}

/** offers: create NewsletterOffer rows for the kept drafts. */
export async function commitOffers(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { offers?: OfferDraft[]; confirmed?: boolean }
  const kept = a.offers ?? ((ctx.stepData.offerDrafts as OfferDraft[]) ?? [])
  if (kept.length === 0) return 'Keep at least one offer — your newsletter needs something to feature'

  const now = new Date()
  let sort = 0
  for (const o of kept) {
    let startDate: Date | null = null
    let endDate: Date | null = null
    if (o.month && o.month >= 1 && o.month <= 12) {
      const year = o.month - 1 >= now.getUTCMonth() ? now.getUTCFullYear() : now.getUTCFullYear() + 1
      startDate = new Date(Date.UTC(year, o.month - 1, 1))
      endDate = new Date(Date.UTC(year, o.month, 0, 23, 59, 59))
    }
    await prisma.newsletterOffer.create({
      data: {
        userId: ctx.userId,
        title: o.title.slice(0, 120),
        body: o.body,
        ctaLabel: o.ctaLabel?.slice(0, 60) ?? null,
        startDate,
        endDate,
        enabled: true,
        sortOrder: sort++,
      },
    })
  }
  ctx.stepData.offersCreated = kept.length
  return null
}

/** cta: socialCallToAction (+ goal mapping). */
/**
 * cta = the social lead-gen CONSENT (§4b-3). The quiz comment→DM funnel is
 * the only wired machine — keyword per vertical (SPINE / WELLNESS, Veit
 * 2026-10-22): yes → fixed keyword + dm_keyword goal + quiz-install consent;
 * no → captions fall back phone-first ("call the office", Veit decision
 * 2026-09-15), and the finale skips the quiz-page publish.
 */
export async function commitCta(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { value?: string }
  if (a.value !== 'yes' && a.value !== 'no') return 'Pick one of the two options'
  if (a.value === 'yes') {
    const { verticalForUser } = await import('../lib/prompt-resolver')
    const vertical = await verticalForUser(ctx.userId).catch(() => 'chiro')
    await brandUpsert(ctx.userId, {
      socialCallToAction:
        vertical === 'wellness' ? 'WELLNESS|the Body Resilience Score' : 'SPINE|our 2-Minute Spine Check',
      socialPrimaryGoal: 'dm_keyword',
      installConsents: { ...(await currentConsents(ctx.userId)), quiz: true },
    })
    return null
  }
  const brand = await brandSettingsForUser(ctx.userId)
  const phone = brand?.organizationPhone?.trim()
  const booking = brand?.bookingUrl?.trim()
  const text = phone
    ? `Call us at ${phone} to book your appointment.`
    : booking
      ? 'Book your appointment through the link in our bio.'
      : 'Contact us to book your appointment.'
  await brandUpsert(ctx.userId, {
    socialCallToAction: text,
    socialPrimaryGoal: null,
    installConsents: { ...(await currentConsents(ctx.userId)), quiz: false },
  })
  return null
}

/** Read the current consent map (missing = {}; keys default to consented downstream). */
async function currentConsents(userId: string): Promise<Record<string, boolean>> {
  const brand = await brandSettingsForUser(userId)
  const v = brand?.installConsents
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, boolean>) : {}
}

/** install_consent: linktree page + chat-widget plugin (both default ON). */
export async function commitInstallConsent(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { linktree?: boolean; chatWidget?: boolean }
  await brandUpsert(ctx.userId, {
    installConsents: {
      ...(await currentConsents(ctx.userId)),
      linktree: a.linktree !== false,
      chatWidget: a.chatWidget !== false,
    },
  })
  return null
}

/** writing_sample: transcripts (+ optional article) → writingStyle. */
/** q_moments: real practice-owner stories → narrator moments for story-arc posts. */
export async function commitStoryMoments(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { text?: string }
  const text = a.text?.trim() ?? ''
  if (!text) return 'Give me at least one real moment — a sentence or two is enough'
  await brandUpsert(ctx.userId, { storyBeats: text })
  return null
}

export async function commitWritingSample(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { text?: string }
  const raw = a.text?.trim() ?? ''
  const blogSample = ctx.stepData.blogSample as { text?: string; url?: string } | null | undefined

  let article: string | null
  if (/^i wrote (this|it)\.?$/i.test(raw) && blogSample?.text) {
    // Explicit authorship confirmation of the scraped candidate — the ONLY
    // path that ingests it (clinic blogs are often vendor-ghostwritten).
    article = blogSample.text
    ctx.stepData.writingSampleSource = 'scraped_confirmed'
  } else if (raw.toLowerCase() === 'skip') {
    article = null
    ctx.stepData.writingSampleSource = 'skipped'
  } else if (raw.length >= 200) {
    article = raw
    ctx.stepData.writingSampleSource = 'pasted'
  } else if (raw.length > 0) {
    return blogSample?.text
      ? 'Three options here: type exactly "I wrote this" to use the article I found on your site, paste a full article you wrote (200+ characters), or type "skip"'
      : 'That looks too short to learn a voice from — paste a full article (200+ characters), or type "skip"'
  } else {
    article = null
  }

  const transcripts = ['q_declaration', 'q_enemy', 'q_myths', 'q_tribe', 'q_line', 'q_moments', 'q_proof']
    .map((k) => (ctx.stepData[k] as { text?: string })?.text)
    .filter(Boolean)
    .join('\n\n')
  if (!transcripts && !article) return 'I need either your spoken answers or a writing sample to learn your voice'

  const geminiKey = await getSystemApiKey('gemini')
  if (!geminiKey) return 'Style analysis is unavailable right now — try again in a minute'
  try {
    const style = await generateWritingStyle(geminiKey, transcripts, article)
    await settingsUpsert(ctx.userId, { writingStyle: style })
    ctx.stepData.writingStyleSet = true
    return null
  } catch (err) {
    logger.error({ err }, '[onboarding] writing style generation failed')
    return 'Style analysis hiccuped — hit send again'
  }
}

/** wordpress: verify + store, or record the explicit opt-out. */
export async function commitWordpress(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { mode?: string; siteUrl?: string; username?: string; appPassword?: string }
  if (a.mode === 'skip') {
    ctx.stepData.wordpressDeclined = true
    return null
  }
  const { siteUrl, username, appPassword } = a
  if (!siteUrl || !username || !appPassword) return 'I need the site URL, username and Application Password'
  const base = siteUrl.replace(/\/$/, '').startsWith('http') ? siteUrl.replace(/\/$/, '') : `https://${siteUrl.replace(/\/$/, '')}`
  try {
    // Audit F4: same SSRF guard as the wp-connections twin — this fetch
    // carries user-chosen credentials to a user-chosen URL.
    await assertSafeWpUrl(base)
    const auth = `Basic ${Buffer.from(`${username}:${appPassword}`).toString('base64')}`
    const res = await fetch(`${base}/wp-json/wp/v2/users/me`, {
      headers: { Authorization: auth },
      redirect: 'manual',
    })
    if (res.status >= 300 && res.status < 400) {
      return 'That URL redirects somewhere else — please enter the final site address (check http vs https and www).'
    }
    if (!res.ok) return `WordPress said no (${res.status}) — double-check the username and Application Password`
  } catch {
    return "Couldn't reach that site — is the URL right?"
  }
  // Upsert on (userId, siteUrl): a strict create P2002s on any re-run —
  // step retry, corrected credentials, or an onboarding reset that kept the
  // connection (hit live on the 2026-09-15 fresh E2E run).
  await prisma.wordPressConnection.upsert({
    where: { userId_siteUrl: { userId: ctx.userId, siteUrl: base } },
    create: {
      userId: ctx.userId,
      label: 'Main website',
      siteUrl: base,
      username,
      appPassword: encrypt(appPassword),
      defaultStatus: 'draft',
    },
    update: { username, appPassword: encrypt(appPassword) },
  })
  ctx.stepData.wordpressConnected = true
  // Category/tag seeding is CONSENTED in the wp_categories step that follows —
  // no automatic taxonomy writes here.
  return null
}

/** socials: pull the Social Planner connections into ghlSettings.accountIds. */
export async function commitSocials(ctx: StepContext, _answer: unknown): Promise<string | null> {
  const creds = await getGhlCredentials(ctx.userId)
  if (!creds) {
    ctx.stepData.socialAccounts = []
    return null // provisioning covers this; validator flags ghlSettings separately
  }
  try {
    const accounts = await listGhlAccounts(creds.apiKey, creds.locationId)
    ctx.stepData.socialAccounts = accounts as unknown as Record<string, unknown>[]
    const ids: Record<string, string> = { ...((creds.accountIds as Record<string, string>) ?? {}) }
    for (const acc of accounts) {
      const platform = acc.platform?.toLowerCase()
      if (platform && ['facebook', 'instagram', 'linkedin', 'threads'].includes(platform) && !ids[platform]) {
        ids[platform] = acc.id
      }
    }
    // Credentials resolve account-wide, so write to the row that actually
    // holds them — the session user (a second account member) may not own it.
    const row = await ghlSettingsForUser(ctx.userId)
    if (row) await prisma.ghlSettings.update({ where: { id: row.id }, data: { accountIds: ids } })

    // GHL-FIRST public social URLs (Veit decision 2026-09-15): the connected
    // Social Planner accounts are OAuth-verified — the accounts we actually
    // post to — so they beat anything harvested from the website. Merge over
    // the crawl/prefill rows persisted at brand_profile_confirm.
    const ghlUrls = publicSocialUrls(accounts as { platform?: string; name?: string; type?: string; originId?: string }[])
    if (ghlUrls.length) {
      const brand = await brandSettingsForUser(ctx.userId)
      const existing = Array.isArray(brand?.socialMediaLinks)
        ? (brand!.socialMediaLinks as { platform?: string; url?: string }[])
        : []
      const ghlPlatforms = new Set(ghlUrls.map((l) => l.platform))
      const merged = [...ghlUrls, ...existing.filter((l) => l.platform && !ghlPlatforms.has(l.platform))]
      await brandUpsert(ctx.userId, { socialMediaLinks: merged })
    }

    // PERSONAL LinkedIn profile connected → author schema (Veit 2026-09-15).
    // Public personal URLs need the vanity slug; probe the fields GHL may
    // expose and only fill when a real linkedin.com URL is present. Never
    // overwrite a value the owner set.
    const personalLi = (accounts as unknown as Record<string, unknown>[]).find(
      (a) => String(a.platform ?? '').toLowerCase() === 'linkedin' && String(a.type ?? '').toLowerCase() === 'profile',
    )
    if (personalLi) {
      const candidate = [personalLi.profileUrl, personalLi.publicUrl, personalLi.url, personalLi.vanityName]
        .map((v) => (typeof v === 'string' ? v.trim() : ''))
        .find((v) => /linkedin\.com\//i.test(v) || /^[\w-]{3,}$/.test(v))
      if (candidate) {
        const url = /linkedin\.com\//i.test(candidate) ? candidate : `https://www.linkedin.com/in/${candidate}`
        const brand = await brandSettingsForUser(ctx.userId)
        if (!brand?.defaultAuthorLinkedIn?.trim()) {
          await brandUpsert(ctx.userId, { defaultAuthorLinkedIn: url })
          logger.info({ url }, '[onboarding] personal LinkedIn → author schema')
        }
      } else {
        logger.info(
          { keys: Object.keys(personalLi) },
          '[onboarding] personal LinkedIn connected but no public URL field — author LinkedIn stays manual',
        )
      }
    }
  } catch (err) {
    logger.warn({ err }, '[onboarding] social account fetch failed (retryable from settings)')
    ctx.stepData.socialAccounts = []
  }
  return null
}

/** Construct public profile URLs from GHL Social Planner account records. */
export function publicSocialUrls(
  accounts: { platform?: string; name?: string; type?: string; originId?: string }[],
): { platform: string; url: string }[] {
  const out: { platform: string; url: string }[] = []
  const seen = new Set<string>()
  for (const acc of accounts) {
    const platform = acc.platform?.toLowerCase()
    if (!platform || seen.has(platform)) continue
    let url: string | null = null
    if (platform === 'facebook' && acc.originId) {
      url = `https://www.facebook.com/${acc.originId}`
    } else if ((platform === 'instagram' || platform === 'threads') && acc.name && /^[\w.]+$/.test(acc.name)) {
      url = platform === 'instagram' ? `https://www.instagram.com/${acc.name}` : `https://www.threads.net/@${acc.name}`
    } else if (platform === 'linkedin' && acc.originId && (acc.type ?? '').toLowerCase() !== 'profile') {
      // Company/organization pages resolve by id; personal profiles need a
      // vanity slug we don't have — skip those rather than guess.
      url = `https://www.linkedin.com/company/${acc.originId}`
    }
    if (url) {
      out.push({ platform, url })
      seen.add(platform)
    }
  }
  return out
}

/** elevenlabs: store key + clone the voice from the archived answers. */
export async function commitElevenLabs(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { value?: string; apiKey?: string }
  if (a.value !== 'yes') return null // decision recorded via stepData

  const elKey = a.apiKey?.trim()
  if (!elKey) return 'Paste your ElevenLabs API key (Profile → API Keys) to set up your voice'

  // ApiKey has no (userId, provider) unique — mirror the voice route's pattern.
  const existingKey = await prisma.apiKey.findFirst({ where: { userId: ctx.userId, provider: 'elevenlabs' } })
  if (existingKey) {
    await prisma.apiKey.update({ where: { id: existingKey.id }, data: { encryptedKey: encrypt(elKey) } })
  } else {
    await prisma.apiKey.create({ data: { userId: ctx.userId, provider: 'elevenlabs', encryptedKey: encrypt(elKey) } })
  }

  // Voice clone from the archived answers (best-effort; settings page can redo).
  try {
    const cdn = (process.env.CDN_BASE ?? 'https://cdn.omniply.io').replace(/\/$/, '')
    const audioKeys = ['q_declaration', 'q_enemy', 'q_tribe', 'q_line', 'q_proof']
      .map((k) => (ctx.stepData[k] as { audioKey?: string })?.audioKey)
      .filter((k): k is string => !!k)
      .slice(0, 4)
    if (audioKeys.length === 0) {
      ctx.stepData.voiceCloneSkipped = 'no audio archived'
      return null
    }
    const form = new FormData()
    form.append('name', `Onboarding voice ${ctx.accountId.slice(0, 8)}`)
    for (const key of audioKeys) {
      const res = await fetch(`${cdn}/${key}`)
      if (!res.ok) continue
      const buf = Buffer.from(await res.arrayBuffer())
      form.append('files', new Blob([buf], { type: 'audio/webm' }), key.split('/').pop() ?? 'answer.webm')
    }
    const res = await fetch('https://api.elevenlabs.io/v1/voices/add', {
      method: 'POST',
      headers: { 'xi-api-key': elKey },
      body: form,
    })
    if (res.ok) {
      const data = (await res.json()) as { voice_id?: string }
      if (data.voice_id) {
        await settingsUpsert(ctx.userId, { elevenLabsVoiceId: data.voice_id })
        ctx.stepData.voiceCloned = true
      }
    } else {
      logger.warn({ status: res.status }, '[onboarding] ElevenLabs clone failed (key stored; redo from settings)')
      ctx.stepData.voiceCloneSkipped = `elevenlabs HTTP ${res.status}`
    }
  } catch (err) {
    logger.warn({ err }, '[onboarding] voice clone errored (key stored)')
  }
  return null
}

/** toggles: automation on + auto-generate-on-payment choice. */
export async function commitToggles(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { value?: string }
  await settingsUpsert(ctx.userId, {
    socialAutomationEnabled: true,
    autoGenerateNextCycle: a.value === 'auto',
  })
  return null
}

/** booking_url: the universal CTA destination (clinic's PMS booking page). */
export async function commitBookingUrl(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { text?: string; phoneOnly?: boolean }
  if (a.phoneOnly === true) {
    // Phone-only bookings are a valid business model (run-3 item 8) — but
    // every call-first fallback needs a number to dial.
    const brand = await prisma.brandSettings.findUnique({ where: { userId: ctx.userId }, select: { organizationPhone: true } })
    if (!brand?.organizationPhone?.trim()) {
      return "We don't have a phone number for your clinic yet — add it on the business details step first, then choose phone bookings"
    }
    await brandUpsert(ctx.userId, { bookingMode: 'phone' })
    return null
  }
  const raw = a.text?.trim()
  if (!raw) return 'Paste your online booking link (the page patients use to book)'
  const url = raw.startsWith('http') ? raw : `https://${raw}`
  try {
    new URL(url)
  } catch {
    return "That doesn't look like a link — try copying it straight from your booking page"
  }
  const brand = await prisma.brandSettings.findUnique({ where: { userId: ctx.userId }, select: { socialBioUrl: true } })
  await brandUpsert(ctx.userId, {
    bookingUrl: url,
    bookingMode: 'online',
    // Existing CTA consumers read socialBioUrl — backfill it so the booking
    // destination takes effect immediately without touching those call sites.
    ...(brand?.socialBioUrl?.trim() ? {} : { socialBioUrl: url }),
  })
  // The DM-reply "Send Info" step sends the omniply-booking trigger link —
  // point it at the just-committed URL (fire-and-forget, non-fatal).
  void import('../leadgen/compile').then((m) => m.repointBookingTriggerLink(ctx.userId))
  return null
}

/** pms: market-research capture only (connector framework stays parked). */
/** wp_categories: consented category/tag seeding — creates only what's missing. */
export async function commitWpCategories(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { value?: string }
  ctx.stepData.wpCategories = a.value ?? 'skip'
  if (a.value !== 'yes') return null
  try {
    const auth = await wpAuthForUser(ctx.userId)
    if (!auth) return null
    const { verticalForUser } = await import('../lib/prompt-resolver')
    const vertical = await verticalForUser(ctx.userId).catch(() => 'chiro')
    const state = await getWpTaxonomyState(auth.siteUrl, auth.authHeader, vertical)
    if (state.missingCurated.length > 0) {
      await createWpCategories(auth.siteUrl, auth.authHeader, state.missingCurated)
    }
    await seedWpTagsIfNone(auth.siteUrl, auth.authHeader, vertical)
  } catch (err) {
    // A WP hiccup must not block onboarding — log and continue.
    logger.warn({ err, userId: ctx.userId }, '[onboarding] category setup failed — continuing')
  }
  return null
}

/** wp_publish_time: hour of day (clinic timezone) articles go live on WordPress. */
export async function commitPublishTime(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { hour?: number }
  const hour =
    typeof a.hour === 'number' && Number.isInteger(a.hour) && a.hour >= 0 && a.hour <= 23 ? a.hour : null
  if (hour === null) return 'Pick an hour'
  await settingsUpsert(ctx.userId, { wpPublishTime: `${String(hour).padStart(2, '0')}:00` })
  ctx.stepData.wpPublishTime = hour
  return null
}

export async function commitPms(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { value?: string; customText?: string }
  const value = a.value === 'other' ? (a.customText?.trim() || 'other') : a.value
  if (!value) return 'Pick the closest option'
  await brandUpsert(ctx.userId, { pmsSystem: value })
  return null
}

/**
 * gbp: capture the Google Business Profile / Maps link; resolve place + probe
 * (best-effort). Two-phase (places-trust plan Item 1): a LINK that resolves
 * to a listing whose name doesn't match the brand re-prompts for an explicit
 * "yes, that's us" — hours seeding / review ingest / trigger-link pointing
 * are deferred until the listing is trusted.
 */
export async function commitGbp(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { text?: string }
  const raw = a.text?.trim() ?? ''

  // Phase 2: a mismatched link is awaiting confirmation.
  const pendingName = ctx.stepData.pendingListingName as string | undefined
  const pendingPlaceId = ctx.stepData.pendingListingPlaceId as string | undefined
  if (pendingName && pendingPlaceId) {
    if (/^(yes|y|yep|yeah|confirm|that'?s us|thats us)$/i.test(raw)) {
      delete ctx.stepData.pendingListingName
      delete ctx.stepData.pendingListingPlaceId
      await brandUpsert(ctx.userId, { googleListingConfirmedAt: new Date() })
      await finishProbeSideEffects(ctx, pendingPlaceId)
      return null
    }
    delete ctx.stepData.pendingListingName
    delete ctx.stepData.pendingListingPlaceId
    if (/^(skip|none|no)$/i.test(raw)) {
      // Not their listing and no replacement: drop the bad match entirely
      // (an untrusted stored ID would just keep the guard warning forever)
      // and fall back to the name+address search, whose own mismatches are
      // discarded silently rather than re-prompted.
      await brandUpsert(ctx.userId, { googlePlaceId: null, googlePlaceIdSource: null, googleListingConfirmedAt: null })
      ctx.stepData.gbpSkipped = true
      await probePlaceAndStore(ctx, null)
      return null
    }
    // Anything else is treated as a fresh link attempt — fall through.
  }

  if (!raw) return 'Paste your Google listing link, or type "skip" if you don\'t have one'
  if (/^(skip|none|no)$/i.test(raw)) {
    ctx.stepData.gbpSkipped = true
    // No link ≠ no listing: resolvePlaceId falls back to a name+address
    // Find Place search, so hours/reviews still resolve for clinics that
    // just don't have their GBP link handy (gap found 2026-09-23 — the
    // probe used to be skipped entirely, leaving openingHours empty).
    await probePlaceAndStore(ctx, null)
    return null
  }
  const url = raw.startsWith('http') ? raw : `https://${raw}`
  try {
    new URL(url)
  } catch {
    return 'That doesn\'t look like a link — use the Share button on your Google Business Profile, or type "skip"'
  }
  await brandUpsert(ctx.userId, { googleBusinessProfileUrl: url })
  const mismatch = await probePlaceAndStore(ctx, url)
  if (mismatch) {
    ctx.stepData.pendingListingName = mismatch.listingName
    ctx.stepData.pendingListingPlaceId = mismatch.placeId
    return `That link points to a Google listing called "${mismatch.listingName}", but your practice is "${mismatch.brandName}". If that listing is yours, reply "yes" — otherwise paste the correct link (Share button on your Google Business Profile), or type "skip".`
  }
  return null
}

/**
 * Best-effort place resolution + review/hours probe — NEVER blocks
 * onboarding. Returns mismatch info (instead of running side effects) when a
 * LINK-derived listing fails the name check and needs clinic confirmation;
 * search-derived mismatches are dropped silently (plan: only the clinic's
 * own link earns a question).
 */
async function probePlaceAndStore(
  ctx: StepContext,
  url: string | null,
): Promise<{ listingName: string; brandName: string; placeId: string } | null> {
  try {
    const { placesConfigured, resolvePlaceId, probePlace } = await import('../lib/google/places')
    const { listingMatchesBrand } = await import('../lib/google/listing-trust')
    if (!placesConfigured()) return null
    const brand = await prisma.brandSettings.findUnique({
      where: { userId: ctx.userId },
      select: { organizationName: true, geolocation: true, openingHours: true },
    })
    const resolved = await resolvePlaceId(url, [brand?.organizationName, brand?.geolocation].filter(Boolean).join(' '))
    if (!resolved) return null
    const probe = await probePlace(resolved.placeId)
    const matches = listingMatchesBrand(probe?.name, brand?.organizationName)
    if (!matches && resolved.source === 'link' && probe?.name) {
      // Store the reference (so Settings shows the pending state too) but
      // run NO side effects until the clinic confirms.
      await brandUpsert(ctx.userId, {
        googlePlaceId: resolved.placeId,
        googlePlaceIdSource: resolved.source,
        googleListingConfirmedAt: null,
      })
      return { listingName: probe.name, brandName: brand?.organizationName ?? 'your practice', placeId: resolved.placeId }
    }
    if (!matches) {
      logger.warn(
        { userId: ctx.userId, placeId: resolved.placeId, listing: probe?.name, brand: brand?.organizationName },
        '[onboarding] search-resolved listing name mismatch — dropped',
      )
      return null
    }
    await brandUpsert(ctx.userId, {
      googlePlaceId: resolved.placeId,
      googlePlaceIdSource: resolved.source,
      googleListingConfirmedAt: null,
    })
    await finishProbeSideEffects(ctx, resolved.placeId)
    return null
  } catch (err) {
    logger.warn({ err }, '[onboarding] places probe failed (non-fatal)')
    return null
  }
}

/**
 * The trusted-listing side effects: seed hours, ingest reviews, point the
 * review trigger link, stash the listing name for the kb_review card, and
 * run the site-vs-Google cross-check. Only ever called for a listing that
 * passed the name check or was explicitly confirmed.
 */
async function finishProbeSideEffects(ctx: StepContext, placeId: string): Promise<void> {
  try {
    const { probePlace } = await import('../lib/google/places')
    const brand = await prisma.brandSettings.findUnique({
      where: { userId: ctx.userId },
      select: { openingHours: true, geolocation: true },
    })
    const probe = await probePlace(placeId) // 24h-cached upstream of onboarding timing
    if (probe) {
      if (probe.name) ctx.stepData.googleListingName = probe.name
      if (probe.openingHours && !brand?.openingHours?.trim()) {
        await brandUpsert(ctx.userId, { openingHours: probe.openingHours })
      }
      // The GBP listing address IS the public-facing address (what patients
      // see on Maps) — the right source for guides/CTA pages, and distinct
      // from the GHL business profile's OFFICIAL verification details
      // (Whealth: different country!). FILL ONLY WHEN EMPTY (Veit
      // 2026-10-26): a hand-edited Settings value always wins.
      if (probe.formattedAddress && !brand?.geolocation?.trim()) {
        await brandUpsert(ctx.userId, { geolocation: probe.formattedAddress })
      }
      const { ingestReviews } = await import('../lib/google/review-ingest')
      await ingestReviews(ctx.accountId, 'places-probe', probe.reviews, placeId)
      await runSiteFactsCrossCheck(ctx, probe)
    }
    // Option C provisioning: point the snapshot's `omniply-review` trigger
    // link at the clinic's Google review deep link (best-effort).
    try {
      const { getGhlCredentials } = await import('../lib/ghl/settings')
      const creds = await getGhlCredentials(ctx.userId)
      if (creds) {
        const { listTriggerLinks, updateTriggerLink } = await import('../lib/ghl/client')
        const { reviewDeepLink } = await import('../lib/google/places')
        const link = (await listTriggerLinks(creds.apiKey, creds.locationId)).find(
          (l) => l.name?.toLowerCase() === 'omniply-review',
        )
        if (link) await updateTriggerLink(creds.apiKey, link.id, link.name, reviewDeepLink(placeId))
        // The designed review-request template reads the SAME destination as
        // a custom value (trigger-link merge ids don't survive snapshots).
        const { upsertGhlCustomValue } = await import('../lib/ghl/client')
        await upsertGhlCustomValue(creds.apiKey, creds.locationId, 'omniply_review_url', reviewDeepLink(placeId))
      }
    } catch (err) {
      logger.warn({ err }, '[onboarding] trigger-link provisioning failed (non-fatal)')
    }
  } catch (err) {
    logger.warn({ err }, '[onboarding] probe side effects failed (non-fatal)')
  }
}

/**
 * Site-vs-Google cross-check (places-trust plan Item 2): extract the hours /
 * phone / address the clinic's own website states and diff them against the
 * trusted listing. Warn-only — discrepancies land on the kb_review card, in
 * Settings, and as an admin ErrorLog row. Best-effort, never throws out.
 */
async function runSiteFactsCrossCheck(ctx: StepContext, probe: import('../lib/google/places').PlaceProbe): Promise<void> {
  try {
    const corpus = ctx.stepData.corpus
    if (typeof corpus !== 'string' || corpus.length < 200) return
    const { getSystemApiKey } = await import('../lib/system-keys')
    const geminiKey = await getSystemApiKey('gemini')
    if (!geminiKey) return
    const { extractSiteFacts } = await import('./site-analysis')
    const { compareSiteToGoogle } = await import('../lib/hours-compare')
    const facts = await extractSiteFacts(geminiKey, corpus)
    if (!facts) return
    ctx.stepData.siteFacts = facts
    const discrepancies = compareSiteToGoogle(facts, probe)
    ctx.stepData.siteDiscrepancies = discrepancies
    if (discrepancies.length) {
      logger.warn({ userId: ctx.userId, discrepancies }, '[onboarding] site-vs-Google discrepancies found')
      const existing = await prisma.errorLog.findFirst({
        where: { userId: ctx.userId, errorType: 'places_site_mismatch', resolved: false },
        select: { id: true },
      })
      if (!existing) {
        await prisma.errorLog.create({
          data: {
            userId: ctx.userId,
            errorType: 'places_site_mismatch',
            errorMessage: `Website and Google listing disagree: ${discrepancies.map((d) => d.field).join(', ')}`,
            context: { accountId: ctx.accountId, discrepancies: JSON.parse(JSON.stringify(discrepancies)) },
          },
        })
      }
    }
  } catch (err) {
    logger.warn({ err }, '[onboarding] site-facts cross-check failed (non-fatal)')
  }
}

/** google_reviews: record the OAuth decision (the popup does the actual connect). */
export async function commitGoogleReviews(ctx: StepContext, answer: unknown): Promise<string | null> {
  const a = (answer ?? {}) as { value?: string }
  if (!a.value) return 'Pick an option'
  ctx.stepData.googleReviews = a.value
  return null
}

// ── Front Desk Questions (chat-kb plan E) ────────────────────────────────────

export interface FrontDeskAnswers {
  insurance?: { funds?: string; hicaps?: boolean; medicareCarePlans?: boolean; workersComp?: boolean; motorAccident?: boolean }
  firstVisit?: { duration?: string; description?: string; bring?: string }
  freeAssessment?: { offered?: boolean; terms?: string }
  pricing?: { share?: boolean; standard?: string; discounts?: string }
  bookingPolicy?: { how?: string; cancellation?: string }
  practitioners?: { name?: string; gender?: string; hours?: string }[]
  treats?: { children?: boolean; pregnancy?: boolean; seniors?: boolean; ageLimit?: string | null }
  referrals?: string
  payment?: { methods?: string[]; other?: string }
  access?: string
  languages?: string
  afterHours?: string
}

/** Deterministic answers → logistics-only Q&A pairs. No LLM: instant, safe. */
export function buildFrontDeskFaqs(a: FrontDeskAnswers): { q: string; a: string }[] {
  const out: { q: string; a: string }[] = []
  const add = (q: string, ans: string | undefined | null) => {
    const t = ans?.trim()
    if (t) out.push({ q, a: t })
  }

  if (a.insurance) {
    const bits: string[] = []
    if (a.insurance.funds?.trim()) bits.push(`We accept: ${a.insurance.funds.trim()}.`)
    if (a.insurance.hicaps) bits.push('HICAPS instant claims are available at the practice.')
    if (a.insurance.medicareCarePlans) bits.push('We accept Medicare care plans (EPC/CDM referrals).')
    if (a.insurance.workersComp) bits.push("We treat workers' compensation cases.")
    if (a.insurance.motorAccident) bits.push('We treat motor accident claims.')
    if (bits.length) out.push({ q: 'Which insurers or health funds do you accept?', a: bits.join(' ') })
  }
  if (a.firstVisit) {
    const bits: string[] = []
    if (a.firstVisit.duration?.trim()) bits.push(`A first visit takes about ${a.firstVisit.duration.trim()}.`)
    if (a.firstVisit.description?.trim()) bits.push(a.firstVisit.description.trim())
    if (bits.length) out.push({ q: 'What happens at a first visit and how long does it take?', a: bits.join(' ') })
    add('What should I bring or wear to my appointment?', a.firstVisit.bring)
  }
  if (a.freeAssessment?.offered && a.freeAssessment.terms?.trim()) {
    out.push({ q: 'Do you offer a free initial assessment?', a: `Yes. ${a.freeAssessment.terms.trim()}` })
  }
  if (a.pricing?.share) {
    const bits: string[] = []
    if (a.pricing.standard?.trim()) bits.push(a.pricing.standard.trim())
    if (a.pricing.discounts?.trim()) bits.push(a.pricing.discounts.trim())
    bits.push('Depending on your situation, the front desk can walk you through what applies to you.')
    out.push({ q: 'How much does a visit cost?', a: bits.join(' ') })
  }
  if (a.bookingPolicy) {
    add('How do I book, reschedule or cancel an appointment?', a.bookingPolicy.how)
    add('What is your cancellation policy?', a.bookingPolicy.cancellation)
  }
  const pract = (a.practitioners ?? []).filter((p) => p.name?.trim())
  if (pract.length) {
    const lines = pract.map((p) => `${p.name!.trim()}${p.gender ? ` (${p.gender})` : ''}${p.hours?.trim() ? ` — ${p.hours.trim()}` : ''}`)
    out.push({ q: 'Who are the practitioners, and can I request a specific one?', a: `${lines.join('; ')}. You can request a specific practitioner when booking.` })
    if (pract.some((p) => p.gender === 'female')) {
      out.push({ q: 'Is there a female practitioner available?', a: `Yes: ${pract.filter((p) => p.gender === 'female').map((p) => p.name!.trim()).join(', ')}.` })
    }
  }
  if (a.treats) {
    const yes: string[] = []
    if (a.treats.children) yes.push('children')
    if (a.treats.pregnancy) yes.push('patients during pregnancy')
    if (a.treats.seniors) yes.push('seniors')
    const bits: string[] = []
    if (yes.length) bits.push(`We see ${yes.join(', ')}.`)
    if (a.treats.ageLimit?.trim()) bits.push(`Age note: ${a.treats.ageLimit.trim()}.`)
    if (bits.length) out.push({ q: 'Do you treat children, pregnant patients or seniors?', a: bits.join(' ') })
  }
  add('Do I need a referral to book?', a.referrals)
  if (a.payment) {
    const methods = [...(a.payment.methods ?? [])]
    if (a.payment.other?.trim()) methods.push(a.payment.other.trim())
    if (methods.length) out.push({ q: 'Which payment methods do you accept?', a: `${methods.join(', ')}.` })
  }
  add('Where do I park and how accessible is the practice?', a.access)
  add('Which languages does the team speak?', a.languages)
  add('What should I do outside opening hours?', a.afterHours)
  return out
}

/** Validate + stage the Front Desk answers (written to the KB at kb_review). */
export async function commitFrontDesk(ctx: StepContext, answer: unknown): Promise<string | null> {
  if (typeof answer !== 'object' || answer === null) return 'Please fill in the form.'
  const a = answer as FrontDeskAnswers
  if (a.freeAssessment?.offered && !a.freeAssessment.terms?.trim()) {
    return 'Free initial assessment needs its terms stated (advertising rules require it).'
  }
  if (a.pricing?.share && !a.pricing.standard?.trim()) {
    return 'To share prices in chat, add your standard rates (or turn price sharing off).'
  }
  const faqs = buildFrontDeskFaqs(a)
  ctx.stepData.frontDesk = a as unknown as Record<string, unknown>
  ctx.stepData.frontDeskFaqs = faqs
  return null
}

/**
 * KB review (chat-kb plan F1): the clinic approved (possibly edited) the
 * assembled business info — commit it as the chat knowledge base.
 */
export async function commitKbReview(ctx: StepContext, answer: unknown): Promise<string | null> {
  if (typeof answer !== 'object' || answer === null) return 'Please review your details.'
  const a = answer as {
    faqs?: { q?: string; a?: string }[]
    openingHours?: string
    organizationPhone?: string
    bookingUrl?: string
  }
  const faqs = (a.faqs ?? [])
    .map((f) => ({ q: (f.q ?? '').trim(), a: (f.a ?? '').trim() }))
    .filter((f) => f.q && f.a)
  if (faqs.length === 0) return 'The knowledge base needs at least one question and answer.'

  await brandUpsert(ctx.userId, {
    clinicFaqs: faqs,
    ...(a.openingHours?.trim() ? { openingHours: a.openingHours.trim() } : {}),
    ...(a.organizationPhone?.trim() ? { organizationPhone: a.organizationPhone.trim() } : {}),
    ...(a.bookingUrl?.trim() ? { bookingUrl: a.bookingUrl.trim() } : {}),
  })
  ctx.stepData.kbApprovedAt = new Date().toISOString()

  // The chat reflects edits within seconds, not the 15-min cache TTL.
  const { clearAgentContextFor } = await import('../agent/context')
  clearAgentContextFor(ctx.accountId)
  return null
}
