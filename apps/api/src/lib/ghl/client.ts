import {
  GHL_API_VERSION,
  GHL_BASE_URL,
  type GhlMediaItem,
  type GhlPostStatus,
  type GhlPostType,
  type GhlSocialAccount,
  type GhlTag,
} from './types'
import { logger } from '../logger'
import { MANAGED_AUTH_TYPE } from './connection-guard'

export interface GhlRequestOptions {
  method?: string
  body?: unknown
  /** Override the `Version` header (some endpoint families pin a different date). */
  version?: string
  /** HTTP statuses for which the call returns null in place of throwing ("does this exist?"). */
  nullOn?: number[]
}

// ── 401 self-heal (2026-09-02: second silent token death) ────────────────────
// Minted location OAuth tokens live ~24h. The proactive refresh in
// lib/ghl/settings.ts is the primary mechanism; this registry is the safety
// net: loaders register decrypted key → locationId, and a 401 here re-mints
// from the agency grant, persists, and retries the request ONCE.
const keyLocations = new Map<string, string>()
const inflightRefresh = new Map<string, Promise<string | null>>()

/** Register a decrypted location API key so a 401 can self-heal. */
export function registerGhlKeyLocation(apiKey: string, locationId: string): void {
  if (apiKey && locationId) keyLocations.set(apiKey, locationId)
}

async function refreshLocationKey(locationId: string): Promise<string | null> {
  const existing = inflightRefresh.get(locationId)
  if (existing) return existing
  const p = (async () => {
    try {
      const { prisma, encrypt } = await import('@omniply/shared')
      // Second lock (connection-guard.ts): access is fetched with the agency grant only where a connection the
      // platform itself made points at this CRM account, whatever was put down for the retry.
      const managed = await prisma.ghlSettings.count({ where: { ghlLocationId: locationId, ghlAuthType: MANAGED_AUTH_TYPE } })
      if (managed === 0) {
        logger.warn({ locationId }, '[ghl] no managed connection for this CRM account; access not fetched')
        return null
      }
      const { mintLocationToken } = await import('./app-oauth')
      const minted = await mintLocationToken(locationId)
      if (!minted) return null
      await prisma.ghlSettings.updateMany({
        where: { ghlLocationId: locationId, ghlAuthType: MANAGED_AUTH_TYPE },
        data: {
          ghlApiKey: encrypt(minted.token),
          ghlTokenExpiresAt: minted.expiresAt,
          ghlAuthType: 'oauth',
          lastVerifiedAt: new Date(),
          lastError: null,
        },
      })
      registerGhlKeyLocation(minted.token, locationId)
      logger.info({ locationId }, '[ghl] location token re-minted after 401')
      return minted.token
    } catch (err) {
      logger.error({ locationId, err }, '[ghl] token refresh after 401 failed')
      return null
    } finally {
      inflightRefresh.delete(locationId)
    }
  })()
  inflightRefresh.set(locationId, p)
  return p
}

async function ghlRequest<T>(
  apiKey: string,
  path: string,
  options: GhlRequestOptions = {},
  isRetry = false,
): Promise<T> {
  const url = `${GHL_BASE_URL}${path.startsWith('/') ? path : `/${path}`}`
  const method = options.method ?? 'GET'

  logger.debug({ method, url }, '[ghl] request')

  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Version: options.version ?? GHL_API_VERSION,
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  })

  const text = await response.text()
  let data: unknown = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = { message: text }
    }
  }

  const topLevelKeys =
    data && typeof data === 'object' && !Array.isArray(data)
      ? Object.keys(data as object)
      : Array.isArray(data)
        ? ['<array>']
        : []

  logger.debug(
    { method, url, status: response.status, topLevelKeys },
    '[ghl] response',
  )

  if (!response.ok) {
    // Expired location token: re-mint from the agency grant and retry once.
    if (response.status === 401 && !isRetry) {
      const locationId = keyLocations.get(apiKey)
      if (locationId) {
        const fresh = await refreshLocationKey(locationId)
        if (fresh) return ghlRequest<T>(fresh, path, options, true)
      }
    }
    // A caller that asks whether something exists gets null for the statuses it names, not an error.
    if (options.nullOn?.includes(response.status)) return null as T
    const message =
      typeof data === 'object' && data !== null && 'message' in data
        ? String((data as { message?: unknown }).message)
        : `GHL API error (${response.status})`
    logger.error({ method, url, status: response.status, topLevelKeys, message }, '[ghl] request failed')
    throw new Error(message)
  }

  return data as T
}

/**
 * Extract an array of social accounts from whatever shape GHL returns.
 * GHL has returned accounts under several different keys across API versions:
 *   - data.results.accounts  (documented v1 shape)
 *   - data.accounts          (alternative v1)
 *   - data.data              (common v2 / LeadConnector pattern)
 *   - data itself as an array
 */
function extractAccountsFromResponse(data: unknown): GhlSocialAccount[] {
  if (!data || typeof data !== 'object') return []

  if (Array.isArray(data)) return data as GhlSocialAccount[]

  const d = data as Record<string, unknown>

  // Try known nested shapes first
  const candidates: unknown[] = [
    d.results && typeof d.results === 'object'
      ? (d.results as Record<string, unknown>).accounts
      : undefined,
    d.accounts,
    d.data,
    d.socialMediaAccounts,
    d.items,
  ]

  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) {
      return candidate as GhlSocialAccount[]
    }
  }

  // Return any non-empty array found under any key
  for (const val of Object.values(d)) {
    if (Array.isArray(val) && val.length > 0) {
      logger.warn(
        { foundUnderKeys: Object.keys(d).filter((k) => Array.isArray(d[k] as unknown)) },
        '[ghl] accounts found under unexpected key — parser needs updating',
      )
      return val as GhlSocialAccount[]
    }
  }

  return []
}

export async function listGhlAccounts(
  apiKey: string,
  locationId: string,
): Promise<GhlSocialAccount[]> {
  const data = await ghlRequest<unknown>(
    apiKey,
    `/social-media-posting/${locationId}/accounts`,
  )

  const accounts = extractAccountsFromResponse(data)

  if (accounts.length === 0) {
    const topLevelKeys =
      data && typeof data === 'object' && !Array.isArray(data)
        ? Object.keys(data as object)
        : Array.isArray(data)
          ? ['<array>']
          : ['<empty>']
    logger.warn(
      { locationId, topLevelKeys, rawDataType: typeof data },
      '[ghl] listGhlAccounts returned 0 accounts — check locationId and API key scopes',
    )
  } else {
    logger.info(
      {
        locationId,
        count: accounts.length,
        platforms: [...new Set(accounts.map((a) => a.platform).filter(Boolean))],
      },
      '[ghl] accounts loaded',
    )
  }

  return accounts
}

export interface CreateGhlPostInput {
  apiKey: string
  locationId: string
  userId: string
  accountIds: string[]
  summary: string
  type?: GhlPostType
  media?: GhlMediaItem[]
  status?: GhlPostStatus
  scheduleDate?: string
}

export interface CreateGhlPostResult {
  ghlPostId: string
  platformPostId?: string
  postUrl?: string
  status?: string
}

function extractPostId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const root = payload as Record<string, unknown>
  const results = root.results as Record<string, unknown> | undefined
  const post = (results?.post ?? root.post ?? root) as Record<string, unknown> | undefined
  if (!post) return null
  const id = post._id ?? post.id ?? post.postId
  return typeof id === 'string' ? id : null
}

export async function createGhlPost(input: CreateGhlPostInput): Promise<CreateGhlPostResult> {
  const body: Record<string, unknown> = {
    accountIds: input.accountIds,
    type: input.type ?? 'post',
    userId: input.userId,
    summary: input.summary,
    status: input.status ?? 'scheduled',
  }

  if (input.media?.length) {
    body.media = input.media
  }
  if (input.scheduleDate) {
    body.scheduleDate = input.scheduleDate
  }

  const data = await ghlRequest<Record<string, unknown>>(
    input.apiKey,
    `/social-media-posting/${input.locationId}/posts`,
    { method: 'POST', body },
  )

  const ghlPostId = extractPostId(data)
  if (!ghlPostId) {
    throw new Error('GHL did not return a post id')
  }

  const results = data.results as Record<string, unknown> | undefined
  const post = (results?.post ?? {}) as Record<string, unknown>

  return {
    ghlPostId,
    platformPostId: typeof post.postId === 'string' ? post.postId : undefined,
    postUrl: typeof post.postId === 'string' ? String(post.postId) : undefined,
    status: typeof post.status === 'string' ? post.status : undefined,
  }
}

