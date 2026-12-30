/**
 * Agent action EXECUTION (.plans/chat-agent-v1.implementation-plan.md C2).
 *
 * The engine validates actions (tools.ts); this module makes them real:
 *  - request_callback → GHL contact upsert (phone-first) + `callback-requested`
 *    tag (snapshot workflow notifies the front desk) + a contact note carrying
 *    the LLM-generated 2–3 sentence chat summary (decision C).
 *  - capture_contact → same machinery as the Spine Check capture: Drive
 *    grant-all, LeadCapture row, guide drip tags.
 *  - add_contact_email → patches the conversation's contact with the backup
 *    email (asked right after a callback is arranged).
 *
 * All best-effort: the visitor's chat never breaks on a CRM hiccup — failures
 * alert us (spine-check pattern) and are visible in the transcript flags.
 *
 * CONVERGENCE (contact-convergence batch): one conversation = ONE GHL contact.
 * The first contact-needing action creates it with everything known so far and
 * stores its id; every later action updates THAT contact by id (fields +
 * tag-add) instead of re-upserting by a different key — a guide capture
 * followed by a callback can no longer fragment into two contacts.
 */
import { randomUUID } from 'node:crypto'
import { prisma } from '@omniply/shared'
import { logger } from '../lib/logger'
import { sendFailureAlert } from '../lib/alerts'
import { getGhlCredentials } from '../lib/ghl/settings'
import {
  addGhlContactTags,
  removeGhlContactTags,
  getGhlContactBasics,
  findGhlContactIdByPhone,
  createGhlContactNote,
  getContactFieldIdByName,
  createGhlContactWithoutReach,
  getGhlContactFieldValue,
  getGhlAppointmentAssignee,
  getBookingTimeFieldId,
  getCallbackTimeFieldId,
  getChatSummaryFieldId,
  sendGhlConversationMessage,
  updateGhlContact,
  upsertGhlContact,
} from '../lib/ghl/client'
import { MOVED_TAG, clearBookingCacheFor, labelForSlot, memberFreeTimes, poolMemberForBooking } from './booking'
import { bookingNoteOrigin, bookingTimeLabel } from './booking-note'
import { conversationPractitioner, practitionersFor, type Practitioner } from './practitioners'
import { buildBookingSms, buildGuideSms, SMS_PER_CONVERSATION_CAP } from './sms'
import { driveConfigured, grantReader } from '../lib/gdrive/client'
import { recordLLMUsage } from '../lib/llm-usage'
import { runNewsletterPrompt } from '../newsletter/llm'
import { NON_PATIENT_DOC_SLUGS, type AgentContext } from './context'
import type { AgentAction } from './tools'
import { knownDetailsFor, primaryEmailOf, splitFullName } from './known'
import { conversationEmailRows, markEmailStored, pendingTypedEmail, practiceOwnAddress, typedEmailFor, TYPED_CHANNELS } from './typed-email'
import { normalizePhoneE164 } from './phone'
import { isAnotherName, PhoneOnFileUnderAnotherName, sameNameAsWritten, type OnFile } from './identity'
import { CALLBACK_HOLD_SECONDS, callbackRowOf, decideCallback, type CallbackDecision } from './callback-hold'

/** The conversation's converged contact id, if one exists yet. */
async function contactIdFor(conversationId: string): Promise<string | null> {
  const row = await prisma.agentConversation.findUnique({
    where: { id: conversationId },
    select: { ghlContactId: true },
  })
  return row?.ghlContactId ?? null
}

async function conversationMeta(
  conversationId: string,
): Promise<{ channel: string; ghlContactId: string | null; callerPhone: string | null }> {
  const row = await prisma.agentConversation.findUnique({
    where: { id: conversationId },
    select: { channel: true, ghlContactId: true, callerPhone: true },
  })
  return {
    channel: row?.channel ?? 'web',
    ghlContactId: row?.ghlContactId ?? null,
    callerPhone: row?.callerPhone ?? null,
  }
}

/** DM channel: a guide link sent in-chat still applies the drip tags. */
async function executeDmGuideTags(
  ctx: AgentContext,
  conversationId: string,
  slug: string,
): Promise<void> {
  const meta = await conversationMeta(conversationId)
  if (meta.channel !== 'ghl-dm' || !meta.ghlContactId) return
  const creds = await getGhlCredentials(ctx.ownerUserId)
  if (!creds) return
  const doc = await prisma.leadGenDocument.findFirst({
    where: { accountId: ctx.accountId, slug, status: 'live' },
    select: { ghlTagNames: true },
  })
  const tags = [...(doc?.ghlTagNames?.length ? doc.ghlTagNames : [`leadgen-${slug}`]), 'chat-agent-lead']
  await addGhlContactTags(creds.apiKey, meta.ghlContactId, tags)
  logger.info({ conversationId, slug }, '[agent] dm guide link → drip tags applied')
}

/** Silent detail correction (C3 2026-10-08): update the converged contact's
 * name/phone with NO tags — nothing fires, nobody is asked to call. A note
 * lands on the record so the correction is visible in the contact history. */
async function executeUpdateContactDetails(
  ctx: AgentContext,
  conversationId: string,
  action: Extract<AgentAction, { type: 'update_contact_details' }>,
): Promise<void> {
  const contactId = await contactIdFor(conversationId)
  if (!contactId) return
  const creds = await getGhlCredentials(ctx.ownerUserId)
  if (!creds) return
  await updateGhlContact(creds.apiKey, contactId, {
    ...(action.phone ? { phone: normalizePhoneE164(action.phone, ctx.countryCode) } : {}),
    ...(action.name ? await namesToWrite(creds, conversationId, contactId, action.name) : {}),
  })
  await createGhlContactNote(
    creds.apiKey,
    contactId,
    `✏️ Visitor corrected their details in chat: ${[action.name, action.phone].filter(Boolean).join(' · ')}`,
  ).catch(() => {})
}

/** Last-ditch phone recovery (2026-11-05, Whealth live incident): details
 * typed in the SAME visitor turn as the human request exist nowhere but the
 * raw transcript yet — scan recent visitor messages for a phone pattern
 * before letting the handover fall to the no-contact flag. */
async function phoneFromRecentVisitorMessages(conversationId: string): Promise<string | null> {
  const rows = await prisma.agentMessage.findMany({
    where: { conversationId, role: 'visitor' },
    orderBy: { createdAt: 'desc' },
    take: 6,
    select: { content: true },
  })
  for (const r of rows) {
    const m = String(r.content ?? '').match(/\+?\d[\d\s().-]{7,18}\d/)
    if (m) {
      const digits = m[0].replace(/\D/g, '')
      if (digits.length >= 8 && digits.length <= 15) return m[0].trim()
    }
  }
  return null
}

/** Visitor asked for a human: pause the AI (ai-off) + leave a handover note.
 * The snapshot's tag-triggered workflow notifies the front desk. */
async function executeRequestHuman(
  ctx: AgentContext,
  conversationId: string,
  action?: Extract<AgentAction, { type: 'request_human' }>,
): Promise<{ visitorLine: string | null }> {
  const whatsappBranch = action?.channel === 'whatsapp'
  const creds = await getGhlCredentials(ctx.ownerUserId)
  if (!creds) return { visitorLine: null }
  const meta = await conversationMeta(conversationId)
  let contactId = meta.ghlContactId
  if (!contactId) {
    // C3 probe 27 (2026-10-08): this used to bail silently when the
    // conversation had no contact yet — the visitor was promised a human
    // and NOTHING happened. The prompt now gathers name+number before
    // attaching request_human; create/converge the contact here so the
    // handover actually reaches the front desk.
    // 2026-11-05: same-turn details ride on the action itself now (the model
    // parses them but they are not yet persisted anywhere the lookup sees),
    // with a raw-transcript phone scan as the final fallback.
    const known = await knownDetailsFor(conversationId)
    if (action?.phone && !known.phone) known.phone = action.phone
    if (action?.name && !known.name) known.name = action.name
    if (!known.phone) known.phone = await phoneFromRecentVisitorMessages(conversationId)
    const knownEmail = primaryEmailOf(known)
    if (known.phone || knownEmail) {
      const result = await upsertKeepingNames(creds, {
        ...(known.phone ? { phone: normalizePhoneE164(known.phone, ctx.countryCode) } : {}),
        ...splitFullName(known.name ?? ''),
        ...(knownEmail ? { email: knownEmail } : {}),
        tags: ['chat-agent-lead'],
        source: 'chat-agent',
      })
      contactId = result.contactId ?? null
      if (contactId) {
        await prisma.agentConversation.update({ where: { id: conversationId }, data: { ghlContactId: contactId, ...(result.isNew === true ? { contactWasCreated: true } : {}) } })
      }
    }
  }
  if (!contactId && whatsappBranch) {
    // WhatsApp branch needs no contact at all — the visitor is about to
    // message the business themselves; the summary still feeds the prefill.
    const s = await handoffSummary(ctx, conversationId)
    logger.info({ accountId: ctx.accountId, conversationId }, '[agent] whatsapp handoff without contact — no tags, no notification')
    return { visitorLine: s.visitorLine }
  }
  if (!contactId) {
    // No contact AND no known details: surface it for review instead of
    // letting the handover vanish.
    await prisma.agentConversation.update({
      where: { id: conversationId },
      data: { flagged: true, flagReason: 'human-requested-no-contact' },
    })
    logger.warn({ accountId: ctx.accountId, conversationId }, '[agent] human requested but no contact details — flagged')
    return { visitorLine: null }
  }
  // Summary into the "Chat Summary" custom field BEFORE the tag: the tag
  // fires the Human Takeover Notify workflow instantly, and its SMS/email
  // merges {{contact.chat_summary}} — the field must already hold the fresh
  // text (2026-11-05; same pattern the callback flow has used all along).
  const { summary, visitorLine } = await handoffSummary(ctx, conversationId)
  if (summary) {
    const fieldId = await getChatSummaryFieldId(creds.apiKey, creds.locationId).catch(() => null)
    if (fieldId) {
      await updateGhlContact(creds.apiKey, contactId, { customFields: [{ id: fieldId, value: summary.slice(0, 2000) }] }).catch(() => {})
    }
  }
  if (whatsappBranch) {
    // Veit's branch design (2026-11-05): the visitor chose WhatsApp — their
    // own message IS the notification, on the channel the business lives
    // on. ai-off pauses the bot, the note keeps the CRM record, and the
    // human-requested tag (= the SMS/email workflow trigger) is NOT applied,
    // so there is exactly ONE follow-up thread.
    await addGhlContactTags(creds.apiKey, contactId, ['ai-off'])
  } else {
    // Callback branch: full notification flow. Re-arm parity with callbacks:
    // a repeat request must notify again with the updated summary — a tag
    // already present won't re-fire the workflow, so remove + re-add.
    await removeGhlContactTags(creds.apiKey, contactId, ['human-requested']).catch(() => {})
    await addGhlContactTags(creds.apiKey, contactId, ['ai-off', 'human-requested'])
  }
  await createGhlContactNote(
    creds.apiKey,
    contactId,
    [
      whatsappBranch
        ? '🙋 Visitor asked for a HUMAN and chose WHATSAPP — AI is paused; expect their message on the business WhatsApp.'
        : '🙋 Visitor asked for a HUMAN — AI is paused on this conversation.',
      summary ? `Chat summary: ${summary}` : null,
    ]
      .filter(Boolean)
      .join('\n'),
  ).catch(() => {})
  logger.info({ accountId: ctx.accountId, conversationId, summaryFieldSet: Boolean(summary), whatsappBranch }, '[agent] human takeover requested — ai-off applied')
  return { visitorLine }
}