export async function getGhlPost(
  apiKey: string,
  locationId: string,
  postId: string,
): Promise<Record<string, unknown>> {
  return ghlRequest<Record<string, unknown>>(
    apiKey,
    `/social-media-posting/${locationId}/posts/${postId}`,
  )
}

export interface EditGhlPostInput {
  apiKey: string
  locationId: string
  postId: string
  summary?: string
  media?: GhlMediaItem[]
  status?: GhlPostStatus
  scheduleDate?: string
}

export async function editGhlPost(input: EditGhlPostInput): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {}
  if (input.summary !== undefined) body.summary = input.summary
  if (input.media !== undefined) body.media = input.media
  if (input.status !== undefined) body.status = input.status
  if (input.scheduleDate !== undefined) body.scheduleDate = input.scheduleDate

  return ghlRequest<Record<string, unknown>>(
    input.apiKey,
    `/social-media-posting/${input.locationId}/posts/${input.postId}`,
    { method: 'PUT', body },
  )
}

export function getGhlOAuthStartUrl(platform: string): string {
  return `${GHL_BASE_URL}/social-media-posting/oauth/${platform}/start`
}

// ── Tags (smart-list audience source) ────────────────────────────────────────

/**
 * List location tags — used to populate the promotional-email "smart list"
 * picker. Endpoint is the documented Locations API:
 *   GET /locations/{locationId}/tags  →  { tags: [{ id, name, locationId }] }
 */
/** Create a location tag (idempotence is the caller's job via listGhlTags). */
export async function createGhlTag(apiKey: string, locationId: string, name: string): Promise<GhlTag> {
  const data = await ghlRequest<{ tag?: GhlTag } | GhlTag>(apiKey, `/locations/${locationId}/tags`, {
    method: 'POST',
    body: { name },
  })
  const tag = (data as { tag?: GhlTag }).tag ?? (data as GhlTag)
  logger.info({ locationId, name, id: tag.id }, '[ghl] tag created')
  return tag
}

export async function listGhlTags(apiKey: string, locationId: string): Promise<GhlTag[]> {
  const data = await ghlRequest<{ tags?: GhlTag[] } | GhlTag[]>(
    apiKey,
    `/locations/${locationId}/tags`,
  )
  const tags = Array.isArray(data) ? data : (data.tags ?? [])
  logger.info({ locationId, count: tags.length }, '[ghl] tags loaded')
  return tags
}

// ── Email campaigns (promotional email per published article) ────────────────
//
// Two-step Email Campaigns V2 flow (confirmed against a working production
// integration): (1) create a draft campaign with inline HTML, (2) schedule it
// with the tag audience + send time. GHL performs delivery.
//
// Paths (services.leadconnectorhq.com):
//   POST /emails/public/v2/locations/{locationId}/campaigns/email-campaign
//   POST /emails/public/v2/locations/{locationId}/campaigns/{campaignId}/schedule

const EMAIL_API_VERSION = '2021-07-28'

/** Sender/meta block duplicated into both create and schedule bodies. */
export interface GhlEmailMeta {
  subject: string
  fromName: string
  fromEmail: string
  previewText: string
}

export interface CreateGhlEmailCampaignInput {
  apiKey: string
  locationId: string
  /** Internal campaign name (not shown to recipients). */
  name: string
  meta: GhlEmailMeta
  /** Email-safe HTML body. */
  bodyHtml: string
  /** IANA timezone the schedule time is interpreted in. */
  timeZone: string
  /** GHL user id that owns the campaign. */
  userId: string
}

export interface CreateGhlEmailCampaignResult {
  campaignId: string
}

/** Pull a campaign id out of whatever shape GHL returns. */
function extractCampaignId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const root = payload as Record<string, unknown>
  const nested =
    (root.campaign as Record<string, unknown> | undefined) ??
    (root.data as Record<string, unknown> | undefined) ??
    root
  const id = nested?.id ?? nested?._id ?? nested?.campaignId ?? root.campaignId ?? root.id
  return typeof id === 'string' ? id : null
}

export async function createGhlEmailCampaign(
  input: CreateGhlEmailCampaignInput,
): Promise<CreateGhlEmailCampaignResult> {
  const { meta } = input
  const body = {
    name: input.name,
    subject: meta.subject,
    previewText: meta.previewText,
    fromName: meta.fromName,
    fromEmail: meta.fromEmail,
    editorType: 'html',
    editorContent: input.bodyHtml,
    timeZone: input.timeZone,
    userId: input.userId,
    emailMeta: {
      subject: meta.subject,
      fromName: meta.fromName,
      fromEmail: meta.fromEmail,
      previewText: meta.previewText,
    },
  }

  const data = await ghlRequest<Record<string, unknown>>(
    input.apiKey,
    `/emails/public/v2/locations/${input.locationId}/campaigns/email-campaign`,
    { method: 'POST', body, version: EMAIL_API_VERSION },
  )

  const campaignId = extractCampaignId(data)
  if (!campaignId) {
    throw new Error('GHL did not return an email campaign id')
  }
  return { campaignId }
}

export interface ScheduleGhlEmailCampaignInput {
  apiKey: string
  locationId: string
  campaignId: string
  meta: GhlEmailMeta
  /** Tag ids the campaign is sent to (the "smart list"). */
  tagIds: string[]
  timeZone: string
  userId: string
  /**
   * Local wall-clock send time, "YYYY-MM-DDTHH:mm:ss" with NO timezone suffix.
   * GHL interprets it in `timeZone` — passing a UTC `Z` string sends at the
   * wrong time. Use formatLocalSendAt() to build this from a UTC Date.
   */
  sendAt: string
}

/** Schedule a previously-created campaign to send to `tagIds` at `sendAt`. */
export async function scheduleGhlEmailCampaign(
  input: ScheduleGhlEmailCampaignInput,
): Promise<void> {
  const { meta } = input
  const body = {
    scheduleType: 'scheduled',
    timeZone: input.timeZone,
    userId: input.userId,
    emailMeta: {
      subject: meta.subject,
      fromName: meta.fromName,
      fromEmail: meta.fromEmail,
      previewText: meta.previewText,
    },
    recipients: {
      type: 'tag',
      tagIds: input.tagIds,
    },
    scheduleConfig: {
      sendAt: input.sendAt,
    },
  }

  await ghlRequest<unknown>(
    input.apiKey,
    `/emails/public/v2/locations/${input.locationId}/campaigns/${input.campaignId}/schedule`,
    { method: 'POST', body, version: EMAIL_API_VERSION },
  )
}

/**
 * Delete a campaign. Used to roll back a just-created draft when scheduling
 * fails, so failed publishes don't accumulate orphaned drafts in GHL.
 */
export async function deleteGhlEmailCampaign(
  apiKey: string,
  locationId: string,
  campaignId: string,
): Promise<void> {
  await ghlRequest<unknown>(
    apiKey,
    `/emails/public/v2/locations/${locationId}/campaigns/${campaignId}`,
    { method: 'DELETE', version: EMAIL_API_VERSION },
  )
}

/**
 * Format a UTC instant as GHL's local wall-clock send string
 * ("YYYY-MM-DDTHH:mm:ss", no suffix) in `timeZone`. GHL pairs this with the
 * `timeZone` field, so it must be the local representation, not UTC.
 */
export function formatLocalSendAt(utcDate: Date, timeZone: string): string {
  // 'sv-SE' natively formats as "YYYY-MM-DD HH:mm:ss"; swap the space for 'T'.
  const local = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(utcDate)
  return local.replace(' ', 'T')
}

// ── Contacts (lead-gen capture — leadgen plan Phase 3) ───────────────────────

export interface UpsertContactResult {
  contactId: string | null
  /** GHL's `new` flag: true when the upsert CREATED the contact, false when
   * it matched an existing one, null when the response omitted it. */
  isNew: boolean | null
}

/**
 * Upsert a contact and apply tags (GHL creates unknown tag names on the fly).
 * POST /contacts/upsert is the documented v2 path — dedupes by email when
 * present, otherwise by phone (chat-agent callbacks are often phone-first).
 * At least one of email/phone must be provided.
 */
export async function upsertGhlContact(
  apiKey: string,
  locationId: string,
  input: {
    email?: string
    tags: string[]
    source?: string
    firstName?: string
    lastName?: string
    phone?: string
    customFields?: { id: string; value: string }[]
  },
): Promise<UpsertContactResult> {
  if (!input.email && !input.phone) throw new Error('upsertGhlContact needs email or phone')
  const data = await ghlRequest<{ contact?: { id?: string }; new?: boolean }>(apiKey, '/contacts/upsert', {
    method: 'POST',
    body: {
      locationId,
      ...(input.email ? { email: input.email } : {}),
      tags: input.tags,
      ...(input.source ? { source: input.source } : {}),
      ...(input.firstName ? { firstName: input.firstName } : {}),
      ...(input.lastName ? { lastName: input.lastName } : {}),
      ...(input.phone ? { phone: input.phone } : {}),
      ...(input.customFields?.length ? { customFields: input.customFields } : {}),
    },
  })
  return { contactId: data.contact?.id ?? null, isNew: typeof data.new === 'boolean' ? data.new : null }
}

/** Location staff users (id, name, email, phone) — staff-contact provisioning. */
export async function listGhlLocationUsers(
  apiKey: string,
  locationId: string,
): Promise<{ id: string; firstName?: string; lastName?: string; email?: string; phone?: string }[]> {
  const data = await ghlRequest<{ users?: { id: string; firstName?: string; lastName?: string; email?: string; phone?: string }[] }>(
    apiKey,
    `/users/?locationId=${encodeURIComponent(locationId)}`,
    { method: 'GET' },
  )
  return data.users ?? []
}

/** Patch fields onto an existing contact (chat-agent convergence flow). */
export async function updateGhlContact(
  apiKey: string,
  contactId: string,
  fields: { email?: string; firstName?: string; lastName?: string; phone?: string; customFields?: { id: string; value: string }[] },
): Promise<void> {
  await ghlRequest<unknown>(apiKey, `/contacts/${contactId}`, {
    method: 'PUT',
    body: {
      ...(fields.email ? { email: fields.email } : {}),
      ...(fields.firstName ? { firstName: fields.firstName } : {}),
      ...(fields.lastName ? { lastName: fields.lastName } : {}),
      ...(fields.phone ? { phone: fields.phone } : {}),
      ...(fields.customFields?.length ? { customFields: fields.customFields } : {}),
    },
  })
}

/** Add tags to an existing contact (convergence path — never re-upserts). */
export async function addGhlContactTags(apiKey: string, contactId: string, tags: string[]): Promise<void> {
  if (!tags.length) return
  await ghlRequest<unknown>(apiKey, `/contacts/${contactId}/tags`, {
    method: 'POST',
    body: { tags },
  })
}

/** Find a contact by phone (GHL duplicate-search endpoint) — used to follow
 * a third party's number CHANGE to the contact their old number created. */
export async function findGhlContactIdByPhone(
  apiKey: string,
  locationId: string,
  phone: string,
): Promise<string | null> {
  try {
    const data = await ghlRequest<{ contact?: { id?: string } }>(
      apiKey,
      `/contacts/search/duplicate?locationId=${encodeURIComponent(locationId)}&number=${encodeURIComponent(phone)}`,
    )
    return data.contact?.id ?? null
  } catch {
    return null
  }
}

/** Remove tags — used to re-arm tag-triggered workflows (remove + re-add). */
export async function removeGhlContactTags(apiKey: string, contactId: string, tags: string[]): Promise<void> {
  if (!tags.length) return
  await ghlRequest<unknown>(apiKey, `/contacts/${contactId}/tags`, {
    method: 'DELETE',
    body: { tags },
  })
}

/**
 * Attach a note to a contact — the chat-agent callback summary lands here so
 * the front desk opens the contact and sees the conversation context
 * (decision C).
 */
export async function createGhlContactNote(apiKey: string, contactId: string, body: string): Promise<void> {
  await ghlRequest<unknown>(apiKey, `/contacts/${contactId}/notes`, {
    method: 'POST',
    body: { body: body.slice(0, 5000) },
  })
}

/** A contact's phone number — null when absent or unreadable (owner-mute
 *  check fails open: no phone, no match, normal handling). */
export async function getGhlContactPhone(apiKey: string, contactId: string): Promise<string | null> {
  try {
    const data = await ghlRequest<{ contact?: { phone?: string | null } }>(apiKey, `/contacts/${contactId}`)
    return data.contact?.phone ?? null
  } catch {
    return null
  }
}

/** WhatsApp DND state of a contact — the clinic-visible mute marker.
 *  null = contact unreadable (fail open on the guard's unmute check). */
export async function getGhlContactWhatsAppDnd(apiKey: string, contactId: string): Promise<boolean | null> {
  try {
    const data = await ghlRequest<{ contact?: { dndSettings?: Record<string, { status?: string }> } }>(
      apiKey,
      `/contacts/${contactId}`,
    )
    return data.contact ? data.contact.dndSettings?.WhatsApp?.status === 'active' : null
  } catch {
    return null
  }
}

/** Set channel-scoped DND (WhatsApp) on a contact — merges existing settings
 *  so other channels' DND state is preserved. */
export async function setGhlContactWhatsAppDnd(apiKey: string, contactId: string, message: string): Promise<boolean> {
  try {
    const data = await ghlRequest<{ contact?: { dndSettings?: Record<string, unknown> } }>(
      apiKey,
      `/contacts/${contactId}`,
    )
    const dndSettings = {
      ...(data.contact?.dndSettings ?? {}),
      WhatsApp: { status: 'active', message: message.slice(0, 160), code: '' },
    }
    await ghlRequest<unknown>(apiKey, `/contacts/${contactId}`, { method: 'PUT', body: { dndSettings } })
    return true
  } catch (err) {
    logger.warn({ err, contactId }, '[ghl] WhatsApp DND set failed')
    return false
  }
}

/**
 * Resolve the "Guide Link" contact custom field id for a location (snapshot
 * asset, 2026-07-28: the single per-contact field the nurture email merges —
 * matched case-insensitively on key/name containing "guide_link"/"guide link").
 * Cached per location; null when the field doesn't exist (older snapshots).
 */
const guideLinkFieldCache = new Map<string, { id: string | null; at: number }>()
const GUIDE_LINK_CACHE_MS = 15 * 60 * 1000

export async function getGuideLinkFieldId(apiKey: string, locationId: string): Promise<string | null> {
  const hit = guideLinkFieldCache.get(locationId)
  if (hit && Date.now() - hit.at < GUIDE_LINK_CACHE_MS) return hit.id
  try {
    const data = await ghlRequest<{ customFields?: { id: string; name?: string; fieldKey?: string }[] }>(
      apiKey,
      `/locations/${locationId}/customFields`,
      { method: 'GET' },
    )
    const match = (data.customFields ?? []).find((f) => {
      const key = (f.fieldKey ?? '').toLowerCase()
      const name = (f.name ?? '').toLowerCase()
      return key.includes('guide_link') || name.replace(/\s+/g, '_') === 'guide_link' || name === 'guide link'
    })
    const id = match?.id ?? null
    guideLinkFieldCache.set(locationId, { id, at: Date.now() })
    return id
  } catch {
    return hit?.id ?? null
  }
}

/**
 * Resolve (or CREATE) the "Chat Summary" contact custom field for a location —
 * the chat-agent callback writes its summary here so snapshot workflows can
 * merge it into the front-desk notification ({{contact.chat_summary}}).
 * Find-or-create means no snapshot dependency; cached per location.
 */
const chatSummaryFieldCache = new Map<string, { id: string | null; at: number }>()

const bookingTimeFieldCache = new Map<string, { id: string | null; at: number }>()

/**
 * "Booking Time" contact custom field (find-or-create, cached): written at
 * book time with the human-readable slot so the TAG-triggered email
 * confirmation workflow can merge {{contact.booking_time}} — tag workflows
 * have no appointment merge-field context.
 */
export async function getBookingTimeFieldId(apiKey: string, locationId: string): Promise<string | null> {
  const hit = bookingTimeFieldCache.get(locationId)
  if (hit && Date.now() - hit.at < GUIDE_LINK_CACHE_MS) return hit.id
  try {
    const data = await ghlRequest<{ customFields?: { id: string; name?: string; fieldKey?: string }[] }>(
      apiKey,
      `/locations/${locationId}/customFields`,
      { method: 'GET' },
    )
    let match = (data.customFields ?? []).find((f) => {
      const key = (f.fieldKey ?? '').toLowerCase()
      const name = (f.name ?? '').toLowerCase()
      return key.includes('booking_time') || name.replace(/\s+/g, '_') === 'booking_time'
    })
    if (!match) {
      const created = await ghlRequest<{ customField?: { id: string } }>(
        apiKey,
        `/locations/${locationId}/customFields`,
        { method: 'POST', body: { name: 'Booking Time', dataType: 'TEXT' } },
      )
      match = created.customField ? { id: created.customField.id } : undefined
    }
    const id = match?.id ?? null
    bookingTimeFieldCache.set(locationId, { id, at: Date.now() })
    return id
  } catch {
    bookingTimeFieldCache.set(locationId, { id: null, at: Date.now() })
    return null
  }
}