/** Compact transcript for the front-desk summary prompt. */
async function transcriptFor(conversationId: string): Promise<string> {
  const rows = await prisma.agentMessage.findMany({
    where: { conversationId },
    orderBy: { createdAt: 'asc' },
    take: 40,
    select: { role: true, content: true },
  })
  return rows.map((m) => `${m.role === 'visitor' ? 'Visitor' : 'Assistant'}: ${m.content}`).join('\n')
}

/** Handover summary, dual output (2026-11-05): the agent_summary template now
 * emits BOTH the third-person front-desk summary AND a first-person
 * VISITOR_LINE for the WhatsApp prefill, in one call. Templates without the
 * markers degrade gracefully (whole text = summary, no visitor line). */
export function parseHandoffSummary(raw: string): { summary: string; visitorLine: string | null } {
  const m = raw.match(/SUMMARY:\s*([\s\S]*?)\s*VISITOR_LINE:\s*([\s\S]*)/i)
  if (!m) return { summary: raw.trim().slice(0, 1000), visitorLine: null }
  // The composed prefill already opens with a localized greeting — strip any
  // greeting the model prepends, and drop trailing contact-method asks (the
  // message IS the contact; "call me back" inside a WhatsApp text reads
  // broken — caught in the live choice-card test 2026-11-05).
  let line = m[2].trim().replace(/^["']|["']$/g, '')
  line = line.replace(/^(hi|hello|hey|hola|hallo|bonjour|salut|привет|здравствуйте)[,.!]?\s*/i, '')
  line = line.replace(/\s*(can|could)\s+(someone|you|anyone)\s+(call|phone|ring)\s+me(\s+back)?[^.!?]*[.!?]?\s*$/i, '').trim()
  line = line ? line.charAt(0).toUpperCase() + line.slice(1) : line
  line = line.slice(0, 280)
  return { summary: m[1].trim().slice(0, 1000), visitorLine: line || null }
}

async function handoffSummary(ctx: AgentContext, conversationId: string): Promise<{ summary: string; visitorLine: string | null }> {
  try {
    const transcript = await transcriptFor(conversationId)
    const { content, response } = await runNewsletterPrompt('agent_summary', { transcript }, { vertical: ctx.vertical })
    await recordLLMUsage(ctx.ownerUserId, 'agent', response)
    return parseHandoffSummary(content)
  } catch (err) {
    logger.warn({ err, conversationId }, '[agent] callback summary generation failed')
    return { summary: '', visitorLine: null }
  }
}

/** 2–3 sentence handover summary (decision C). Empty string on any failure. */
async function callbackSummary(ctx: AgentContext, conversationId: string): Promise<string> {
  return (await handoffSummary(ctx, conversationId)).summary
}

export async function executeCallback(
  ctx: AgentContext,
  conversationId: string,
  action: Extract<AgentAction, { type: 'request_callback' }>,
  /** force 'notify': the finalizer filing a callback the chat agreed and the assistant never attached (no stored action row, no hold: the chat is over). */
  opts: { force?: 'notify' } = {},
): Promise<void> {
  const creds = await getGhlCredentials(ctx.ownerUserId)
  if (!creds) throw new Error('No GHL credentials for account owner')

  const summary = await callbackSummary(ctx, conversationId)
  // Repeat callback for the SAME PERSON = corrected details after the first
  // notification already fired. The tag-triggered workflow won't re-fire on
  // an existing tag, so we remove + re-add it below and mark the summary as
  // superseding (user decision 2026-10-07). Same-PERSON scoping added
  // 2026-10-08: a conversation can hold callbacks for different people
  // (visitor + spouse), and the spouse's FIRST request must not say
  // "UPDATED". Match by phone tail or name. The current turn's action is
  // already persisted, so >1 same-person occurrences means a true repeat.
  const priorCallbackRows = await prisma.agentMessage.findMany({
    where: { conversationId, role: 'assistant', action: { path: ['type'], equals: 'request_callback' } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, action: true },
  })
  const digitsOf = (v: unknown): string => (typeof v === 'string' ? v.replace(/\D/g, '') : '')
  const nameOf = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase() : '')
  const curPhone = digitsOf(action.phone)
  const curName = nameOf(action.name)
  const samePerson = (raw: unknown): boolean => {
    const a = raw as Record<string, unknown> | null
    if (!a) return false
    const p = digitsOf(a.phone)
    const n = nameOf(a.name)
    return Boolean((p && curPhone && p.slice(-9) === curPhone.slice(-9)) || (n && curName && n === curName))
  }
  // The summary also lands in the "Chat Summary" custom field (find-or-create)
  // so the snapshot's notification workflow can merge {{contact.chat_summary}}
  // straight into the front-desk SMS/email text.
  const known = await knownDetailsFor(conversationId)
  const existingId = await contactIdFor(conversationId)
  const primaryName = nameOf(known.name)
  const primaryPhone = digitsOf(known.phone)
  // When the front desk is told (agent/callback-hold.ts): at once when a name is known, after a short hold when
  // there is only a number, quietly when they were told already and only a name was added. The turn's own action
  // is the last stored row; a filing forced by the finalizer has no row of its own.
  const currentRow = opts.force ? null : (priorCallbackRows[priorCallbackRows.length - 1] ?? null)
  const priorRows = (opts.force ? priorCallbackRows : priorCallbackRows.slice(0, -1)).filter((r) => samePerson(r.action))
  // The CRM may already know who this is (a WhatsApp contact carries the profile name): then nobody has to be asked.
  const crm = existingId && !curName && !primaryName ? await getGhlContactBasics(creds.apiKey, existingId) : { name: null, phone: null }
  const hasName = Boolean(curName || primaryName || crm.name)
  const decision: CallbackDecision =
    opts.force === 'notify'
      ? { kind: 'notify', updated: false }
      : decideCallback({
          current: { phone: action.phone, preferredTime: action.preferredTime },
          priors: priorRows.map((r) => callbackRowOf(r.action as Record<string, unknown> | null)),
          hasName,
        })
  const notifyNow = decision.kind === 'notify'
  const isUpdatedCallback = decision.kind === 'notify' && decision.updated
  // Shared family number (user design 2026-10-08): "one person per phone
  // number" — a family member giving the VISITOR's own number stays on the
  // visitor's contact (the visitor remains the main contact until the front
  // desk meets the family in person). The mismatched name is NEVER applied
  // to the primary record; the family context rides in the summary.
  const sharedPhoneFamily = Boolean(
    existingId &&
      curName &&
      primaryName &&
      curName !== primaryName &&
      curPhone &&
      primaryPhone &&
      curPhone.slice(-9) === primaryPhone.slice(-9),
  )
  // Third-party callback (C3 2026-10-08: Sarah's callback RENAMED Steve's
  // converged contact): a callback naming someone OTHER than the primary,
  // on a DIFFERENT number, gets its OWN contact — the primary record is
  // never touched.
  const isThirdParty = Boolean(
    existingId && curName && primaryName && curName !== primaryName && !sharedPhoneFamily,
  )
  const summaryText = [
    isUpdatedCallback ? 'UPDATED CALLBACK — replaces the earlier request, details changed; use THESE details' : null,
    sharedPhoneFamily ? `Family callback on the shared number — this call is FOR ${action.name}` : null,
    action.reason,
    summary,
  ]
    .filter(Boolean)
    .join(', ')
  const fieldId = summaryText
    ? await getChatSummaryFieldId(creds.apiKey, creds.locationId).catch(() => null)
    : null
  // Structured preferred time (voice-sms plan §5) — its own custom field so
  // the notification workflow can merge {{contact.callback_preferred_time}}.
  const timeFieldId = action.preferredTime
    ? await getCallbackTimeFieldId(creds.apiKey, creds.locationId).catch(() => null)
    : null
  const customFields = [
    ...(fieldId && summaryText ? [{ id: fieldId, value: summaryText.slice(0, 2000) }] : []),
    ...(timeFieldId && action.preferredTime ? [{ id: timeFieldId, value: action.preferredTime }] : []),
  ]
  const customFieldsOrUndef = customFields.length > 0 ? customFields : undefined
  // 'callback-requested' is the notification: it starts the clinic's CRM workflow. Without it the contact is only marked as a chat lead.
  const tags = notifyNow ? ['callback-requested', 'chat-agent-lead'] : ['chat-agent-lead']

  // Normalize to E.164 with the CLINIC's country — GHL otherwise guesses
  // from the location default and can misfile foreign formats (+1074… bug).
  const phone = normalizePhoneE164(action.phone, ctx.countryCode)
  let contactId: string | null = existingId
  if (existingId && !isThirdParty) {
    // Converge: same contact the guide capture created — fields by id, tag-add.
    // sharedPhoneFamily: the family member's name must NEVER overwrite the
    // primary's (the original Sarah-renamed-Steve bug, upsert flavor).
    await updateGhlContact(creds.apiKey, existingId, {
      phone,
      ...(action.name && !sharedPhoneFamily ? await namesToWrite(creds, conversationId, existingId, action.name) : {}),
      ...(customFieldsOrUndef ? { customFields: customFieldsOrUndef } : {}),
    })
    if (isUpdatedCallback) {
      // Re-arm the tag-triggered notification workflow so the front desk
      // hears about the corrected details; best-effort (add still runs).
      await removeGhlContactTags(creds.apiKey, existingId, ['callback-requested']).catch(() => {})
    }
    await addGhlContactTags(creds.apiKey, existingId, tags)
  } else {
    // No primary yet (this callback establishes it) OR a third party
    // (dedicated contact; phone-first upsert converges onto an existing
    // patient record for that person when one exists).
    // Third-party CORRECTION (C3 2026-10-08: duplicate Henrikes): when this
    // person's number CHANGED, a phone-keyed upsert would mint a second
    // contact — find the contact their PRIOR number created and update it.
    let correctedId: string | null = null
    if (isThirdParty && isUpdatedCallback) {
      const priorPhone = priorCallbackRows
        .map((r) => r.action as Record<string, unknown> | null)
        .filter((a): a is Record<string, unknown> => Boolean(a))
        .filter((a) => nameOf(a.name) === curName && digitsOf(a.phone) && digitsOf(a.phone).slice(-9) !== curPhone.slice(-9))
        .map((a) => a.phone as string)
        .pop()
      if (priorPhone) {
        correctedId = await findGhlContactIdByPhone(
          creds.apiKey,
          creds.locationId,
          normalizePhoneE164(priorPhone, ctx.countryCode),
        )
      }
    }
    let createdNew = false
    if (correctedId) {
      await updateGhlContact(creds.apiKey, correctedId, {
        phone,
        ...splitFullName(action.name ?? ''),
        ...(customFieldsOrUndef ? { customFields: customFieldsOrUndef } : {}),
      })
      contactId = correctedId
    } else {
      const result = await upsertKeepingNames(creds, {
        phone,
        ...splitFullName(action.name ?? known.name ?? ''),
        // Carry the known email into creation so the contact starts complete
        // — but ONLY for the primary person; a third party never inherits the
        // visitor's email.
        ...(!isThirdParty && primaryEmailOf(known) ? { email: primaryEmailOf(known)! } : {}),
        tags,
        source: 'chat-agent',
        ...(customFieldsOrUndef ? { customFields: customFieldsOrUndef } : {}),
      })
      contactId = result.contactId ?? null
      createdNew = result.isNew === true
    }
    if (contactId && !isThirdParty) {
      await prisma.agentConversation.update({
        where: { id: conversationId },
        data: { ghlContactId: contactId, ...(createdNew ? { contactWasCreated: true } : {}) },
      })
    }
    if (contactId && isThirdParty && isUpdatedCallback) {
      // Corrected third-party details: re-arm the notification workflow on
      // THEIR contact (upsert alone won't re-trigger an existing tag).
      await removeGhlContactTags(creds.apiKey, contactId, ['callback-requested']).catch(() => {})
      await addGhlContactTags(creds.apiKey, contactId, tags)
    }
  }
  if (contactId && decision.kind === 'quiet') {
    if (action.name) await createGhlContactNote(creds.apiKey, contactId, `📞 Callback request: name added in the chat (${action.name}).`).catch(() => {})
  } else if (contactId) {
    // Rescue call: the front desk should know a LIVE transfer went unanswered
    // before this callback was taken (deterministic, not model-authored).
    const rescueRow = await prisma.agentConversation.findUnique({
      where: { id: conversationId },
      select: { rescueSourceId: true },
    })
    const note = [
      '📞 Chat assistant callback request',
      rescueRow?.rescueSourceId ? '⚠️ Live transfer to the team went unanswered before this callback was taken.' : null,
      action.preferredTime ? `Preferred time: ${action.preferredTime}` : null,
      action.reason ? `Reason: ${action.reason}` : null,
      summary ? `Chat summary: ${summary}` : null,
    ]
      .filter(Boolean)
      .join('\n')
    await createGhlContactNote(creds.apiKey, contactId, note).catch((err) =>
      logger.warn({ err, conversationId }, '[agent] contact note failed (contact + tag landed)'),
    )
  }
  // Remember what happened to this request, on its own stored action, so the next one in this chat and the hold job know.
  const stamp = async (ids: string[], patch: Record<string, unknown>): Promise<void> => {
    for (const id of ids) {
      const row = priorCallbackRows.find((r) => r.id === id)
      if (!row) continue
      await prisma.agentMessage
        .update({ where: { id }, data: { action: { ...((row.action as Record<string, unknown> | null) ?? {}), ...patch } as never } })
        .catch((err) => logger.warn({ err, conversationId }, '[agent] callback state not stored'))
    }
  }
  if (currentRow && decision.kind === 'hold') {
    await stamp([currentRow.id], { held: true, notified: false })
    try {
      const { getBoss, QUEUES } = await import('../queues/index')
      const boss = await getBoss()
      await boss.send(QUEUES.AGENT_CALLBACK_HOLD, { conversationId }, { startAfter: CALLBACK_HOLD_SECONDS, expireInSeconds: 300, retryLimit: 3, retryDelay: 30 })
    } catch (err) {
      // A callback is never lost to a queue problem: without the hold, the front desk is told now.
      logger.warn({ err, conversationId }, '[agent] callback hold could not be queued — notifying now')
      await fireHeldCallbacks(conversationId).catch(() => {})
    }
  } else if (currentRow && decision.kind === 'notify') {
    const waiting = priorRows.filter((r) => !callbackRowOf(r.action as Record<string, unknown> | null).notified).map((r) => r.id)
    await stamp([currentRow.id, ...waiting], { held: false, notified: true })
  } else if (currentRow) {
    await stamp([currentRow.id], { held: false, notified: true })
  }
  logger.info({ accountId: ctx.accountId, conversationId, converged: Boolean(existingId), decision: decision.kind, named: hasName }, '[agent] callback → GHL contact' + (notifyNow ? ' + tag' : decision.kind === 'hold' ? ' (number saved, waiting for a name)' : ' (updated quietly)'))
}

/**
 * A callback asked for through an agent link (the platform connector or a practice's own link), 2026-12-11.
 *
 * The chat's callback step works on the conversation's contact: a visitor is one person. An agent session is not:
 * in the attack tests a callback for a second person in the same session renamed the first one's contact and
 * gave it the second one's phone. So here the contact is found by the phone number of THIS call, a contact the
 * practice already has keeps its name, and nothing of the session is taken over. No model is called: the reason
 * is the agent's own short sentence and goes to the front desk as it is.
 */
export async function executeAgentLinkCallback(ctx: AgentContext, conversationId: string, input: { name: string; phone: string; reason: string; preferredTime: string | null }): Promise<void> {
  const creds = await getGhlCredentials(ctx.ownerUserId)
  if (!creds) throw new Error('No GHL credentials for account owner')
  const phone = normalizePhoneE164(input.phone, ctx.countryCode)
  const summaryText = `Requested through an AI agent. ${input.reason}`.trim()
  const [fieldId, timeFieldId] = await Promise.all([
    getChatSummaryFieldId(creds.apiKey, creds.locationId).catch(() => null),
    input.preferredTime ? getCallbackTimeFieldId(creds.apiKey, creds.locationId).catch(() => null) : Promise.resolve(null),
  ])
  const customFields = [
    ...(fieldId ? [{ id: fieldId, value: summaryText.slice(0, 2000) }] : []),
    ...(timeFieldId && input.preferredTime ? [{ id: timeFieldId, value: input.preferredTime }] : []),
  ]
  const result = await upsertKeepingNames(creds, {
    phone,
    ...splitFullName(input.name),
    tags: ['chat-agent-lead'],
    source: 'chat-agent',
    ...(customFields.length ? { customFields } : {}),
  })
  const contactId = result.contactId ?? null
  if (!contactId) throw new Error('Callback contact upsert returned no contact id')
  // 'callback-requested' starts the practice's notification. Removed first: a tag left from an earlier request
  // would not start it again.
  await removeGhlContactTags(creds.apiKey, contactId, ['callback-requested']).catch(() => {})
  await addGhlContactTags(creds.apiKey, contactId, ['callback-requested'])
  const note = ['📞 Callback request through an AI agent', input.preferredTime ? `Preferred time: ${input.preferredTime}` : null, `Reason: ${input.reason}`].filter(Boolean).join('\n')
  await createGhlContactNote(creds.apiKey, contactId, note).catch((err) => logger.warn({ err, conversationId }, '[agent] contact note failed (contact + tag landed)'))
  logger.info({ accountId: ctx.accountId, conversationId, created: result.isNew === true }, '[agent] agent-link callback → CRM contact + tag')
}

/**
 * The end of a hold: a callback that was filed on a number alone, and for which no name arrived, reaches the front
 * desk now. Also called by the finalizer, so a lost queue job cannot lose a callback. Returns true when it notified.
 */
export async function fireHeldCallbacks(conversationId: string): Promise<boolean> {
  const rows = await prisma.agentMessage.findMany({
    where: { conversationId, role: 'assistant', action: { path: ['type'], equals: 'request_callback' } },
    select: { id: true, action: true },
  })
  const waiting = rows.filter((r) => !callbackRowOf(r.action as Record<string, unknown> | null).notified)
  if (waiting.length === 0) return false
  const convo = await prisma.agentConversation.findUnique({
    where: { id: conversationId },
    select: { ghlContactId: true, account: { select: { ownerUserId: true } } },
  })
  if (!convo?.ghlContactId || !convo.account.ownerUserId) {
    logger.warn({ conversationId }, '[agent] held callback has no CRM contact to notify on')
    return false
  }
  const creds = await getGhlCredentials(convo.account.ownerUserId)
  if (!creds) return false
  // Remove first: a tag left over from an earlier request would not start the workflow again.
  await removeGhlContactTags(creds.apiKey, convo.ghlContactId, ['callback-requested']).catch(() => {})
  await addGhlContactTags(creds.apiKey, convo.ghlContactId, ['callback-requested', 'chat-agent-lead'])
  for (const r of waiting) {
    await prisma.agentMessage
      .update({ where: { id: r.id }, data: { action: { ...((r.action as Record<string, unknown> | null) ?? {}), held: false, notified: true } as never } })
      .catch(() => {})
  }
  logger.info({ conversationId, requests: waiting.length }, '[agent] held callback → tag (no name arrived)')
  return true
}

class PinnedPractitionerNotFree extends Error {}

/** The contact the practice has under a phone number, with the name and email on file; null when there is none. */
async function contactOnFile(creds: { apiKey: string; locationId: string }, phone: string): Promise<OnFile | null> {
  const contactId = await findGhlContactIdByPhone(creds.apiKey, creds.locationId, phone)
  if (!contactId) return null
  const basics = await getGhlContactBasics(creds.apiKey, contactId)
  return { contactId, name: basics.name, email: basics.email ?? null }
}

/**
 * The family member's own contact for a family booking: the one an earlier booking under the same parent's phone
 * made for that name, or a new one without phone and email, carrying who the parent is. The parent's contact
 * gets the family member on its roster.
 */
async function familyMemberContact(
  creds: { apiKey: string; locationId: string },
  accountId: string,
  a: { guardianContactId: string; guardianName: string; guardianPhone: string; memberName: string },
): Promise<string> {
  const earlier = await prisma.agentAppointment.findMany({
    where: { accountId, phoneE164: a.guardianPhone, guardianContactId: a.guardianContactId },
    orderBy: { createdAt: 'desc' },
    take: 25,
    select: { ghlContactId: true, patientName: true },
  })
  const known = earlier.find((r) => r.ghlContactId && r.patientName && sameNameAsWritten(r.patientName, a.memberName))
  if (known?.ghlContactId) return known.ghlContactId
  const [guardianField, guardianPhoneField, rosterField] = await Promise.all([
    getContactFieldIdByName(creds.apiKey, creds.locationId, 'Guardian'),
    getContactFieldIdByName(creds.apiKey, creds.locationId, 'Guardian Phone'),
    getContactFieldIdByName(creds.apiKey, creds.locationId, 'Family Members'),
  ])
  const id = await createGhlContactWithoutReach(creds.apiKey, creds.locationId, {
    ...splitFullName(a.memberName),
    tags: ['family-member', 'chat-agent-lead'],
    source: 'chat-agent',
    customFields: [...(guardianField ? [{ id: guardianField, value: a.guardianName }] : []), ...(guardianPhoneField ? [{ id: guardianPhoneField, value: a.guardianPhone }] : [])],
  })
  if (!id) throw new Error("The family member's contact could not be created")
  if (rosterField) {
    const roster = ((await getGhlContactFieldValue(creds.apiKey, a.guardianContactId, rosterField)) ?? '').split(/,\s*/).filter(Boolean)
    if (!roster.some((n) => sameNameAsWritten(n, a.memberName))) {
      await updateGhlContact(creds.apiKey, a.guardianContactId, { customFields: [{ id: rosterField, value: [...roster, a.memberName].join(', ') }] }).catch(() => {})
    }
  }
  return id
}

/** Did this conversation create its contact (and so may correct its name), or did it match one the practice had? */
async function createdByConversation(conversationId: string): Promise<boolean> {
  const row = await prisma.agentConversation.findUnique({ where: { id: conversationId }, select: { contactWasCreated: true } })
  return Boolean(row?.contactWasCreated)
}

/**
 * The name fields that may be written to a contact that exists (Veit, 2026-12-10: no step renames a contact the
 * practice already has). A contact this conversation created can be corrected; one the practice had keeps its
 * name unless the name given is the same name as written.
 */
async function namesToWrite(creds: { apiKey: string }, conversationId: string, contactId: string, fullName: string): Promise<{ firstName?: string; lastName?: string }> {
  if (!fullName.trim()) return {}
  try {
    if (await createdByConversation(conversationId)) return splitFullName(fullName)
    const basics = await getGhlContactBasics(creds.apiKey, contactId)
    if (!sameNameAsWritten(basics.name, fullName)) return {}
  } catch (err) {
    logger.warn({ err, conversationId }, '[agent] the name on file could not be read; the contact keeps its name')
    return {}
  }
  return splitFullName(fullName)
}

/**
 * Create or match a contact WITHOUT renaming one the practice already has under the phone number. The intake of a
 * phone call, a callback and a guide request all key the contact by phone; a wife calling from her husband's
 * phone renamed his contact. Under another name:
 *   - with an email address the contact is keyed by that address instead (the visitor's own record; a guide
 *     must reach THEIR inbox, not the address of whoever owns the phone);
 *   - without one the contact on file is matched as it is, and a note records the name that was given.
 */
async function upsertKeepingNames(creds: { apiKey: string; locationId: string }, input: Parameters<typeof upsertGhlContact>[2]): Promise<Awaited<ReturnType<typeof upsertGhlContact>>> {
  const given = [input.firstName, input.lastName].filter(Boolean).join(' ').trim()
  if (given && input.phone) {
    let onFile: OnFile | null = null
    try {
      onFile = await contactOnFile(creds, input.phone)
    } catch (err) {
      logger.warn({ err }, '[agent] the contact on file could not be read before a contact was matched')
    }
    if (onFile && isAnotherName(onFile, given, input.email ?? null)) {
      if (input.email) {
        const { phone: _phone, ...byEmail } = input
        return upsertGhlContact(creds.apiKey, creds.locationId, byEmail)
      }
      const { firstName: _first, lastName: _last, ...unnamed } = input
      const result = await upsertGhlContact(creds.apiKey, creds.locationId, unnamed)
      if (result.contactId) {
        await createGhlContactNote(creds.apiKey, result.contactId, `ℹ️ The AI assistant was given the name "${given}" for this phone number. The contact is on file under another name and was not changed.`).catch(() => {})
      }
      // Matched, never created: later steps of the conversation must not rename it either.
      return { ...result, isNew: false }
    }
  }
  return upsertGhlContact(creds.apiKey, creds.locationId, input)
}

/**
 * Before a booking is promised in chat or on the phone: is the phone number on file under another name? The
 * assistant then asks, where it would otherwise say "you are booked" for a booking that stops (agent/engine.ts).
 * False on any failure: the booking step itself checks again.
 */
export async function phoneIsOnFileUnderAnotherName(ctx: AgentContext, conversationId: string, name: string, rawPhone: string): Promise<boolean> {
  try {
    const creds = await getGhlCredentials(ctx.ownerUserId)
    if (!creds) return false
    const known = await knownDetailsFor(conversationId)
    const email = (await typedEmailFor(conversationId, ctx.knowledge)) || primaryEmailOf(known)
    const own = await contactIdFor(conversationId)
    if (own) {
      // The conversation's own contact: asked about only when it was matched, not created, by this conversation.
      if (await createdByConversation(conversationId)) return false
      const basics = await getGhlContactBasics(creds.apiKey, own)
      return isAnotherName({ contactId: own, name: basics.name, email: basics.email ?? null }, name, email)
    }
    return isAnotherName(await contactOnFile(creds, normalizePhoneE164(rawPhone, ctx.countryCode)), name, email)
  } catch (err) {
    logger.warn({ err, conversationId }, '[agent] the contact on file could not be read before the booking')
    return false
  }
}

/**
 * Direct booking (missed-call sweep Part 4a): contact upsert (phone-first,
 * same convergence rules as callbacks) → GHL appointment at the validated
 * slot → audit row + note. No LLM call — the caller is live on the phone.
 */
/** What a booking left behind: the record the platform connector hands out as the booking's reference. */
export interface BookingOutcome {
  appointmentId: string
  /** True when the same patient already had this time booked: nothing new was made (no second appointment). */
  existing: boolean
  startTime: Date
  serviceKey: string | null
  practitioner: string | null
  /** The patient's contact (a family member's own record in a family booking). */
  contactId: string
  /** The contact the practice's confirmation goes to: the parent's in a family booking, else the patient's. */
  confirmationContactId: string
  /** Agent links: the agent handed over an email address and the practice had another one on file, which was kept. */
  emailOnFileKept?: boolean
}

export interface BookingOptions {
  /** Where the booking comes from, when it is not the conversation's own channel: a platform key's name ('muse'). */
  source?: string
  /** An email address handed over with the booking (agent links): on the contact before the appointment exists. */
  email?: string | null
  /** A move from outside the conversation that booked (agent links): the booking record that is moved. */
  replaceAppointmentId?: string | null
  /** 'new' | 'returning': a line in the note for the front desk, nothing else. */
  patientType?: 'new' | 'returning' | null
  /** A family booking (agent links): the appointment is for this person; the action's name and phone are the parent's. */
  familyMember?: { name: string } | null
  /**
   * The booking comes through an agent link (the platform connector or a practice's own link). Two rules follow
   * (2026-12-11):
   *   - the contact is found by the phone number of THIS call, never by the session. One agent session can carry
   *     several people; in the attack tests the second person booked in a session overwrote the name and the
   *     phone of the first one's contact, and both appointments sat on that one record;
   *   - an email address the practice already has for the contact is never replaced by one the agent hands over
   *     (Veit): whoever knows a patient's name and mobile number could otherwise redirect that patient's emails.
   */
  agentLink?: boolean
}

export async function executeBooking(
  ctx: AgentContext,
  conversationId: string,
  action: Extract<AgentAction, { type: 'book_appointment' }>,
  opts: BookingOptions = {},
): Promise<BookingOutcome> {
  const creds = await getGhlCredentials(ctx.ownerUserId)
  if (!creds) throw new Error('No GHL credentials for account owner')
  const account = await prisma.account.findUnique({
    where: { id: ctx.accountId },
    select: { agentBookingMode: true, agentBookingCalendarId: true, agentBookingConfig: true },
  })
  const { isDirectMode, providerFor } = await import('../lib/booking')
  const mode = account?.agentBookingMode ?? 'off'
  if (!isDirectMode(mode)) throw new Error(`Booking not enabled in direct mode (mode=${mode})`)
  const provider = providerFor(mode)

  // Multi-service (wellness plan Phase 1): a named service books on ITS
  // calendar. The validator already pinned slot↔service; an unknown key here
  // means config changed mid-conversation — fail loudly, never book wrong.
  const { parseBookingServices, servicePools, servicesForMode, serviceProviderTarget } = await import('../lib/booking/services')
  const services = servicesForMode(parseBookingServices(account?.agentBookingConfig), mode)
  let service = action.service ? (services?.find((s) => s.key === action.service) ?? null) : null
  // Practitioners with a calendar each (the same appointment type in Settings). A booking under the pool's code
  // has no practitioner yet: it goes to the one with the most free time that day (agent/booking.ts).
  const pools = servicePools(services)
  const pool = action.service && !service ? (pools.find((p) => p.key === action.service) ?? null) : null
  if (pool) {
    service = await poolMemberForBooking(ctx.accountId, ctx.ownerUserId, pool, action.slotStart)
    if (!service) throw new Error(`No practitioner of "${pool.label}" is free at ${action.slotStart} any more`)
  }
  if (action.service && !service) throw new Error(`Unknown booking service '${action.service}'`)
  /** The practitioner this booking is with, when the service is one practitioner's calendar. */
  const bookedWith = service && pools.some((p) => p.members.some((m) => m.key === service!.key)) ? service.label : null

  // A move (agent/move.ts): the booking of this conversation that this one replaces. Looked up before anything is
  // booked: a move without its old booking would leave the visitor with two appointments.
  const replaced = opts.replaceAppointmentId
    ? await prisma.agentAppointment.findFirst({ where: { id: opts.replaceAppointmentId, accountId: ctx.accountId }, select: { id: true, ghlEventId: true, startTime: true, ghlContactId: true, guardianContactId: true, patientName: true } })
    : action.replaces
      ? await prisma.agentAppointment.findFirst({ where: { conversationId, startTime: new Date(action.replaces) }, select: { id: true, ghlEventId: true, startTime: true, ghlContactId: true, guardianContactId: true, patientName: true } })
      : null
  if ((action.replaces || opts.replaceAppointmentId) && !replaced) throw new Error(`The booking to move (${opts.replaceAppointmentId ?? action.replaces}) is not a booking of this conversation`)
  const oldEvent = replaced ? { id: replaced.ghlEventId, start: replaced.startTime.toISOString() } : null

  const phone = normalizePhoneE164(action.phone, ctx.countryCode)
  const tags = ['appointment-booked', 'chat-agent-lead']
  const known = await knownDetailsFor(conversationId)
  // An address the visitor wrote in this chat before or with the booking request, and nobody stored: it goes on
  // the contact now, BEFORE the appointment exists, so the confirmation that the new appointment starts in the
  // CRM (text and email) already has it. The newest address wins.
  const typedEmail = await typedEmailFor(conversationId, ctx.knowledge)
  // Through an agent link nothing is taken over from the session: not an address an earlier call gave, not its contact.
  const email = opts.agentLink ? opts.email?.trim() || null : opts.email?.trim() || typedEmail || primaryEmailOf(known)
  const existingId = opts.agentLink ? null : await contactIdFor(conversationId)
  let contactId: string | null = existingId
  // A contact the practice already has under this phone is never renamed by a booking (agent/identity.ts). A
  // move books for the patient the booking is already for, so there is nothing to ask.
  // The same holds for the conversation's own contact when it was MATCHED, not created, earlier in the conversation
  // (a call from somebody else's phone: the intake step found that person's contact).
  let onFile: OnFile | null = null
  if (!replaced) {
    if (!existingId) onFile = await contactOnFile(creds, phone)
    else if (!(await createdByConversation(conversationId))) {
      const basics = await getGhlContactBasics(creds.apiKey, existingId)
      onFile = { contactId: existingId, name: basics.name, email: basics.email ?? null }
    }
  }
  if (onFile && isAnotherName(onFile, action.name, email) && !action.samePerson) throw new PhoneOnFileUnderAnotherName()
  const sameAddress = (a: string | null | undefined, b: string | null | undefined) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase()
  const emailOnFileKept = Boolean(opts.agentLink && !replaced && onFile?.email && email && !sameAddress(onFile.email, email))
  // What may be written onto the contact, and what the appointment is made with.
  const emailToWrite = emailOnFileKept ? null : email
  const emailInForce = emailOnFileKept ? onFile!.email : email
  if (replaced?.ghlContactId) {
    // A move: the booking stays on the record it is on. Nothing about the contact is written.
    contactId = replaced.ghlContactId
  } else if (onFile && isAnotherName(onFile, action.name, email)) {
    // The same person, confirmed: the booking goes on the record as it is. The name on file stays.
    contactId = onFile.contactId
    if (email && !onFile.email) await updateGhlContact(creds.apiKey, onFile.contactId, { email })
    await addGhlContactTags(creds.apiKey, onFile.contactId, tags)
    await prisma.agentConversation.update({ where: { id: conversationId }, data: { ghlContactId: onFile.contactId } })
  } else if (existingId) {
    await updateGhlContact(creds.apiKey, existingId, { phone, ...(await namesToWrite(creds, conversationId, existingId, action.name)), ...(email ? { email } : {}) })
    await addGhlContactTags(creds.apiKey, existingId, tags)
  } else {
    const result = await upsertKeepingNames(creds, {
      phone,
      ...splitFullName(action.name),
      ...(emailToWrite ? { email: emailToWrite } : {}),
      tags,
      source: 'chat-agent',
    })
    contactId = result.contactId ?? null
    if (contactId) {
      await prisma.agentConversation.update({ where: { id: conversationId }, data: { ghlContactId: contactId } })
    }
  }
  if (!contactId) throw new Error('Booking contact upsert returned no contact id')
  // A family booking (plan muse-connector, Decision 9): the contact above is the PARENT's (the phone is theirs,
  // the confirmation goes to them); the appointment is made on the family member's own record, which has no
  // phone and no email, so that no text can reach a child and no parent's contact is renamed.
  const memberName = replaced ? (replaced.guardianContactId ? replaced.patientName : null) : opts.familyMember?.name.trim() || null
  const guardianContactId: string | null = replaced ? (replaced.guardianContactId ?? null) : memberName ? contactId : null
  const patientContactId: string = !replaced && memberName ? await familyMemberContact(creds, ctx.accountId, { guardianContactId: contactId, guardianName: action.name, guardianPhone: phone, memberName }) : contactId
  const patientName = memberName ?? action.name
  const confirmationContactId = guardianContactId ?? contactId
  // In a move the action carries the patient's name; who booked is the parent on record.
  const bookedBy = replaced && guardianContactId ? ((await getGhlContactBasics(creds.apiKey, guardianContactId)).name ?? null) : null
  const zone = (await prisma.settings.findUnique({ where: { userId: ctx.ownerUserId }, select: { socialTimezone: true } }))?.socialTimezone ?? null
  const whenLabel = labelForSlot(action.slotStart, zone)
  if (typedEmail) {
    await markEmailStored(conversationId, typedEmail).catch((err) => logger.warn({ err, conversationId }, '[agent] could not record the stored email on the booking reply'))
  }

  // A practitioner the visitor asked for (agent/practitioners.ts): the appointment is assigned to them, when the
  // booked time is one of their own free times. One shared CRM calendar, website chat and phone only.
  let practitioner: Practitioner | null = null
  /** The practitioner comes from the appointment that is moved, not from the visitor's words. */
  let keptFromOld = Boolean(action.keptPractitioner)
  if (mode === 'direct-ghl' && !service) {
    try {
      const convo = await prisma.agentConversation.findUnique({ where: { id: conversationId }, select: { channel: true } })
      const calendarId = account?.agentBookingCalendarId ?? null
      const team = convo && ['web', 'voice', 'mcp'].includes(convo.channel) ? await practitionersFor(ctx.accountId, ctx.ownerUserId, calendarId) : []
      if (team.length) {
        // The practitioner the booking was pinned to (agent/practitioner-choice.ts), else the one the visitor
        // asked for by name.
        const pinned = action.assignee ? (team.find((m) => m.userId === action.assignee!.userId) ?? null) : null
        const said = pinned ? [] : await prisma.agentMessage.findMany({ where: { conversationId, role: 'visitor' }, orderBy: { createdAt: 'desc' }, take: 11, select: { content: true, createdAt: true } })
        let asked = pinned ?? conversationPractitioner(said.map((m) => ({ text: m.content, at: m.createdAt })), team)
        // A move with nobody asked for: the team member who has the old appointment keeps it, when free at the new time.
        if (!asked && oldEvent) {
          const was = await getGhlAppointmentAssignee(creds.apiKey, oldEvent.id).catch(() => null)
          asked = was ? (team.find((m) => m.userId === was) ?? null) : null
          keptFromOld = Boolean(asked)
        }
        if (asked) {
          const settings = await prisma.settings.findUnique({ where: { userId: ctx.ownerUserId }, select: { socialTimezone: true } })
          const own = await memberFreeTimes(ctx.accountId, ctx.ownerUserId, { calendarId, config: account?.agentBookingConfig ?? null }, asked.userId, settings?.socialTimezone ?? null)
          if (own.some((iso) => Date.parse(iso) === Date.parse(action.slotStart))) practitioner = asked
          else if (!pinned) keptFromOld = false
          // The visitor was told this practitioner: an appointment the calendar hands to somebody else is not made.
          else if (pinned) throw new PinnedPractitionerNotFree(`${pinned.name} is not free at ${action.slotStart} any more`)
        }
      }
    } catch (err) {
      if (err instanceof PinnedPractitionerNotFree) throw err
      logger.warn({ err, conversationId }, '[agent] practitioner could not be resolved for the booking; the calendar assigns one')
    }
  }

  const target = { accountId: ctx.accountId, ownerUserId: ctx.ownerUserId, ...serviceProviderTarget(mode, account?.agentBookingConfig ?? null, service, account?.agentBookingCalendarId ?? null) }
  const withWhom = bookedWith ?? practitioner?.name ?? null
  // The same patient at the same time is the same booking (plan muse-connector, Meta's "no duplicate bookings"):
  // an agent that retries, or a calendar that takes several people per time, gets the booking that exists and
  // no second appointment. A booking the diary reports as cancelled does not count: the patient may book again.
  if (!replaced) {
    const same = await prisma.agentAppointment.findFirst({
      where: { accountId: ctx.accountId, ghlContactId: patientContactId, startTime: new Date(action.slotStart) },
      orderBy: { createdAt: 'desc' },
      select: { id: true, ghlEventId: true, startTime: true, serviceKey: true, practitioner: true },
    })
    if (same?.id) {
      let state = 'unknown'
      try {
        if (typeof provider.status === 'function') state = await provider.status(target, same.ghlEventId)
      } catch (err) {
        logger.warn({ err, conversationId }, '[agent] could not read the state of an existing booking; it counts as standing')
      }
      if (state !== 'cancelled') {
        logger.info({ accountId: ctx.accountId, conversationId, appointmentId: same.id }, '[agent] the same patient already has this time booked: no second appointment')
        return { appointmentId: same.id, existing: true, startTime: same.startTime, serviceKey: same.serviceKey ?? null, practitioner: same.practitioner ?? null, contactId: patientContactId, confirmationContactId }
      }
    }
  }
  const source = opts.source ?? (await conversationMeta(conversationId).then((m) => (m.channel === 'web' ? 'widget' : m.channel)).catch(() => null))

  // A move is told as a move (Veit, 2026-12-30). The new appointment in the CRM calendar runs the practice's
  // "Booking Confirmation", which until now told the person "you're booked" a second time. With the mark on the
  // appointment's contact it says "moved" instead and takes the mark off. A new booking takes a left-over mark off
  // first, so that it is never told as a move. Only where the appointment is in the CRM calendar.
  const marksMoves = mode === 'direct-ghl'
  if (marksMoves && replaced) await addGhlContactTags(creds.apiKey, patientContactId, [MOVED_TAG]).catch((err) => logger.warn({ err, conversationId }, '[agent] the mark for a moved appointment could not be set'))
  else if (marksMoves) await removeGhlContactTags(creds.apiKey, patientContactId, [MOVED_TAG]).catch(() => {})

  // Provider-side booking (ghl calendar / Cliniko diary / …). The GHL CRM
  // contact above is universal; the provider owns its own system's records.
  const booked = await provider.book(
    target,
    {
      slotStart: action.slotStart,
      name: patientName,
      phone,
      email: emailInForce ?? null,
      ghlContactId: patientContactId,
      assignedUserId: practitioner?.userId ?? null,
      title: memberName ? `${memberName} (family)${bookedBy || !replaced ? ` · booked by ${bookedBy ?? action.name}` : ''}` : null,
    },
  ).catch(async (err) => {
    // Nothing was booked, so nothing moved: the mark comes off again.
    if (marksMoves && replaced) await removeGhlContactTags(creds.apiKey, patientContactId, [MOVED_TAG]).catch(() => {})
    throw err
  })

  const facts = { phoneE164: phone, patientName, serviceKey: service?.key ?? null, practitioner: withWhom, guardianContactId }
  let appointmentId: string
  if (replaced) {
    // A moved booking stays ONE booking of this conversation: its record now points at the new appointment.
    await prisma.agentAppointment.update({ where: { id: replaced.id }, data: { ghlEventId: booked.externalId, ghlContactId: patientContactId, startTime: new Date(action.slotStart), ...facts } })
    appointmentId = replaced.id
  } else {
    const row = await prisma.agentAppointment.create({
      data: {
        accountId: ctx.accountId,
        conversationId,
        provider: mode.replace('direct-', ''),
        ghlEventId: booked.externalId,
        ghlContactId: patientContactId,
        startTime: new Date(action.slotStart),
        source,
        ...facts,
      },
    })
    appointmentId = (row as { id?: string } | null)?.id ?? ''
  }
  // The new time is booked; now the old appointment is removed from the calendar. When that fails the visitor
  // holds two appointments: the new one stands, we are alerted, and the note below tells the practice.
  let oldRemoved = true
  if (replaced) {
    try {
      await provider.cancel(target, oldEvent!.id)
    } catch (err) {
      oldRemoved = false
      logger.error({ err, conversationId, oldEvent: oldEvent!.id }, '[agent] moved booking: the old appointment could not be removed')
      await sendFailureAlert({
        errorType: 'agent-move-old-appointment-left',
        message: `Chat agent moved an appointment for account ${ctx.accountId}: the new time ${action.slotStart} is booked, but the old appointment (${oldEvent!.start}, event ${oldEvent!.id}) could not be removed from the calendar. It has to be removed by hand.`,
        context: { accountId: ctx.accountId, conversationId },
      }).catch(() => {})
    }
  }
  // The taken slot must vanish from the next turn's offer list immediately (and a moved booking's old time returns).
  clearBookingCacheFor(ctx.accountId)
  // Who the appointment is with goes onto the booking reply's row, so that the assistant can say it later.
  if (withWhom) {
    try {
      const row = await prisma.agentMessage.findFirst({ where: { conversationId, role: 'assistant' }, orderBy: { createdAt: 'desc' }, select: { id: true, action: true } })
      const a = row?.action as Record<string, unknown> | null
      if (row && a && a.type === 'book_appointment') await prisma.agentMessage.update({ where: { id: row.id }, data: { action: { ...a, bookedWith: withWhom } as never } })
    } catch (err) {
      logger.warn({ err, conversationId }, '[agent] could not record who the appointment is with (booking landed)')
    }
  }

  // "Booking Time" custom field (human-readable, clinic-local): the
  // tag-triggered email-confirmation workflow merges {{contact.booking_time}}
  // — tag workflows can't see appointment merge fields.
  /** The old time of a moved booking as the practice reads it ("Thursday, December 10 at 9:00 AM"). */
  let movedFrom = oldEvent?.start ?? null
  try {
    const settings = await prisma.settings.findUnique({ where: { userId: ctx.ownerUserId }, select: { socialTimezone: true } })
    const { labelForSlot } = await import('./booking')
    if (oldEvent) movedFrom = labelForSlot(oldEvent.start, settings?.socialTimezone ?? null)
    const slotLabel = labelForSlot(action.slotStart, settings?.socialTimezone ?? null)
    const label = bookingTimeLabel(service?.label, slotLabel)
    const fieldId = await getBookingTimeFieldId(creds.apiKey, creds.locationId)
    const patientFieldId = memberName ? await getContactFieldIdByName(creds.apiKey, creds.locationId, 'Booking Patient') : null
    const fields = [...(fieldId ? [{ id: fieldId, value: label }] : []), ...(patientFieldId ? [{ id: patientFieldId, value: memberName! }] : [])]
    if (fields.length) await updateGhlContact(creds.apiKey, confirmationContactId, { customFields: fields })
    // A family booking: the appointment is on a record without a phone, so the practice's own confirmation has
    // nobody to reach. This tag starts the parent's confirmation (a CRM automation on the tag, which removes it).
    if (memberName) {
      await removeGhlContactTags(creds.apiKey, confirmationContactId, ['family-booking-confirm']).catch(() => {})
      await addGhlContactTags(creds.apiKey, confirmationContactId, ['family-booking-confirm'])
    }
  } catch (err) {
    logger.warn({ err, conversationId }, '[agent] booking-time field write failed (booking landed)')
  }

  if (memberName && guardianContactId) {
    await createGhlContactNote(creds.apiKey, guardianContactId, `${replaced ? '🔁 Moved' : '📅 Booked'} by the AI assistant for family member ${memberName}: ${whenLabel}. The appointment is on ${memberName}'s own contact.`).catch(() => {})
  }
  const origin = bookingNoteOrigin(source, Boolean(opts.agentLink))
  await createGhlContactNote(
    creds.apiKey,
    patientContactId,
    [
      replaced ? '🔁 Appointment moved by the AI assistant' : origin.heading,
      ...(memberName ? [`Family member of ${bookedBy ?? (replaced ? 'the contact with phone' : action.name)} (${phone}); new details are collected at check-in.`] : []),
      ...(replaced
        ? [
            `Moved from: ${movedFrom}`,
            oldRemoved ? 'The old appointment was removed from the calendar.' : '⚠️ The old appointment could NOT be removed from the calendar automatically. Please remove it by hand.',
          ]
        : []),
      ...(service ? [`Service: ${service.label}`] : []),
      ...(practitioner ? [keptFromOld ? `Practitioner: ${practitioner.name} (the same as before the move)` : `Practitioner asked for: ${practitioner.name}`] : []),
      ...(bookedWith
        ? [pool ? `Practitioner: ${bookedWith} (the visitor had no preference; chosen by free time that day)` : keptFromOld ? `Practitioner: ${bookedWith} (the same as before the move)` : `Practitioner asked for: ${bookedWith}`]
        : []),
      ...(opts.patientType ? [opts.patientType === 'new' ? 'New patient' : 'Returning patient'] : []),
      `Start: ${action.slotStart}`,
      `${origin.who}: ${action.name} (${phone})`,
    ].join('\n'),
  ).catch((err) => logger.warn({ err, conversationId }, '[agent] booking note failed (appointment landed)'))

  logger.info(
    { accountId: ctx.accountId, conversationId, provider: mode, externalId: booked.externalId, slot: action.slotStart, service: action.service ?? undefined },
    '[agent] appointment booked via voice',
  )
  return { appointmentId, existing: false, startTime: new Date(action.slotStart), serviceKey: service?.key ?? null, practitioner: withWhom, contactId: patientContactId, confirmationContactId, emailOnFileKept }
}

async function executeCapture(
  ctx: AgentContext,
  conversationId: string,
  action: Extract<AgentAction, { type: 'capture_contact' }>,
): Promise<void> {
  const docs = await prisma.leadGenDocument.findMany({
    where: { accountId: ctx.accountId, status: 'live', driveFileId: { not: null }, slug: { notIn: NON_PATIENT_DOC_SLUGS } },
    select: { id: true, slug: true, driveFileId: true, ghlTagNames: true },
  })
  const matched = docs.find((d) => d.slug === action.guideSlug) ?? null

  // Drive grant-all first — same posture as the Spine Check: the lead must
  // never hit a request-access wall when drip links arrive.
  if (driveConfigured()) {
    for (const doc of docs) {
      await grantReader(doc.driveFileId!, action.email, false).catch((err) =>
        logger.warn({ documentId: doc.id, err }, '[agent] drive grant failed (request-access flow remains)'),
      )
    }
  }

  let captureId: string | null = null
  if (matched) {
    const capture = await prisma.leadCapture.create({
      data: {
        documentId: matched.id,
        accountId: ctx.accountId,
        requesterEmail: action.email,
        proposalId: `chat-agent:${randomUUID()}`,
        status: 'ghl_failed', // upgraded below on success
      },
    })
    captureId = capture.id
  }

  const creds = await getGhlCredentials(ctx.ownerUserId)
  if (!creds) throw new Error('No GHL credentials for account owner')
  const guideTags = matched ? (matched.ghlTagNames.length ? matched.ghlTagNames : [`leadgen-${matched.slug}`]) : []
  const tags = [...guideTags, 'chat-agent-lead']

  const known = await knownDetailsFor(conversationId)
  const existingId = await contactIdFor(conversationId)
  let contactId: string | null = existingId
  if (existingId) {
    // Converge on the callback-created contact. The capture email only takes
    // the primary slot when no deliberately-chosen email exists (user rule:
    // the add_contact_email address always wins the primary slot).
    await updateGhlContact(creds.apiKey, existingId, {
      ...(known.preferredEmail ? {} : { email: action.email }),
      ...(action.name ? await namesToWrite(creds, conversationId, existingId, action.name) : {}),
      ...(action.phone ? { phone: normalizePhoneE164(action.phone, ctx.countryCode) } : {}),
    })
    await addGhlContactTags(creds.apiKey, existingId, tags)
  } else {
    const result = await upsertKeepingNames(creds, {
      email: action.email,
      ...((action.name ?? known.name) ? splitFullName((action.name ?? known.name)!) : {}),
      ...(action.phone ?? known.phone
        ? { phone: normalizePhoneE164((action.phone ?? known.phone)!, ctx.countryCode) }
        : {}),
      tags,
      source: 'chat-agent',
    })
    contactId = result.contactId ?? null
    if (contactId) {
      await prisma.agentConversation.update({
        where: { id: conversationId },
        data: { ghlContactId: contactId, ...(result.isNew === true ? { contactWasCreated: true } : {}) },
      })
    }
  }
  if (captureId) {
    await prisma.leadCapture.update({
      where: { id: captureId },
      data: { status: 'captured', ghlContactId: contactId },
    })
  }
  logger.info({ accountId: ctx.accountId, conversationId, guide: action.guideSlug, converged: Boolean(existingId) }, '[agent] capture → GHL + drip')
}

export async function executeAddEmail(
  ctx: AgentContext,
  conversationId: string,
  action: Extract<AgentAction, { type: 'add_contact_email' }>,
): Promise<void> {
  const conversation = await prisma.agentConversation.findUnique({
    where: { id: conversationId },
    select: { ghlContactId: true },
  })
  if (!conversation?.ghlContactId) return
  const creds = await getGhlCredentials(ctx.ownerUserId)
  if (!creds) throw new Error('No GHL credentials for account owner')
  await updateGhlContact(creds.apiKey, conversation.ghlContactId, { email: action.email })
  logger.info({ accountId: ctx.accountId, conversationId }, '[agent] backup email added to contact')

  // Guide-email correction (C3 2026-10-08): the Drive grant AND the drip's
  // first email (the one carrying the guide link) went to the ORIGINAL
  // capture address — a misspelled address means the lead never got the
  // guide. When this conversation captured a guide and the address CHANGED:
  // re-grant Drive to the new address and remove+re-add the guide tags so
  // the drip (re-entry is enabled on those workflows) re-delivers from
  // email 1 to the corrected inbox. Sends to the old misspelled address
  // just bounce; duplication is a non-issue.
  const captureRows = await prisma.agentMessage.findMany({
    where: { conversationId, role: 'assistant', action: { path: ['type'], equals: 'capture_contact' } },
    select: { action: true },
  })
  const captured = captureRows
    .map((r) => r.action as { email?: unknown; guideSlug?: unknown } | null)
    .filter((a): a is { email?: unknown; guideSlug?: unknown } => Boolean(a))
  const capturedEmails = captured
    .map((a) => (typeof a.email === 'string' ? a.email.toLowerCase() : ''))
    .filter(Boolean)
  if (capturedEmails.length && !capturedEmails.includes(action.email.toLowerCase())) {
    const docs = await prisma.leadGenDocument.findMany({
      where: { accountId: ctx.accountId, status: 'live', driveFileId: { not: null }, slug: { notIn: NON_PATIENT_DOC_SLUGS } },
      select: { id: true, slug: true, driveFileId: true, ghlTagNames: true },
    })
    if (driveConfigured()) {
      for (const doc of docs) {
        await grantReader(doc.driveFileId!, action.email, false).catch((err) =>
          logger.warn({ documentId: doc.id, err }, '[agent] re-grant after email correction failed'),
        )
      }
    }
    const capturedSlugs = captured.map((a) => (typeof a.guideSlug === 'string' ? a.guideSlug : null)).filter(Boolean)
    const dripTags = docs
      .filter((d) => capturedSlugs.includes(d.slug))
      .flatMap((d) => (d.ghlTagNames.length ? d.ghlTagNames : [`leadgen-${d.slug}`]))
    if (dripTags.length) {
      await removeGhlContactTags(creds.apiKey, conversation.ghlContactId, dripTags).catch(() => {})
      await addGhlContactTags(creds.apiKey, conversation.ghlContactId, dripTags)
      logger.info(
        { accountId: ctx.accountId, conversationId, dripTags },
        '[agent] guide email corrected — drip re-fired to the new address',
      )
    }
    // Audit trail: point the capture rows at the corrected address.
    await prisma.leadCapture
      .updateMany({
        where: { accountId: ctx.accountId, requesterEmail: { in: capturedEmails }, proposalId: { startsWith: 'chat-agent:' } },
        data: { requesterEmail: action.email },
      })
      .catch(() => {})
  }

  // Booking email confirmation (user design 2026-10-06): voice callers give
  // their email AFTER booking, when the appointment-triggered workflow has
  // already run (and skipped its email step). The tag fires the second,
  // tag-triggered workflow — ONLY when this conversation actually booked,
  // so callback-only visitors never get a phantom appointment email.
  const booked = await prisma.agentAppointment.findFirst({ where: { conversationId }, select: { id: true } })
  if (booked) {
    await addGhlContactTags(creds.apiKey, conversation.ghlContactId, ['booking-email-confirm']).catch((err) =>
      logger.warn({ err, conversationId }, '[agent] booking-email-confirm tag failed'),
    )
    logger.info({ accountId: ctx.accountId, conversationId }, '[agent] booking email confirmation tagged')
  }
}

/**
 * After a reply in a written chat: an address the visitor wrote, after a booking or a callback was arranged, that
 * the assistant did not store. The existing step stores it (contact, then the tag that starts the email
 * confirmation when this conversation booked). See agent/typed-email.ts.
 *
 * Not on the reply that books (the address went on the contact before the appointment, executeBooking), and not
 * when the reply stored an address itself. A callback for somebody else (a spouse, a child) is left alone: the
 * address would land on the visitor's own contact.
 */
export async function settleTypedEmail(
  ctx: AgentContext,
  conversationId: string,
  assistantMessageId: string,
  action: AgentAction | null,
): Promise<string | null> {
  if (action && ['book_appointment', 'add_contact_email', 'capture_contact'].includes(action.type)) return null
  const convo = await prisma.agentConversation.findUnique({ where: { id: conversationId }, select: { channel: true, ghlContactId: true } })
  if (!convo?.ghlContactId || !TYPED_CHANNELS.includes(convo.channel)) return null
  const rows = await conversationEmailRows(conversationId)
  // A reply whose action failed or was rejected is left alone; the next reply settles the address. One case is
  // settled at once (suite of 2026-12-11, 1 run in 3): the rejected step was itself an attempt to save contact
  // details. The visitor had written "please send the confirmation to jane.doe@example.com", the assistant used
  // update_contact_details for it (rejected: that step takes a name or a phone) and answered that the
  // confirmation goes to that address. The visitor wrote nothing more, so no next reply came to settle it.
  const own = rows.find((r) => r.id === assistantMessageId)?.action as { type?: unknown; attempted?: unknown } | null
  const triedToSave = own?.type === '_dropped' && ['update_contact_details', 'add_contact_email'].includes(String(own.attempted))
  if (typeof own?.type === 'string' && own.type.startsWith('_') && !triedToSave) return null
  const typed = pendingTypedEmail(rows, practiceOwnAddress(ctx.knowledge))
  if (!typed) return null
  const callbackArranged = rows.some((r) => r.role === 'assistant' && (r.action as { type?: unknown } | null)?.type === 'request_callback')
  const booked = await prisma.agentAppointment.findFirst({ where: { conversationId }, select: { id: true } })
  if (!booked && !callbackArranged) return null
  if (action?.type === 'request_callback') {
    const known = await knownDetailsFor(conversationId)
    const theirs = !known.name || !action.name || known.name.trim().toLowerCase() === action.name.trim().toLowerCase()
    if (!theirs) return null
  }
  await executeAddEmail(ctx, conversationId, { type: 'add_contact_email', email: typed })
  await markEmailStored(conversationId, typed, assistantMessageId, { overRejectedSave: triedToSave })
  logger.info({ accountId: ctx.accountId, conversationId, booked: Boolean(booked) }, '[agent] an email the visitor wrote was stored by code')
  return typed
}

/**
 * Voice intake (start-of-call name + disconnect number): INSERT-ONLY GHL
 * convergence — upsert-by-phone silently merges onto an existing contact or
 * creates a lead, and the conversation stores the CONFIRMED callback number
 * (network caller-id is often anonymous and always spoofable — it is never
 * treated as identity, and nothing stored in GHL is ever read back to the
 * caller from here).
 */
async function executeIntake(
  ctx: AgentContext,
  conversationId: string,
  action: Extract<AgentAction, { type: 'intake_details' }>,
): Promise<void> {
  // The confirmed number becomes the conversation's callback/rescue key.
  if (action.phone) {
    const phone = normalizePhoneE164(action.phone, ctx.countryCode)
    await prisma.agentConversation
      .update({ where: { id: conversationId }, data: { callerPhone: phone } })
      .catch(() => {})
  }
  // GHL: converge/create only when we have a phone (the dedupe key). A
  // name-only intake stays conversation-local until an action needs GHL.
  if (!action.phone) return
  const meta = await conversationMeta(conversationId)
  if (meta.ghlContactId) {
    if (action.name) {
      const creds = await getGhlCredentials(ctx.ownerUserId)
      if (creds) await updateGhlContact(creds.apiKey, meta.ghlContactId, await namesToWrite(creds, conversationId, meta.ghlContactId, action.name)).catch(() => {})
    }
    return
  }
  const creds = await getGhlCredentials(ctx.ownerUserId)
  if (!creds) return
  const result = await upsertKeepingNames(creds, {
    phone: normalizePhoneE164(action.phone, ctx.countryCode),
    ...(action.name ? splitFullName(action.name) : {}),
    tags: ['chat-agent-lead'],
    source: 'chat-agent',
  })
  if (result.contactId) {
    await prisma.agentConversation.update({ where: { id: conversationId }, data: { ghlContactId: result.contactId, ...(result.isNew === true ? { contactWasCreated: true } : {}) } })
    logger.info({ conversationId, accountId: ctx.accountId }, '[agent] intake → GHL contact converged')
  }
}

/**
 * Voice SMS delivery (voice-sms plan): text the guide/booking link through
 * the clinic's GHL location. Deterministic templates; converges on the
 * conversation's contact; capped per conversation; a FAILED send latches
 * voiceSmsAvailable=false so future calls fall back to email delivery
 * (attempt-and-latch — GHL has no clean SMS-capability pre-probe).
 */
async function executeVoiceSms(
  ctx: AgentContext,
  conversationId: string,
  action: Extract<AgentAction, { type: 'send_guide_link' } | { type: 'send_booking_link' }>,
): Promise<void> {
  const meta = await conversationMeta(conversationId)
  // Voice texts links by design; web does too once the SMS self-test flag is
  // on — but ONLY when the model attached a phone (a phoneless web
  // send_guide_link is the normal in-chat card, not an SMS). DM stays
  // excluded — links go in-thread there.
  if (meta.channel !== 'voice' && !(meta.channel === 'web' && action.phone)) return

  const rawPhone = action.phone ?? meta.callerPhone
  if (!rawPhone) {
    logger.warn({ conversationId, action: action.type }, '[agent] voice SMS without a phone — skipped')
    await prisma.agentConversation
      .update({ where: { id: conversationId }, data: { flagged: true, flagReason: `sms-no-phone:${action.type}` } })
      .catch(() => {})
    return
  }

  // Per-conversation cap (abuse guard).
  const sent = await prisma.agentMessage.count({
    where: {
      conversationId,
      role: 'assistant',
      OR: [
        { action: { path: ['type'], equals: 'send_guide_link' } },
        { action: { path: ['type'], equals: 'send_booking_link' } },
      ],
    },
  })
  if (sent > SMS_PER_CONVERSATION_CAP) {
    logger.warn({ conversationId, sent }, '[agent] voice SMS cap reached — skipped')
    return
  }

  // Body: deterministic template, never model text.
  let body: string | null = null
  if (action.type === 'send_guide_link') {
    const guide = ctx.guides.find((g) => g.slug === action.slug)
    if (guide?.driveLink) body = buildGuideSms(ctx.practiceName, guide.title, guide.driveLink)
  } else if (ctx.bookingUrl) {
    body = buildBookingSms(ctx.practiceName, ctx.bookingUrl)
  }
  if (!body) {
    logger.warn({ conversationId, action: action.type }, '[agent] voice SMS has no link to send — skipped')
    await prisma.agentConversation
      .update({ where: { id: conversationId }, data: { flagged: true, flagReason: `sms-no-link:${action.type}` } })
      .catch(() => {})
    return
  }

  const creds = await getGhlCredentials(ctx.ownerUserId)
  if (!creds) throw new Error('No GHL credentials for account owner')
  const phone = normalizePhoneE164(rawPhone, ctx.countryCode)

  // Converge on the conversation's contact (or create it phone-first).
  let contactId = meta.ghlContactId
  if (!contactId) {
    const known = await knownDetailsFor(conversationId)
    const result = await upsertKeepingNames(creds, {
      phone,
      ...(known.name ? splitFullName(known.name) : {}),
      tags: ['chat-agent-lead'],
      source: 'chat-agent',
    })
    contactId = result.contactId ?? null
    if (contactId) {
      await prisma.agentConversation.update({ where: { id: conversationId }, data: { ghlContactId: contactId, ...(result.isNew === true ? { contactWasCreated: true } : {}) } })
    }
  }
  if (!contactId) throw new Error('voice SMS: no GHL contact')

  const ok = await sendGhlConversationMessage(creds.apiKey, { type: 'SMS', contactId, message: body })
  if (!ok) {
    // Latch: this location can't SMS — stop promising texts on future calls.
    await prisma.voiceAgentConfig
      .updateMany({ where: { accountId: ctx.accountId }, data: { voiceSmsAvailable: false } })
      .catch(() => {})
    await prisma.agentConversation
      .update({ where: { id: conversationId }, data: { flagged: true, flagReason: `sms-failed:${action.type}` } })
      .catch(() => {})
    logger.error(
      { conversationId, accountId: ctx.accountId, action: action.type },
      '[agent] voice SMS send FAILED — voiceSmsAvailable latched false (email fallback from next call)',
    )
    return
  }
  await addGhlContactTags(creds.apiKey, contactId, ['sms-sent']).catch(() => {})
  logger.info({ conversationId, accountId: ctx.accountId, action: action.type }, '[agent] voice SMS sent')
}

/**
 * Execute a validated action. Never throws — failures alert + flag but the
 * visitor's reply has already shipped.
 */
export async function executeAgentAction(
  ctx: AgentContext,
  conversationId: string,
  action: AgentAction,
  assistantMessageId?: string,
): Promise<{ visitorLine: string | null } | undefined> {
  try {
    switch (action.type) {
      case 'request_callback':
        await executeCallback(ctx, conversationId, action)
        break
      case 'book_appointment':
        await executeBooking(ctx, conversationId, action)
        break
      case 'capture_contact':
        await executeCapture(ctx, conversationId, action)
        break
      case 'add_contact_email':
        await executeAddEmail(ctx, conversationId, action)
        break
      case 'send_guide_link':
        await executeDmGuideTags(ctx, conversationId, action.slug)
        await executeVoiceSms(ctx, conversationId, action)
        break
      case 'send_booking_link':
        // Web renders the booking card client-side; voice texts the link.
        await executeVoiceSms(ctx, conversationId, action)
        break
      case 'offer_human_choice': {
        // Buttons render client-side; the only server work at offer time is
        // the summary, so the WhatsApp button's prefill is ready on first tap.
        const s = await handoffSummary(ctx, conversationId)
        return { visitorLine: s.visitorLine }
      }
      case 'request_human':
        return await executeRequestHuman(ctx, conversationId, action)
      case 'update_contact_details':
        await executeUpdateContactDetails(ctx, conversationId, action)
        break
      case 'intake_details':
        await executeIntake(ctx, conversationId, action)
        break
      default:
        // offer_guide renders client-side; nothing to do.
        break
    }
  } catch (err) {
    logger.error({ err, conversationId, action: action.type }, '[agent] action execution failed')
    await prisma.agentConversation
      .update({ where: { id: conversationId }, data: { flagged: true, flagReason: `action-failed:${action.type}` } })
      .catch(() => {})
    // Make the failure visible to the MODEL too (C3 2026-10-08: the visitor
    // was told "corrected" twice while GHL refused both updates): overwrite
    // the persisted action with a _failed marker — the history renderer
    // turns it into a SYSTEM note, same as _dropped, and known-details stop
    // deriving from an action that never took effect.
    if (assistantMessageId) {
      await prisma.agentMessage
        .update({ where: { id: assistantMessageId }, data: { action: { type: '_failed', attempted: action.type } } })
        .catch(() => {})
    }
    await sendFailureAlert({
      errorType: 'agent-action-failed',
      message: `Chat-agent ${action.type} failed for account ${ctx.accountId}: ${err instanceof Error ? err.message : String(err)}. The visitor was told it succeeded — follow up via the flagged transcript.`,
      context: { accountId: ctx.accountId, conversationId },
    }).catch(() => {})
  }
}


/** Click-beacon effects for the handoff choice card (2026-11-05): the
 * visitor tapped the WhatsApp button, so apply what the whatsapp branch of
 * executeRequestHuman would have applied — ai-off + the chose-WhatsApp note —
 * without ever touching the human-requested tag (no SMS/email; the visitor's
 * own WhatsApp message is the notification). Fire-and-forget safe. */
export async function applyWhatsappHandoffChosen(ctx: AgentContext, conversationId: string): Promise<void> {
  const creds = await getGhlCredentials(ctx.ownerUserId)
  if (!creds) return
  const meta = await conversationMeta(conversationId)
  if (!meta.ghlContactId) {
    logger.info({ accountId: ctx.accountId, conversationId }, '[agent] whatsapp choice tapped (no contact) — nothing to tag')
    return
  }
  const { summary } = await handoffSummary(ctx, conversationId)
  await addGhlContactTags(creds.apiKey, meta.ghlContactId, ['ai-off']).catch(() => {})
  await createGhlContactNote(
    creds.apiKey,
    meta.ghlContactId,
    ['🙋 Visitor tapped the WhatsApp handoff button — AI is paused; expect their message on the business WhatsApp.', summary ? `Chat summary: ${summary}` : null]
      .filter(Boolean)
      .join('\n'),
  ).catch(() => {})
  logger.info({ accountId: ctx.accountId, conversationId }, '[agent] whatsapp choice tapped — ai-off applied')
}