export async function getChatSummaryFieldId(apiKey: string, locationId: string): Promise<string | null> {
  const hit = chatSummaryFieldCache.get(locationId)
  if (hit && Date.now() - hit.at < GUIDE_LINK_CACHE_MS) return hit.id
  try {
    const data = await ghlRequest<{ customFields?: { id: string; name?: string; fieldKey?: string }[] }>(
      apiKey,
      `/locations/${locationId}/customFields`,
      { method: 'GET' },
    )
    let match = (data.customFields ?? []).find((f) => {
      const key = (f.fieldKey ?? '').toLowerCase()
      const name = (f.name ?? '').toLowerCase()
      return key.includes('chat_summary') || name.replace(/\s+/g, '_') === 'chat_summary'
    })
    if (!match) {
      const created = await ghlRequest<{ customField?: { id: string } }>(
        apiKey,
        `/locations/${locationId}/customFields`,
        { method: 'POST', body: { name: 'Chat Summary', dataType: 'LARGE_TEXT' } },
      )
      match = created.customField ? { id: created.customField.id } : undefined
    }
    const id = match?.id ?? null
    chatSummaryFieldCache.set(locationId, { id, at: Date.now() })
    return id
  } catch {
    return hit?.id ?? null
  }
}

const callbackTimeFieldCache = new Map<string, { id: string | null; at: number }>()

/** Find-or-create the "Callback Preferred Time" custom field (voice-sms plan
 *  §5) — the snapshot notification workflow merges
 *  {{contact.callback_preferred_time}} into the front-desk SMS. */
export async function getCallbackTimeFieldId(apiKey: string, locationId: string): Promise<string | null> {
  const hit = callbackTimeFieldCache.get(locationId)
  if (hit && Date.now() - hit.at < GUIDE_LINK_CACHE_MS) return hit.id
  try {
    const data = await ghlRequest<{ customFields?: { id: string; name?: string; fieldKey?: string }[] }>(
      apiKey,
      `/locations/${locationId}/customFields`,
      { method: 'GET' },
    )
    let match = (data.customFields ?? []).find((f) => {
      const key = (f.fieldKey ?? '').toLowerCase()
      const name = (f.name ?? '').toLowerCase()
      return key.includes('callback_preferred_time') || name.replace(/\s+/g, '_') === 'callback_preferred_time'
    })
    if (!match) {
      const created = await ghlRequest<{ customField?: { id: string } }>(
        apiKey,
        `/locations/${locationId}/customFields`,
        { method: 'POST', body: { name: 'Callback Preferred Time', dataType: 'TEXT' } },
      )
      match = created.customField ? { id: created.customField.id } : undefined
    }
    const id = match?.id ?? null
    callbackTimeFieldCache.set(locationId, { id, at: Date.now() })
    return id
  } catch {
    return hit?.id ?? null
  }
}

/**
 * Upsert a LOCATION custom value by name (list → update-or-create) — unlike a
 * blind POST this never duplicates on re-runs. Write requires the
 * customValues.write scope (user bumping the app scope, 2026-07-28); until the
 * grant carries it, the write 4xxs and the caller's warn-log is the signal.
 */
export async function upsertGhlCustomValue(
  apiKey: string,
  locationId: string,
  name: string,
  value: string,
): Promise<boolean> {
  const list = await ghlRequest<{ customValues?: { id: string; name?: string }[] }>(
    apiKey,
    `/locations/${locationId}/customValues`,
    { method: 'GET' },
  )
  const existing = (list.customValues ?? []).find((v) => (v.name ?? '').toLowerCase() === name.toLowerCase())
  const path = existing
    ? `/locations/${locationId}/customValues/${existing.id}`
    : `/locations/${locationId}/customValues`
  await ghlRequest(apiKey, path, { method: existing ? 'PUT' : 'POST', body: { name, value } })
  return true
}

// ── Trigger links (QR review card, leadgen plan Phase F option C) ────────────

export interface GhlTriggerLink {
  id: string
  name: string
  redirectTo?: string
  fieldKey?: string
}

/** List the location's trigger links; returns [] on any failure (defensive). */
export async function listTriggerLinks(apiKey: string, locationId: string): Promise<GhlTriggerLink[]> {
  try {
    const data = await ghlRequest<{ links?: GhlTriggerLink[] }>(apiKey, `/links/?locationId=${locationId}`)
    return data.links ?? []
  } catch {
    return []
  }
}

/** Point a trigger link at a new destination (the clinic's Google review deep link). */
export async function updateTriggerLink(
  apiKey: string,
  linkId: string,
  name: string,
  redirectTo: string,
): Promise<boolean> {
  try {
    await ghlRequest(apiKey, `/links/${linkId}`, { method: 'PUT', body: { name, redirectTo } })
    return true
  } catch {
    return false
  }
}

/* ── Conversations (marketing contact form → GHL inbox) ───────────────────── */

/** Find the contact's conversation or create one. Returns null on failure. */
export async function findOrCreateGhlConversation(
  apiKey: string,
  locationId: string,
  contactId: string,
): Promise<string | null> {
  try {
    const found = await ghlRequest<{ conversations?: { id: string }[] }>(
      apiKey,
      `/conversations/search?locationId=${encodeURIComponent(locationId)}&contactId=${encodeURIComponent(contactId)}`,
    )
    if (found.conversations?.length) return found.conversations[0].id
  } catch {
    // fall through to create
  }
  try {
    const created = await ghlRequest<{ conversation?: { id: string }; id?: string }>(apiKey, '/conversations/', {
      method: 'POST',
      body: { locationId, contactId },
    })
    return created.conversation?.id ?? created.id ?? null
  } catch {
    return null
  }
}

/**
 * Log an INBOUND message on a conversation so it lands in the GHL inbox like
 * a visitor-sent message. Returns false when the API refuses (some message
 * types need a registered conversation provider) — callers fall back to a
 * contact note.
 */
export async function addGhlInboundMessage(
  apiKey: string,
  conversationId: string,
  message: string,
): Promise<boolean> {
  try {
    await ghlRequest(apiKey, '/conversations/messages/inbound', {
      method: 'POST',
      body: { type: 'SMS', conversationId, message, direction: 'inbound' },
    })
    return true
  } catch {
    return false
  }
}

/** Contact tags (DM agent: ai-off human-takeover check). Empty array on failure. */
export async function getGhlContactTags(apiKey: string, contactId: string): Promise<string[]> {
  try {
    const data = await ghlRequest<{ contact?: { tags?: string[] } }>(apiKey, `/contacts/${contactId}`)
    return data.contact?.tags ?? []
  } catch {
    return []
  }
}

/** Name and phone the CRM already holds for a contact (the WhatsApp profile name, the number they wrote from). */
export async function getGhlContactBasics(apiKey: string, contactId: string): Promise<{ name: string | null; phone: string | null; email?: string | null }> {
  try {
    const data = await ghlRequest<{ contact?: { firstName?: string | null; lastName?: string | null; contactName?: string | null; name?: string | null; phone?: string | null; email?: string | null } }>(apiKey, `/contacts/${contactId}`)
    const c = data.contact ?? {}
    const name = [c.firstName, c.lastName].filter((x) => typeof x === 'string' && x.trim()).join(' ').trim() || (c.contactName ?? c.name ?? '').trim()
    return { name: name || null, phone: typeof c.phone === 'string' && c.phone.trim() ? c.phone.trim() : null, email: typeof c.email === 'string' && c.email.trim() ? c.email.trim() : null }
  } catch {
    return { name: null, phone: null, email: null }
  }
}

/**
 * Resolve a contact's most recent conversation channel (FB/IG/SMS type
 * string) — used by the DM agent when the workflow payload carries no
 * message_type (the Customer Replied builder exposes no such field,
 * 2026-09-09). Returns the raw type/lastMessageType string or null.
 */
export async function findGhlConversationChannel(
  apiKey: string,
  locationId: string,
  contactId: string,
): Promise<string | null> {
  try {
    const data = await ghlRequest<{ conversations?: { type?: string; lastMessageType?: string }[] }>(
      apiKey,
      `/conversations/search?locationId=${encodeURIComponent(locationId)}&contactId=${encodeURIComponent(contactId)}`,
    )
    const conv = (data.conversations ?? [])[0]
    return conv?.lastMessageType ?? conv?.type ?? null
  } catch {
    return null
  }
}

export interface GhlThreadMessage {
  direction: string | null
  body: string | null
  dateAdded: string | null
  messageType: string | null
  /** Where the CRM says the message came from: 'workflow' for an automation, 'app' for everything else. */
  source: string | null
  /** Delivery status; a 'failed' message never reached the person. */
  status: string | null
}

/**
 * Recent messages of the contact's conversation, newest last (DM gate's
 * owner-active check, 2026-11-12). Empty on any failure — the gate treats
 * an unreadable thread as "owner not active".
 */
export async function fetchGhlThreadForContact(
  apiKey: string,
  locationId: string,
  contactId: string,
  limit = 30,
): Promise<GhlThreadMessage[]> {
  try {
    const found = await ghlRequest<{ conversations?: { id: string }[] }>(
      apiKey,
      `/conversations/search?locationId=${encodeURIComponent(locationId)}&contactId=${encodeURIComponent(contactId)}`,
    )
    const conv = found.conversations?.[0]
    if (!conv) return []
    const data = await ghlRequest<{ messages?: { messages?: unknown[] } | unknown[] }>(
      apiKey,
      `/conversations/${encodeURIComponent(conv.id)}/messages?limit=${limit}`,
    )
    const raw = Array.isArray(data.messages) ? data.messages : (data.messages?.messages ?? [])
    const out: GhlThreadMessage[] = []
    for (const m of raw) {
      if (!m || typeof m !== 'object') continue
      const r = m as Record<string, unknown>
      out.push({
        direction: typeof r.direction === 'string' ? r.direction : null,
        body: typeof r.body === 'string' ? r.body : null,
        dateAdded: typeof r.dateAdded === 'string' ? r.dateAdded : null,
        messageType: typeof r.messageType === 'string' ? r.messageType : typeof r.type === 'string' ? r.type : null,
        source: typeof r.source === 'string' ? r.source : null,
        status: typeof r.status === 'string' ? r.status : null,
      })
    }
    return out.reverse()
  } catch (err) {
    // Until 2026-12-07 this was silent: the owner rule then ran blind (nobody seems to have written by hand, so
    // the assistant answers) and nothing showed that it had.
    logger.warn(
      { locationId, contactId, err: err instanceof Error ? err.message : String(err) },
      '[ghl] thread could not be read: the owner rule cannot see who wrote in it, the assistant will answer',
    )
    return []
  }
}

/** Send an outbound conversation message on a native channel (IG/FB/SMS…). */
/** SMS send that returns the message id (self-test probe needs to poll the
 * delivery status; the boolean wrapper below stays for fire-and-forget). */
export async function sendGhlSmsGetMessageId(
  apiKey: string,
  contactId: string,
  message: string,
): Promise<string | null> {
  const data = await ghlRequest<{ messageId?: string; message?: { id?: string } }>(apiKey, '/conversations/messages', {
    method: 'POST',
    body: { type: 'SMS', contactId, message },
  })
  return data.messageId ?? data.message?.id ?? null
}

/** Carrier-level delivery status for one message (delivered | failed | …). */
export async function getGhlMessageStatus(
  apiKey: string,
  messageId: string,
): Promise<{ status: string | null; error: string | null }> {
  const data = await ghlRequest<{ message?: { status?: string; meta?: { error?: string } } } & { status?: string; meta?: { error?: string } }>(
    apiKey,
    `/conversations/messages/${encodeURIComponent(messageId)}`,
  )
  const m = data.message ?? data
  return { status: m.status ?? null, error: m.meta?.error ?? null }
}

export async function sendGhlConversationMessage(
  apiKey: string,
  opts: { type: string; contactId: string; message: string },
): Promise<boolean> {
  try {
    await ghlRequest(apiKey, '/conversations/messages', {
      method: 'POST',
      body: { type: opts.type, contactId: opts.contactId, message: opts.message },
    })
    return true
  } catch {
    return false
  }
}

// ── Calendars (missed-call sweep Part 4a: voice-agent direct booking) ───────
// The Calendars API family pins Version 2021-04-15.

const CALENDARS_VERSION = '2021-04-15'

export interface GhlCalendar {
  id: string
  name: string
  isActive?: boolean
  calendarType?: string
}

export async function listGhlCalendars(apiKey: string, locationId: string): Promise<GhlCalendar[]> {
  const data = await ghlRequest<{ calendars?: GhlCalendar[] }>(
    apiKey,
    `/calendars/?locationId=${encodeURIComponent(locationId)}`,
    { version: CALENDARS_VERSION },
  )
  return data.calendars ?? []
}

/** Calendar availability config (agent "how late does X run" lines, 2026-11-05):
 *  weekly open-hours blocks + slot duration. Null on any failure — the
 *  caller simply omits the service-hours line. */
export interface GhlCalendarConfig {
  /** 0=Sunday … 6=Saturday, per GHL's openHours daysOfTheWeek. */
  openHours: Array<{ daysOfTheWeek: number[]; hours: Array<{ openHour: number; openMinute: number; closeHour: number; closeMinute: number }> }>
  slotDurationMinutes: number | null
}

export async function getGhlCalendarConfig(apiKey: string, calendarId: string): Promise<GhlCalendarConfig | null> {
  try {
    const data = await ghlRequest<{ calendar?: Record<string, unknown> }>(
      apiKey,
      `/calendars/${encodeURIComponent(calendarId)}`,
      { version: CALENDARS_VERSION },
    )
    const cal = data.calendar
    if (!cal) return null
    const rawHours = Array.isArray(cal.openHours) ? (cal.openHours as GhlCalendarConfig['openHours']) : []
    const dur = typeof cal.slotDuration === 'number' && cal.slotDuration > 0 ? cal.slotDuration : null
    const unit = typeof cal.slotDurationUnit === 'string' ? cal.slotDurationUnit : 'mins'
    return {
      openHours: rawHours,
      slotDurationMinutes: dur === null ? null : unit === 'hours' ? dur * 60 : dur,
    }
  } catch {
    return null
  }
}

/** Appointment count across ALL the location's calendars in [startMs, endMs],
 *  cancelled excluded (AI Employee dashboard "Practice" band). Null = the
 *  listing failed; per-calendar failures just skip that calendar. */
export async function countGhlAppointments(
  apiKey: string,
  locationId: string,
  startMs: number,
  endMs: number,
): Promise<number | null> {
  let calendars: GhlCalendar[]
  try {
    calendars = await listGhlCalendars(apiKey, locationId)
  } catch {
    return null
  }
  let count = 0
  for (const cal of calendars) {
    if (cal.isActive === false) continue
    try {
      const data = await ghlRequest<{ events?: { appointmentStatus?: string }[] }>(
        apiKey,
        `/calendars/events?locationId=${encodeURIComponent(locationId)}&calendarId=${encodeURIComponent(cal.id)}&startTime=${startMs}&endTime=${endMs}`,
        { version: CALENDARS_VERSION },
      )
      count += (data.events ?? []).filter((e) => e.appointmentStatus !== 'cancelled').length
    } catch {
      // one calendar failing should not blank the whole stat
    }
  }
  return count
}

/** Booked events on one calendar in [startMs, endMs] (exclusiveWith filter). */
export async function listGhlCalendarEvents(
  apiKey: string,
  locationId: string,
  calendarId: string,
  startMs: number,
  endMs: number,
): Promise<{ startTime: string; endTime: string; appointmentStatus?: string }[]> {
  const data = await ghlRequest<{ events?: { startTime?: string; endTime?: string; appointmentStatus?: string }[] }>(
    apiKey,
    `/calendars/events?locationId=${encodeURIComponent(locationId)}&calendarId=${encodeURIComponent(calendarId)}&startTime=${startMs}&endTime=${endMs}`,
    { version: CALENDARS_VERSION },
  )
  return (data.events ?? []).filter(
    (e): e is { startTime: string; endTime: string; appointmentStatus?: string } =>
      typeof e.startTime === 'string' && typeof e.endTime === 'string',
  )
}

/** Unread-conversation count for the location (AI Employee dashboard). */
export async function countUnreadGhlConversations(apiKey: string, locationId: string): Promise<number | null> {
  try {
    const data = await ghlRequest<{ total?: number }>(
      apiKey,
      `/conversations/search?locationId=${encodeURIComponent(locationId)}&status=unread&limit=1`,
    )
    return typeof data.total === 'number' ? data.total : null
  } catch {
    return null
  }
}

/** A team member of a calendar, with the name the CRM has for that user. */
export interface GhlCalendarMember {
  userId: string
  name: string
  firstName: string
  lastName: string
}

/**
 * The team members of one calendar, each with the CRM user's name (read only: the calendar and the location's
 * users). Empty on any failure; the caller then treats the calendar as having no practitioners to ask for.
 */
export async function getGhlCalendarTeam(apiKey: string, locationId: string, calendarId: string): Promise<GhlCalendarMember[]> {
  try {
    const cal = await ghlRequest<{ calendar?: { teamMembers?: Array<{ userId?: string }> } }>(apiKey, `/calendars/${encodeURIComponent(calendarId)}`, { version: CALENDARS_VERSION })
    const ids = (cal.calendar?.teamMembers ?? []).map((m) => m.userId).filter((id): id is string => typeof id === 'string' && id.length > 0)
    if (ids.length < 2) return []
    const data = await ghlRequest<{ users?: Array<{ id?: string; name?: string; firstName?: string; lastName?: string }> }>(apiKey, `/users/?locationId=${encodeURIComponent(locationId)}`)
    const out: GhlCalendarMember[] = []
    for (const id of ids) {
      const u = (data.users ?? []).find((x) => x.id === id)
      const firstName = (u?.firstName ?? '').trim()
      const lastName = (u?.lastName ?? '').trim()
      const name = (u?.name ?? '').trim() || [firstName, lastName].filter(Boolean).join(' ')
      if (name) out.push({ userId: id, name, firstName, lastName })
    }
    return out
  } catch {
    return []
  }
}

/**
 * Free slots for a calendar window, flattened + sorted ascending. GHL returns
 * `{ "<date>": { slots: ["<iso-with-offset>", …] }, traceId }`; the timezone
 * parameter localizes the slot strings. Conflict-checking against synced
 * external calendars (e.g. the clinic's Google Calendar via GHL's native
 * two-way sync) happens on GHL's side — verified per the plan's build gate.
 */
export async function getGhlFreeSlots(
  apiKey: string,
  calendarId: string,
  startMs: number,
  endMs: number,
  timezone?: string,
  /** One team member of the calendar: only that member's free times (a named practitioner). */
  userId?: string | null,
): Promise<string[]> {
  const tz = timezone ? `&timezone=${encodeURIComponent(timezone)}` : ''
  const member = userId ? `&userId=${encodeURIComponent(userId)}` : ''
  const data = await ghlRequest<Record<string, { slots?: string[] } | string>>(
    apiKey,
    `/calendars/${encodeURIComponent(calendarId)}/free-slots?startDate=${startMs}&endDate=${endMs}${tz}${member}`,
    { version: CALENDARS_VERSION },
  )
  const slots: string[] = []
  for (const [key, value] of Object.entries(data)) {
    if (key === 'traceId' || typeof value === 'string') continue
    for (const s of value?.slots ?? []) slots.push(s)
  }
  return slots.sort()
}

export interface GhlAppointmentInput {
  calendarId: string
  locationId: string
  contactId: string
  /** ISO start with offset, exactly as the free-slots endpoint returned it. */
  startTime: string
  title?: string
  /** The team member the appointment is for (a practitioner the visitor asked for). Without it the calendar assigns one. */
  assignedUserId?: string | null
}

export async function createGhlAppointment(
  apiKey: string,
  input: GhlAppointmentInput,
): Promise<{ id: string | null }> {
  const data = await ghlRequest<{ id?: string; event?: { id?: string } }>(apiKey, '/calendars/events/appointments', {
    method: 'POST',
    version: CALENDARS_VERSION,
    body: {
      calendarId: input.calendarId,
      locationId: input.locationId,
      contactId: input.contactId,
      startTime: input.startTime,
      ...(input.title ? { title: input.title.slice(0, 200) } : {}),
      ...(input.assignedUserId ? { assignedUserId: input.assignedUserId } : {}),
      appointmentStatus: 'confirmed',
    },
  })
  return { id: data.id ?? data.event?.id ?? null }
}

const namedFieldCache = new Map<string, { id: string | null; at: number }>()
/**
 * A contact custom field by its name, found or created (cached per location): the family-booking fields
 * "Booking Patient", "Guardian", "Guardian Phone" and "Family Members" (plan muse-connector).
 */
export async function getContactFieldIdByName(apiKey: string, locationId: string, name: string): Promise<string | null> {
  const cacheKey = `${locationId}:${name.toLowerCase()}`
  const hit = namedFieldCache.get(cacheKey)
  if (hit && Date.now() - hit.at < GUIDE_LINK_CACHE_MS) return hit.id
  try {
    const data = await ghlRequest<{ customFields?: { id: string; name?: string; fieldKey?: string }[] }>(apiKey, `/locations/${locationId}/customFields`, { method: 'GET' })
    const slug = name.toLowerCase().replace(/\s+/g, '_')
    let match = (data.customFields ?? []).find((f) => (f.name ?? '').toLowerCase() === name.toLowerCase() || (f.fieldKey ?? '').toLowerCase().replace(/^contact\./, '') === slug)
    if (!match) {
      const created = await ghlRequest<{ customField?: { id: string } }>(apiKey, `/locations/${locationId}/customFields`, { method: 'POST', body: { name, dataType: 'TEXT' } })
      match = created.customField ? { id: created.customField.id } : undefined
    }
    const id = match?.id ?? null
    namedFieldCache.set(cacheKey, { id, at: Date.now() })
    return id
  } catch {
    namedFieldCache.set(cacheKey, { id: null, at: Date.now() })
    return null
  }
}

const workflowNamesCache = new Map<string, { names: string[]; at: number }>()
/** The names of the location's PUBLISHED automations (cached ten minutes; empty on any failure). Read only. */
export async function listPublishedGhlWorkflowNames(apiKey: string, locationId: string): Promise<string[]> {
  const hit = workflowNamesCache.get(locationId)
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.names
  let names: string[] = []
  try {
    const data = await ghlRequest<{ workflows?: Array<{ name?: string; status?: string }> }>(apiKey, `/workflows/?locationId=${encodeURIComponent(locationId)}`)
    names = (data.workflows ?? []).filter((w) => w.status === 'published' && typeof w.name === 'string').map((w) => w.name as string)
  } catch {
    names = []
  }
  workflowNamesCache.set(locationId, { names, at: Date.now() })
  return names
}

/** A contact without a phone number or an email address: a family member booked by a parent (plan muse-connector). */
export async function createGhlContactWithoutReach(
  apiKey: string,
  locationId: string,
  input: { firstName?: string; lastName?: string; tags: string[]; source?: string; customFields?: { id: string; value: string }[] },
): Promise<string | null> {
  const data = await ghlRequest<{ contact?: { id?: string } }>(apiKey, '/contacts/', {
    method: 'POST',
    body: {
      locationId,
      ...(input.firstName ? { firstName: input.firstName } : {}),
      ...(input.lastName ? { lastName: input.lastName } : {}),
      tags: input.tags,
      ...(input.source ? { source: input.source } : {}),
      ...(input.customFields?.length ? { customFields: input.customFields } : {}),
    },
  })
  return data.contact?.id ?? null
}

/** The value of one custom field of a contact, or null. Read only. */
export async function getGhlContactFieldValue(apiKey: string, contactId: string, fieldId: string): Promise<string | null> {
  try {
    const data = await ghlRequest<{ contact?: { customFields?: Array<{ id?: string; value?: unknown }> } }>(apiKey, `/contacts/${contactId}`)
    const v = (data.contact?.customFields ?? []).find((f) => f.id === fieldId)?.value
    return typeof v === 'string' && v.trim() ? v.trim() : null
  } catch {
    return null
  }
}

/** One appointment as the CRM calendar holds it: whether it still exists, its status, who has it. Read only. */
export async function getGhlAppointmentState(apiKey: string, eventId: string): Promise<{ found: boolean; status: string | null; assignedUserId: string | null }> {
  const data = await ghlRequest<{ appointment?: { appointmentStatus?: string | null; assignedUserId?: string | null; deleted?: boolean } } | null>(
    apiKey,
    `/calendars/events/appointments/${encodeURIComponent(eventId)}`,
    { version: CALENDARS_VERSION, nullOn: [400, 404, 422] },
  )
  const a = data?.appointment
  if (!a || a.deleted) return { found: false, status: null, assignedUserId: null }
  return { found: true, status: a.appointmentStatus ?? null, assignedUserId: a.assignedUserId ?? null }
}

/** The team member an appointment is assigned to (null when the CRM names none). Read only. */
export async function getGhlAppointmentAssignee(apiKey: string, eventId: string): Promise<string | null> {
  const data = await ghlRequest<{ appointment?: { assignedUserId?: string | null } }>(apiKey, `/calendars/events/appointments/${encodeURIComponent(eventId)}`, {
    version: CALENDARS_VERSION,
  })
  return data.appointment?.assignedUserId ?? null
}

/** Delete one calendar event (demo cleanup cron). 404s are swallowed by callers. */
export async function deleteGhlCalendarEvent(apiKey: string, eventId: string): Promise<void> {
  await ghlRequest<unknown>(apiKey, `/calendars/events/${encodeURIComponent(eventId)}`, {
    method: 'DELETE',
    version: CALENDARS_VERSION,
  })
}

// ── Conversations for the client AI connector (plan phase 3, 2026-12-28) ─────────────────────────────────────────
// Field names read from the CRM's own interface description on 2026-12-28 (search conversations, messages of a
// conversation, send a new message). Unlike the helpers above, these THROW on a failure: the connector must be
// able to tell "nothing there" from "could not be read".

export interface GhlConversationSummary {
  id: string
  contactId: string | null
  name: string | null
  lastMessageBody: string | null
  /** Milliseconds since 1970, as the CRM gives it. */
  lastMessageDate: number | null
  lastMessageDirection: string | null
  lastMessageType: string | null
  type: string | null
  unreadCount: number
}

/** The location's conversations, newest message first. `id` narrows to one conversation (and proves it is this location's). */
export async function searchGhlConversations(apiKey: string, locationId: string, opts: { status?: 'unread' | 'all'; limit?: number; id?: string } = {}): Promise<GhlConversationSummary[]> {
  const q = new URLSearchParams({ locationId, limit: String(Math.min(100, Math.max(1, opts.limit ?? 20))), sortBy: 'last_message_date', sort: 'desc' })
  if (opts.status) q.set('status', opts.status)
  if (opts.id) q.set('id', opts.id)
  const data = await ghlRequest<{ conversations?: Array<Record<string, unknown>> }>(apiKey, `/conversations/search?${q.toString()}`)
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
  return (data.conversations ?? [])
    .filter((c) => typeof c.id === 'string')
    .map((c) => ({
      id: c.id as string,
      contactId: text(c.contactId),
      name: text(c.fullName) ?? text(c.contactName),
      lastMessageBody: text(c.lastMessageBody),
      lastMessageDate: typeof c.lastMessageDate === 'number' ? c.lastMessageDate : null,
      lastMessageDirection: text(c.lastMessageDirection),
      lastMessageType: text(c.lastMessageType),
      type: text(c.type),
      unreadCount: typeof c.unreadCount === 'number' ? c.unreadCount : 0,
    }))
}

/** A message as the connector reads it: with its id, and for an email the ids of the emails it stands for and their subject. */
export interface GhlConversationMessage extends GhlThreadMessage {
  id: string | null
  /** An email entry stands for one or more emails of a thread; the last id is the newest (CRM: meta.email.messageIds). */
  emailMessageIds: string[]
  subject: string | null
}

/**
 * One entry of a conversation's message list, as the connector reads it. Pure.
 *
 * Who wrote: a text or a direct message carries `direction` on the entry itself. An EMAIL entry does not: the CRM
 * puts it under `meta.email.direction` (seen on the first incoming email of the demo account, 2026-12-29: an entry
 * with no `direction` and no `body` of its own). Reading only the entry's own field made every incoming email look
 * like the practice's, so a reply to it was refused.
 */
export function conversationMessageOf(m: unknown): GhlConversationMessage | null {
  if (!m || typeof m !== 'object') return null
  const r = m as Record<string, unknown>
  const email = ((r.meta as { email?: { messageIds?: unknown; subject?: unknown; direction?: unknown } } | undefined)?.email ?? {}) as { messageIds?: unknown; subject?: unknown; direction?: unknown }
  return {
    id: typeof r.id === 'string' ? r.id : null,
    direction: typeof r.direction === 'string' ? r.direction : typeof email.direction === 'string' ? email.direction : null,
    body: typeof r.body === 'string' ? r.body : null,
    dateAdded: typeof r.dateAdded === 'string' ? r.dateAdded : null,
    messageType: typeof r.messageType === 'string' ? r.messageType : typeof r.type === 'string' ? r.type : null,
    source: typeof r.source === 'string' ? r.source : null,
    status: typeof r.status === 'string' ? r.status : null,
    emailMessageIds: Array.isArray(email.messageIds) ? email.messageIds.filter((x): x is string => typeof x === 'string') : [],
    subject: typeof r.subject === 'string' && r.subject.trim() ? r.subject.trim() : typeof email.subject === 'string' && email.subject.trim() ? email.subject.trim() : null,
  }
}

/** The messages of one conversation, oldest first. */
export async function listGhlConversationMessages(apiKey: string, conversationId: string, limit = 30): Promise<GhlConversationMessage[]> {
  const data = await ghlRequest<{ messages?: { messages?: unknown[] } | unknown[] }>(apiKey, `/conversations/${encodeURIComponent(conversationId)}/messages?limit=${Math.min(100, Math.max(1, limit))}`)
  const raw = Array.isArray(data.messages) ? data.messages : (data.messages?.messages ?? [])
  const out: GhlConversationMessage[] = []
  for (const m of raw) {
    const read = conversationMessageOf(m)
    if (read) out.push(read)
  }
  return out.reverse()
}

/**
 * One email of a conversation: its subject, its text, who wrote it, when, and the thread it belongs to. Fields as
 * the demo account answers them (read 2026-12-29): the email sits at the top level with `subject`, `body`,
 * `direction`, `threadId`, `dateAdded`; the description's "emailMessage" wrapper is still accepted.
 */
export async function getGhlEmailMessage(apiKey: string, emailMessageId: string): Promise<{ subject: string | null; html: string | null; threadId: string | null; direction: string | null; dateAdded: string | null }> {
  const data = await ghlRequest<{ emailMessage?: Record<string, unknown> } & Record<string, unknown>>(apiKey, `/conversations/messages/email/${encodeURIComponent(emailMessageId)}`)
  const e = (data.emailMessage ?? data) as Record<string, unknown>
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)
  return { subject: text(e.subject)?.trim() ?? null, html: text(e.body) ?? text(e.html), threadId: text(e.threadId)?.trim() ?? null, direction: text(e.direction)?.trim() ?? null, dateAdded: text(e.dateAdded)?.trim() ?? null }
}

/** Send a message to a contact on one channel. `type` is the CRM's send type (SMS, WhatsApp, IG, FB, Live_Chat, …). */
export async function sendGhlReply(apiKey: string, input: { type: string; contactId: string; message: string }): Promise<{ messageId: string | null }> {
  const data = await ghlRequest<{ messageId?: string }>(apiKey, '/conversations/messages', { method: 'POST', body: { type: input.type, contactId: input.contactId, message: input.message } })
  return { messageId: typeof data?.messageId === 'string' ? data.messageId : null }
}

/** Reply to an email in its thread. Fields as the CRM's interface description lists them for an email (2026-12-28). */
export async function sendGhlEmailReply(apiKey: string, input: { contactId: string; subject: string; html: string; replyMessageId?: string | null; threadId?: string | null }): Promise<{ messageId: string | null }> {
  const data = await ghlRequest<{ messageId?: string; emailMessageId?: string }>(apiKey, '/conversations/messages', {
    method: 'POST',
    body: {
      type: 'Email',
      contactId: input.contactId,
      subject: input.subject,
      html: input.html,
      emailReplyMode: 'reply',
      ...(input.replyMessageId ? { replyMessageId: input.replyMessageId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
    },
  })
  return { messageId: typeof data?.emailMessageId === 'string' ? data.emailMessageId : typeof data?.messageId === 'string' ? data.messageId : null }
}

// ── Appointments for the client AI connector (plan phase 3, 2026-12-28) ──────────────────────────────────────────
// Field names read from the CRM's own interface description (calendar events of a range; update appointment).
// These THROW on a failure, like the conversation calls above.

export interface GhlAppointment {
  id: string
  calendarId: string | null
  contactId: string | null
  title: string | null
  /** ISO, as the CRM gives it. */
  startTime: string
  endTime: string | null
  /** new | confirmed | cancelled | showed | noshow | invalid | … */
  status: string | null
  assignedUserId: string | null
}

function appointmentFrom(e: Record<string, unknown>): GhlAppointment | null {
  if (typeof e.id !== 'string' || typeof e.startTime !== 'string' || e.deleted === true) return null
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
  return { id: e.id, calendarId: text(e.calendarId), contactId: text(e.contactId), title: text(e.title), startTime: e.startTime, endTime: text(e.endTime), status: text(e.appointmentStatus), assignedUserId: text(e.assignedUserId) }
}

/**
 * Change the time of an appointment in place: it stays the same appointment, with its id and its history. The CRM
 * then runs the practice's automations for a confirmed appointment again (seen on the demo, 2026-12-30). Throws.
 */
export async function moveGhlAppointment(apiKey: string, eventId: string, input: { startTime: string; endTime: string; assignedUserId?: string }): Promise<void> {
  await ghlRequest<unknown>(apiKey, `/calendars/events/appointments/${encodeURIComponent(eventId)}`, {
    method: 'PUT',
    version: CALENDARS_VERSION,
    body: { startTime: input.startTime, endTime: input.endTime, toNotify: true, ...(input.assignedUserId ? { assignedUserId: input.assignedUserId } : {}) },
  })
}

/** The appointments of one calendar in a range (whole days in the location's time zone), with who and what. */
export async function listGhlAppointments(apiKey: string, locationId: string, calendarId: string, startMs: number, endMs: number): Promise<GhlAppointment[]> {
  const data = await ghlRequest<{ events?: Array<Record<string, unknown>> }>(
    apiKey,
    `/calendars/events?locationId=${encodeURIComponent(locationId)}&calendarId=${encodeURIComponent(calendarId)}&startTime=${startMs}&endTime=${endMs}`,
    { version: CALENDARS_VERSION },
  )
  return (data.events ?? []).map(appointmentFrom).filter((a): a is GhlAppointment => a !== null)
}

/** One appointment; null where the calendar has none under this id (or it was deleted). */
export async function getGhlAppointment(apiKey: string, eventId: string): Promise<GhlAppointment | null> {
  const data = await ghlRequest<{ appointment?: Record<string, unknown> } | null>(apiKey, `/calendars/events/appointments/${encodeURIComponent(eventId)}`, { version: CALENDARS_VERSION, nullOn: [400, 404, 422] })
  return data?.appointment ? appointmentFrom(data.appointment) : null
}

/** Mark an appointment as cancelled. It stays in the calendar's history, and the practice's automations run. */
export async function cancelGhlAppointment(apiKey: string, eventId: string): Promise<void> {
  await ghlRequest<unknown>(apiKey, `/calendars/events/appointments/${encodeURIComponent(eventId)}`, { method: 'PUT', version: CALENDARS_VERSION, body: { appointmentStatus: 'cancelled', toNotify: true } })
}

// ── Media storage (client AI connector: the practice's own pictures) ─────────

export interface GhlMediaFile {
  name: string | null
  url: string
  /** The file's type as the CRM gives it ("image/jpeg"), or null where it gives none. */
  contentType: string | null
}

/**
 * The files of the location's media storage, newest first. Folders are not listed.
 * Field names of a file are taken defensively (the demo account's storage was empty when this was written,
 * 2026-12-29, so no real answer has been seen): a file without a usable link is left out.
 */
export async function listGhlMediaFiles(apiKey: string, locationId: string, opts: { limit?: number; offset?: number; query?: string } = {}): Promise<GhlMediaFile[]> {
  const q = new URLSearchParams({ altId: locationId, altType: 'location', sortBy: 'createdAt', sortOrder: 'desc', type: 'file', limit: String(opts.limit ?? 30), offset: String(opts.offset ?? 0) })
  if (opts.query) q.set('query', opts.query)
  const data = await ghlRequest<{ files?: Array<Record<string, unknown>> }>(apiKey, `/medias/files?${q.toString()}`)
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
  return (data.files ?? [])
    .map((f) => ({ name: text(f.name), url: text(f.url) ?? '', contentType: text(f.contentType) ?? text(f.mimeType) ?? (text(f.type) && /\//.test(String(f.type)) ? text(f.type) : null) }))
    .filter((f) => /^https:\/\//.test(f.url))
}

/**
 * Put a file into the location's media storage (the CRM keeps its own copy). Takes pictures up to 25 MB and
 * videos up to 500 MB. Returns the file's link in the storage. Throws on failure.
 * Written from the CRM's own interface description (2026-12-29); not yet run against a real account.
 */
export async function uploadGhlMediaFile(apiKey: string, file: Blob, fileName: string): Promise<{ fileId: string | null; url: string }> {
  const form = new FormData()
  form.append('file', file, fileName)
  form.append('hosted', 'false')
  form.append('name', fileName)
  const res = await fetch(`${GHL_BASE_URL}/medias/upload-file`, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', Version: GHL_API_VERSION }, body: form })
  const text = await res.text()
  let data: { fileId?: unknown; url?: unknown; message?: unknown } = {}
  try {
    data = JSON.parse(text)
  } catch {
    /* not JSON */
  }
  if (!res.ok || typeof data.url !== 'string' || !/^https:\/\//.test(data.url)) throw new Error(typeof data.message === 'string' ? data.message : `GHL API error (${res.status})`)
  return { fileId: typeof data.fileId === 'string' ? data.fileId : null, url: data.url }
}

// ── The planner's posts (client AI connector) ────────────────────────────────

export interface GhlPlannerPost {
  id: string
  /** The network: "facebook", "instagram", "linkedin", … */
  platform: string | null
  accountId: string | null
  status: string | null
  type: string | null
  summary: string
  media: Array<{ url: string; type: string | null }>
  /** When it goes out, or went out. */
  at: string | null
  error: string | null
}

/**
 * The location's planner posts whose time falls in a period, newest first. One post per network account: that is
 * how the planner stores them (seen on the demo account, 2026-12-29). Needs the permission to view posts.
 * The CRM takes `skip` and `limit` as text; a number is rejected.
 */
export async function listGhlPlannerPosts(apiKey: string, locationId: string, opts: { from: Date; to: Date; limit?: number }): Promise<{ posts: GhlPlannerPost[]; total: number }> {
  const data = await ghlRequest<{ results?: { posts?: Array<Record<string, unknown>>; count?: number } }>(apiKey, `/social-media-posting/${locationId}/posts/list`, {
    method: 'POST',
    body: { type: 'all', skip: '0', limit: String(opts.limit ?? 100), fromDate: opts.from.toISOString(), toDate: opts.to.toISOString(), includeUsers: 'false' },
  })
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const raw = data.results?.posts ?? []
  const posts = raw
    .filter((p) => p.deleted !== true && text(p._id))
    .map((p) => ({
      id: String(p._id),
      platform: text(p.platform),
      accountId: text(p.accountId) ?? (Array.isArray(p.accountIds) && typeof p.accountIds[0] === 'string' ? p.accountIds[0] : null),
      status: text(p.status),
      type: text(p.type),
      summary: typeof p.summary === 'string' ? p.summary : '',
      media: (Array.isArray(p.media) ? p.media : []).filter((m): m is { url: string; type?: unknown } => !!m && typeof (m as { url?: unknown }).url === 'string').map((m) => ({ url: m.url, type: text(m.type) })),
      at: text(p.displayDate) ?? text(p.scheduleDate),
      error: text(p.error),
    }))
  return { posts, total: typeof data.results?.count === 'number' ? data.results.count : posts.length }
}

/** One planner post as the CRM returns it (every field, untouched), or null where there is none with this id here. */
export async function getGhlPlannerPost(apiKey: string, locationId: string, postId: string): Promise<Record<string, unknown> | null> {
  const data = await ghlRequest<{ results?: { post?: Record<string, unknown> } } | null>(apiKey, `/social-media-posting/${locationId}/posts/${postId}`, { nullOn: [400, 404, 422] })
  const post = data?.results?.post
  return post && typeof post === 'object' && post.locationId === locationId && post.deleted !== true ? post : null
}

/**
 * Replace a planner post. The CRM refuses an edit that does not carry the accounts and the media (422, nothing
 * changed), and takes one that sends everything back: proven on the demo account, 2026-12-29. So the body is
 * always the whole post. Throws on failure.
 */
export async function replaceGhlPlannerPost(apiKey: string, locationId: string, postId: string, body: Record<string, unknown>): Promise<void> {
  await ghlRequest<unknown>(apiKey, `/social-media-posting/${locationId}/posts/${postId}`, { method: 'PUT', body })
}
