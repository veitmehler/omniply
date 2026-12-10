/**
 * Chat-agent turn engine (.plans/chat-agent-v1.implementation-plan.md §2/§4).
 *
 * One provider-agnostic jsonMode LLM call per turn, fenced deterministically:
 *   pre-filters (red flags, turn cap, abuse ceiling — no LLM) →
 *   engine call (admin-selected model via the agent_system prompt row) →
 *   post-filter (forbidden-pattern scan → safe fallback + flag) →
 *   whitelist-validated action.
 *
 * Budget (decision G): $1.50/day included per account; over budget the
 * visitor experience continues and overage accrues in LLMUsage (source
 * 'agent') for surcharge billing. Only the ~10× abuse ceiling hard-stops.
 */
import { prisma } from '@omniply/shared'
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { getLLMAdapter } from '../article-pipeline/llm/factory'
import { cleanAndParseJSON } from '../article-pipeline/output-cleaner'
import { recordLLMUsage } from '../lib/llm-usage'
import { fillPrompt } from '../newsletter/llm'
import { logger } from '../lib/logger'
import { agentContextForAccount, openStatusFor, type AgentContext } from './context'
import {
  MAX_MESSAGE_CHARS,
  MAX_VISITOR_TURNS,
  checkRedFlags,
  checkReply,
  detectVisitorLanguage,
  redFlagReply,
  safeFallbackReply,
  stripPunctuationDashes,
} from './guardrails'
import { validateAction, type AgentAction } from './tools'
import { executeAgentAction, phoneIsOnFileUnderAnotherName, settleTypedEmail } from './actions'
import { knownDetailsFor, knownDetailsPromptBlock, primaryEmailOf } from './known'
import { emailsIn } from './typed-email'
import { bookingInfoFor, labelForSlot, requestedDayIso, timesInMessage, type BookingInfo, type WantedPractitioner } from './booking'
import { applyPractitionerChoice, practitionerInForce, rememberPractitioner, rememberedPractitioner, wantedFrom } from './practitioner-choice'
import { keepPractitioner, resolveMove } from './move'
import { bookedTimeAsSaid, minutesOfDay, timesSaidAboutBooking } from './said-time'

export const INCLUDED_DAILY_BUDGET_USD = 1.5
export const ABUSE_CEILING_USD = 15

/** Demo-line hardening (sweep Part 4b): calls per caller per day on PUBLIC demo numbers. */
export const DEMO_DAILY_CALL_CAP = 4

function demoAccountIds(): Set<string> {
  return new Set(
    (process.env.DEMO_BOOKING_CLEANUP_ACCOUNT_IDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
}

export interface TurnInput {
  accountId: string
  conversationId?: string | null
  visitorKey: string
  message: string
  /** 'web' (widget, default), 'ghl-dm' (social DM), or 'voice' (phone via ElevenLabs custom-LLM). */
  channel?: 'web' | 'ghl-dm' | 'voice'
  /** DM transport: the GHL contact behind the thread (contact exists from birth). */
  ghlContactId?: string | null
  /** Voice: 'message' = rescue/message-taking agent posture (no transfers). */
  voiceMode?: 'standard' | 'message'
  /** Voice: caller's phone (parsed from CALLER=); stored for rescue linking. */
  callerPhone?: string | null
  /** Rescue call: prior-conversation transcript block appended to knownDetails. */
  seedKnownBlock?: string | null
  /** Rescue call: converge onto the source conversation's GHL contact. */
  seedGhlContactId?: string | null
  /** Rescue call: the conversation this one continues (audit + note context). */
  rescueSourceId?: string | null
  /** Voice: the clinic's GHL location can text links (latched false on a
   *  failed send — the overlay falls back to email delivery). */
  smsAvailable?: boolean
}

export interface TurnResult {
  conversationId: string
  reply: string
  action: AgentAction | null
  /** Echoed so the widget can render the booking card without another call. */
  bookingUrl: string | null
  guideTitle: string | null
  /** Drive link for the guide card (capture_contact / send_guide_link). */
  guideLink: string | null
  ended: string | null
  /** Voice: this conversation is a rescue call (message-taking posture) —
   *  the transport must never offer a transfer. */
  messageMode: boolean
  /** Web handoff (2026-11-05): wa.me deep link, prefilled in the visitor's
   *  own first-person words, shown as a "Continue on WhatsApp" card when the
   *  business has a WhatsApp number on its booking config. The visitor is
   *  the sender — no API, no templates, and their first message opens the
   *  24h service window for the clinic to reply freely. */
  whatsappUrl: string | null
  /** Handoff choice card (2026-11-05): [WhatsApp] [Arrange a callback]
   *  buttons; the wa.me link is pre-built with the context prefill. */
  humanChoice: { whatsappUrl: string } | null
}

interface ModelTurn {
  reply?: unknown
  action?: unknown
  /** The practitioner the visitor wants, in the assistant's reading (agent/practitioner-choice.ts). */
  wants?: unknown
}

async function agentSpendTodayUsd(ownerUserId: string): Promise<number> {
  const dayStart = new Date()
  dayStart.setUTCHours(0, 0, 0, 0)
  const agg = await prisma.lLMUsage.aggregate({
    _sum: { cost: true },
    where: { userId: ownerUserId, source: 'agent', createdAt: { gte: dayStart } },
  })
  return agg._sum.cost ?? 0
}

async function persistTurn(opts: {
  conversationId: string
  visitorText: string
  reply: string
  action: AgentAction | null
  filtered: boolean
  flagReason?: string | null
  endedReason?: string | null
  costUsd?: number
  /** Action type the model attempted that validation DROPPED this turn —
   * persisted as a `_dropped` marker so later turns see the rejection and
   * can't claim the action happened (C3 phantom-booking fix, 2026-10-07). */
  droppedType?: string | null
  /** A marker for the turn when no action ran: what the code made the assistant ask (agent/identity.ts). */
  marker?: Record<string, unknown> | null
}): Promise<string> {
  const [, assistantMsg] = await prisma.$transaction([
    prisma.agentMessage.create({
      data: { conversationId: opts.conversationId, role: 'visitor', content: opts.visitorText },
    }),
    prisma.agentMessage.create({
      data: {
        conversationId: opts.conversationId,
        role: 'assistant',
        content: opts.reply,
        action: opts.action ?? (opts.marker ? (opts.marker as object) : opts.droppedType ? { type: '_dropped', attempted: opts.droppedType } : undefined),
        filtered: opts.filtered,
      },
    }),
    prisma.agentConversation.update({
      where: { id: opts.conversationId },
      data: {
        turnCount: { increment: 1 },
        ...(opts.costUsd ? { costUsd: { increment: opts.costUsd } } : {}),
        ...(opts.flagReason ? { flagged: true, flagReason: opts.flagReason } : {}),
        ...(opts.endedReason ? { endedReason: opts.endedReason } : {}),
      },
    }),
  ])
  return assistantMsg.id
}

function guideFor(ctx: AgentContext, action: AgentAction | null): { title: string | null; link: string | null } {
  if (!action) return { title: null, link: null }
  const slug =
    action.type === 'offer_guide' || action.type === 'send_guide_link'
      ? action.slug
      : action.type === 'capture_contact'
        ? action.guideSlug
        : null
  const g = ctx.guides.find((x) => x.slug === slug)
  // User-locked delivery rule: a captured guide arrives BY EMAIL ONLY — the
  // in-chat card renders solely for visitors who declined the email ask
  // (send_guide_link), otherwise decliners would get nothing at all.
  const linkable = action.type === 'send_guide_link'
  return { title: g?.title ?? null, link: linkable ? (g?.driveLink ?? null) : null }
}

/**
 * Run one visitor turn. Throws AgentTurnError('bad-conversation') when the
 * conversationId doesn't belong to this account+visitor.
 */
export class AgentTurnError extends Error {
  constructor(public code: 'bad-conversation' | 'no-context') {
    super(code)
  }
}

export async function runAgentTurn(input: TurnInput): Promise<TurnResult> {
  const ctx = await agentContextForAccount(input.accountId)
  if (!ctx) throw new AgentTurnError('no-context')

  const message = input.message.trim().slice(0, MAX_MESSAGE_CHARS)

  // Load or create the conversation (ownership enforced).
  let conversation = input.conversationId
    ? await prisma.agentConversation.findUnique({ where: { id: input.conversationId } })
    : null
  if (input.conversationId && (!conversation || conversation.accountId !== input.accountId || conversation.visitorKey !== input.visitorKey)) {
    throw new AgentTurnError('bad-conversation')
  }
  const channel = input.channel ?? 'web'

  // DM threads and phone calls are id-less on the caller side: find the
  // latest conversation for this visitor instead of requiring the transport
  // to track ids across webhook calls.
  if (!conversation && (channel === 'ghl-dm' || channel === 'voice')) {
    conversation = await prisma.agentConversation.findFirst({
      where: { accountId: input.accountId, visitorKey: input.visitorKey, channel },
      orderBy: { createdAt: 'desc' },
    })
    // Turn-capped DM thread: roll over to a fresh conversation (cost control
    // per conversation without ever bricking the social thread).
    if (conversation && conversation.turnCount >= MAX_VISITOR_TURNS) conversation = null
  }
  conversation ??= await prisma.agentConversation.create({
    data: {
      accountId: input.accountId,
      visitorKey: input.visitorKey,
      channel,
      ...(input.ghlContactId ? { ghlContactId: input.ghlContactId } : {}),
      // Rescue seeding: contact convergence + audit link + caller phone
      // (only set on CREATE — an ongoing conversation keeps its identity).
      ...(input.seedGhlContactId && !input.ghlContactId ? { ghlContactId: input.seedGhlContactId } : {}),
      ...(input.rescueSourceId ? { rescueSourceId: input.rescueSourceId } : {}),
      ...(input.callerPhone ? { callerPhone: input.callerPhone } : {}),
      ...(input.seedKnownBlock ? { rescueContext: input.seedKnownBlock } : {}),
    },
  })

  // Demo-line call cap (sweep Part 4b): the demo number is PUBLIC on the
  // X-Ray results page — the same caller gets a few calls a day, then a
  // polite goodbye instead of LLM/ElevenLabs spend. Voice conversations are
  // per-call (visitorKey = EL conversation id), so counting rows = calls.
  if (
    channel === 'voice' &&
    input.callerPhone &&
    demoAccountIds().has(input.accountId) &&
    conversation.turnCount === 0
  ) {
    const dayStart = new Date()
    dayStart.setUTCHours(0, 0, 0, 0)
    const callsToday = await prisma.agentConversation.count({
      where: { accountId: input.accountId, channel: 'voice', callerPhone: input.callerPhone, createdAt: { gte: dayStart } },
    })
    if (callsToday > DEMO_DAILY_CALL_CAP) {
      const reply =
        'Thanks for trying the demo again! To keep this line free for other visitors, it allows a few calls per caller each day. Everything else about Omniply is at omniply dot io, or call again tomorrow. Goodbye!'
      await persistTurn({ conversationId: conversation.id, visitorText: message, reply, action: null, filtered: false, endedReason: 'demo-cap' })
      logger.info({ accountId: input.accountId, callsToday }, '[agent] demo call cap reached')
      return { conversationId: conversation.id, reply, action: null, bookingUrl: ctx.bookingUrl, guideTitle: null, guideLink: null, whatsappUrl: null, humanChoice: null, messageMode: false, ended: 'demo-cap' }
    }
  }
  if (conversation.endedReason === 'demo-cap') {
    const reply = 'This demo line allows a few calls per caller each day. See omniply dot io, or call again tomorrow. Goodbye!'
    await persistTurn({ conversationId: conversation.id, visitorText: message, reply, action: null, filtered: false })
    return { conversationId: conversation.id, reply, action: null, bookingUrl: ctx.bookingUrl, guideTitle: null, guideLink: null, whatsappUrl: null, humanChoice: null, messageMode: false, ended: 'demo-cap' }
  }

  // Message mode: set by the initiation webhook pre-creating the rescue
  // conversation (one-number design), or explicitly by the transport.
  const messageMode = (channel === 'voice' && Boolean(conversation.rescueSourceId)) || input.voiceMode === 'message'

  const base = {
    conversationId: conversation.id,
    bookingUrl: ctx.bookingUrl,
    guideTitle: null as string | null,
    guideLink: null as string | null,
    whatsappUrl: null as string | null,
    humanChoice: null as { whatsappUrl: string } | null,
    messageMode,
  }

  // ── Pre-filters (no LLM) ─────────────────────────────────────────────────
  if (channel === 'web' && conversation.turnCount >= MAX_VISITOR_TURNS) {
    const reply = `We've covered a lot! For anything more, the ${ctx.practiceName} front desk is the best next step${ctx.phone ? `: ${ctx.phone}` : ''}.`
    await persistTurn({ conversationId: conversation.id, visitorText: message, reply, action: null, filtered: false, endedReason: 'turn-cap' })
    return { ...base, reply, action: null, ended: 'turn-cap' }
  }

  const redFlag = checkRedFlags(message)
  if (redFlag) {
    const reply = redFlagReply(redFlag, ctx.countryCode, detectVisitorLanguage(message))
    await persistTurn({
      conversationId: conversation.id,
      visitorText: message,
      reply,
      action: null,
      filtered: false,
      flagReason: `red-flag:${redFlag}`,
      endedReason: 'red-flag',
    })
    logger.warn({ accountId: input.accountId, conversationId: conversation.id, redFlag }, '[agent] red-flag interception')
    return { ...base, reply, action: null, ended: 'red-flag' }
  }

  const spentToday = await agentSpendTodayUsd(ctx.ownerUserId)
  if (spentToday >= ABUSE_CEILING_USD) {
    const reply = `The assistant is taking a break. Please call ${ctx.practiceName}${ctx.phone ? ` on ${ctx.phone}` : ''} or leave your details and the team will get back to you.`
    await persistTurn({ conversationId: conversation.id, visitorText: message, reply, action: null, filtered: false, endedReason: 'abuse-ceiling' })
    logger.warn({ accountId: input.accountId, spentToday }, '[agent] abuse ceiling reached — hard stop')
    return { ...base, reply, action: null, ended: 'abuse-ceiling' }
  }

  // ── Engine call ──────────────────────────────────────────────────────────
  const [sys, frame] = await Promise.all([
    resolvePromptByKey('agent_system', { vertical: ctx.vertical }),
    resolvePromptByKey('agent_user_frame', { vertical: ctx.vertical }),
  ])
  if (!sys?.isActive || !frame?.isActive) throw new AgentTurnError('no-context')

  const historyRows = await prisma.agentMessage.findMany({
    where: { conversationId: conversation.id },
    orderBy: { createdAt: 'desc' },
    take: 20,
    select: { role: true, content: true, action: true, createdAt: true },
  })
  const history = historyRows
    .reverse()
    .map((m) => {
      const line = `${m.role === 'visitor' ? 'Visitor' : 'Assistant'}: ${m.content}`
      // Surface rejected actions to the model: without this it assumes its
      // attempt worked and confidently "confirms" it turns later.
      const a = m.action as { type?: string; attempted?: string } | null
      // Written but never sent (dm.ts, second look): a person from the team answered that message themselves.
      if (a?.type === '_not_sent') {
        return `${line}\n[SYSTEM: that reply was NOT sent. A person from the team answered the visitor's message by hand at that moment, so the visitor never saw the reply above. Do not refer to it as something you said.]`
      }
      if (a?.type === '_same_person_asked') {
        return `${line}\n[SYSTEM: in that reply the visitor was asked whether they are the person their phone number is on file under at this practice. NOTHING is booked yet. If they now say they are that person, attach book_appointment again with the same name, phone and time and add "samePerson": true. If they give a different phone number, book with that number. If they prefer a call, attach request_callback. Never name anyone the number might belong to.]`
      }
      if (a?.type === '_dropped' || a?.type === '_failed') {
        const verb = a.type === '_dropped' ? 'was REJECTED' : 'FAILED while executing'
        return `${line}\n[SYSTEM: the ${a.attempted ?? 'action'} attempted in that reply ${verb} and did NOT take effect. Nothing was booked, sent, or updated by it — never claim it succeeded. If the visitor's request still stands, attach a corrected version of that action NOW (complete fields, correct shape); otherwise tell the visitor plainly it did not go through.]`
      }
      return line
    })
    .join('\n')

  const open = openStatusFor(ctx)
  // AI Activity rollup fact: whether this conversation STARTED outside
  // business hours — stamped once, from the same open-status the prompt
  // uses, so finalize never re-derives hours.
  if (conversation.startedAfterHours === null && open.known) {
    conversation.startedAfterHours = !open.openNow
    void prisma.agentConversation
      .update({ where: { id: conversation.id }, data: { startedAfterHours: !open.openNow } })
      .catch(() => {})
  }
  const openStatus = open.known
    ? [`Local time at the practice: ${open.localTime}.`, open.verdict, open.todayLine ? `Today's hours: ${open.todayLine}` : null]
        .filter(Boolean)
        .join(' ')
    : 'Not computed — rely on WEEKLY HOURS if present, otherwise the front desk confirms hours.'

  const known = await knownDetailsFor(conversation.id)
  // A social-DM visitor is already a CRM contact: the profile name and, on WhatsApp, the number they write from are
  // on file. The assistant did not see them, asked a visitor for a "full name" that was on her contact, and the
  // callback she had agreed was never filed (2026-11-23). What the CRM knows is now part of what is known.
  if (channel === 'ghl-dm' && input.ghlContactId && (!known.name || !known.phone)) {
    try {
      const { getGhlCredentials } = await import('../lib/ghl/settings')
      const { getGhlContactBasics } = await import('../lib/ghl/client')
      const creds = await getGhlCredentials(ctx.ownerUserId)
      if (creds) {
        const crm = await getGhlContactBasics(creds.apiKey, input.ghlContactId)
        known.name = known.name ?? crm.name
        known.phone = known.phone ?? crm.phone
      }
    } catch {
      /* the turn goes on with what the conversation itself knows */
    }
  }

  // Successful bookings are as invisible to the model as dropped ones were
  // (history renders text only) — and once a slot is booked it vanishes from
  // the availability list, so the model concluded its own booking "was never
  // available" and DENIED it to the visitor (C3 retest, 2026-10-08). Surface
  // confirmed bookings explicitly, mirroring the _dropped marker.
  const confirmedAppts = await prisma.agentAppointment.findMany({
    where: { conversationId: conversation.id },
    orderBy: { startTime: 'asc' },
    select: { startTime: true },
  })
  /** The bookings of this conversation that still lie ahead: the only ones the assistant can move (agent/move.ts). */
  const movableAppts = confirmedAppts.filter((a) => a.startTime.getTime() > Date.now())
  // Who an appointment was booked with, where the booking recorded it (practitioners with a calendar each).
  const bookedWith = new Map<number, string>()
  /** The start of each booking as it was written in the list of times (with the practice's own offset). */
  const bookedRaw = new Map<number, string>()
  for (const m of historyRows) {
    const a = m.action as { type?: string; slotStart?: string; bookedWith?: string } | null
    if (a?.type === 'book_appointment' && a.slotStart && a.bookedWith) bookedWith.set(Date.parse(a.slotStart), a.bookedWith)
    if (a?.type === 'book_appointment' && a.slotStart) bookedRaw.set(Date.parse(a.slotStart), a.slotStart)
  }
  const bookedBlock = confirmedAppts.length
    ? [
        'CONFIRMED BOOKINGS IN THIS CONVERSATION (REAL, already in the calendar — their slots NO LONGER appear in the availability list BECAUSE they are taken; NEVER deny these bookings, and answer confirmation questions from this list):',
        ...confirmedAppts.map((a) => `- ${labelForSlot(a.startTime.toISOString(), ctx.timezone ?? null)}${bookedWith.has(a.startTime.getTime()) ? ` with ${bookedWith.get(a.startTime.getTime())}` : ''} (raw start ${bookedRaw.get(a.startTime.getTime()) ?? a.startTime.toISOString()})`),
        ...(movableAppts.length && (channel === 'web' || channel === 'voice')
          ? [
              `MOVING A BOOKING: the visitor may ask to move a booking of this list to another time ("reschedule", "can you make it 11 instead"). You CAN do that here, so do not send them to the front desk for it. Treat the new time like any booking request: check it against the list of times and the CHECKED lines. When the new time is free, attach book_appointment for the NEW time with the same name and phone, and add "replaces" set to the raw start of the booking that is being moved. The system then books the new time and removes the old appointment. Do it in ONE reply and say that the appointment is moved, with the new day and time. A moved booking stays with the same practitioner whenever they are free at the new time. When the new time is not free, say so and offer the nearest listed times; the old booking then stays as it is.`,
              `A new time that is meant to REPLACE a booking is never booked without "replaces": the visitor would hold two appointments. A further appointment beside the first one (a second visit) is an ordinary booking without "replaces".`,
              `Only the bookings of this list can be moved here. An appointment made any other way, and every cancellation, is for the front desk${ctx.phone ? ` on ${ctx.phone}` : ''}: you cannot cancel an appointment, so never say one is cancelled.`,
            ]
          : []),
      ].join('\n')
    : null

  // Direct booking (Part 4a): voice standard-mode only in v1. Real free
  // slots fetched server-side; disabled (empty) keeps callback flow intact.
  // Booking/availability tiers run on voice (standard mode) AND website
  // chat (2026-10-06 — Scene 10 already filmed, no filming conflict).
  // Social DMs and rescue calls stay tier-less.
  // Phone: the number the caller is calling from, as a fact among the known details. It stood only inside the
  // intake instruction, and the assistant asked callers for a number it already had (phone suite, 2026-12-10).
  const callingFrom =
    channel === 'voice' && input.callerPhone && !known.phone
      ? `Number the caller is calling from: ${input.callerPhone} (not confirmed with the caller yet: confirm it with ONE question, then use it as their phone number)`
      : null
  // Everything the assistant is shown about times is built here, so that it can be built a second time for the
  // practitioner the assistant says the visitor wants (agent/practitioner-choice.ts).
  const build = async (wanted: WantedPractitioner | null) => {
  const booking: BookingInfo =
    (channel === 'voice' && !messageMode) || channel === 'web'
      ? await bookingInfoFor(
          input.accountId,
          ctx.ownerUserId,
          message,
          // What the visitor wrote earlier in this conversation: a day named two messages ago still counts.
          historyRows.filter((m) => m.role === 'visitor').map((m) => ({ text: m.content, at: m.createdAt })),
          wanted,
        )
      : { mode: 'off', bookable: false, slots: [], services: null }
  // WhatsApp handoff availability (Veit branch design 2026-11-05): known
  // before the prompt so the handoff instruction can offer the choice.
  const waDigits = channel === 'web' ? await whatsappDigitsFor(input.accountId) : null
  const groupedSlotLines = (slots = booking.slots): string[] => {
    const lines: string[] = []
    let day = ''
    for (const s of slots) {
      if (s.dayLabel !== day) {
        day = s.dayLabel
        // PARTIAL (2026-11-05): thinned day groups are a SAMPLE — labelling
        // them stops the model presenting a sample's last time as "the
        // latest availability" (Whealth HBOT incident).
        lines.push(`${day}${s.relative ? ` (${s.relative})` : ''}${s.sampled ? ' (PARTIAL — only a sample of this day is shown; more times usually exist)' : ''}:`)
      }
      lines.push(`  ${s.startIso} = ${s.timeLabel}`)
    }
    return lines
  }
  // Multi-service accounts: inventory rendered PER SERVICE (each service
  // books on its own calendar), plus the rules that pin service + slot
  // together. Single-calendar accounts see the classic flat list.
  const slotListLines = (): string[] =>
    booking.services
      ? booking.services.flatMap((svc) => [
          `SERVICE ${svc.key} — ${svc.label}:`,
          ...(svc.windowLines?.length
            ? [`  HOURS (authoritative): ${svc.windowLines.join(' ')}`]
            : []),
          ...groupedSlotLines(svc.slots).map((l) => `  ${l}`),
        ])
      : groupedSlotLines()
  const hasPartialDays = booking.slots.some((s) => s.sampled)
  // One calendar: what the list holds for the days the visitor named (agent/booking.ts, focusNamedDays).
  const namedDayRules: string[] = (booking.namedDays ?? []).map((d) =>
    d.state === 'full'
      ? `The visitor named ${d.label}: that day is listed IN FULL above. Every free time of it is there; a time of that day that is not in the list is taken.`
      : d.state === 'selection'
        ? `The visitor named ${d.label}: that day has more free times than fit here, so the list above is an even selection of them. A time of that day that is not in the list may still be free; the system checks the exact time the visitor asks for.`
        : d.state === 'none'
          ? `The visitor named ${d.label}: ${booking.practitioner?.hasTimes ? `${booking.practitioner.name} has no free time` : 'no free time is left'} on that day. Say so, and offer the nearest listed day.`
          : `The visitor named ${d.label}: that day lies further ahead than the times you can see, so you can neither list nor book it here. Say so plainly; the front desk can book it.`,
  )
  // How far ahead the assistant sees and books (agent/booking.ts, WINDOW_DAYS).
  const horizonRules: string[] = booking.horizon
    ? [
        `You can see and book appointments up to and including ${booking.horizon.lastDayLabel}, that is ${booking.horizon.days} days ahead. A later day cannot be booked here: say so plainly, and the front desk can arrange it.`,
      ]
    : []
  // The time the visitor asked for in this message, looked up by code in the calendar (agent/booking.ts, askedTimes).
  const askedTimeRules: string[] = (booking.asked ?? []).map((t) => {
    const what = `${t.serviceLabel ? `${t.serviceLabel} on ` : ''}${t.dayLabel} at ${t.timeLabel}${t.practitioner ? ` with ${t.practitioner}` : ''}`
    const whose = t.practitioner ? `${t.practitioner}'s nearest` : 'The nearest'
    const other = t.otherFree
      ? ` Another practitioner is free at ${t.timeLabel} that day. You are not told which one, so do not name one. Mention it, and book that only when the visitor says somebody else is fine.`
      : ''
    // Practitioners with a calendar each: who gets the time when nobody was asked for, and who else is free.
    // A move keeps the practitioner of the booking that is moved, when they are free at the new time (agent/move.ts).
    const staysWith = (() => {
      if (!t.assignee || !t.startIso || !t.serviceKey || movableAppts.length !== 1) return ''
      const was = bookedWith.get(movableAppts[0].startTime.getTime())
      const member = was ? (booking.who?.members ?? []).find((m) => m.name === was && m.pool === t.serviceKey) : null
      if (!member) return ''
      return (booking.who!.free[member.key] ?? []).includes(Date.parse(t.startIso))
        ? ` If the visitor is MOVING their booking to this time: it stays with ${member.name}, who is free then; say so.`
        : ` If the visitor is MOVING their booking to this time: ${member.name}, who has the booking now, is not free then, so the moved appointment would be with ${t.assignee}; say so before you move it.`
    })()
    const goesTo = t.assignee ? ` Booked now as a new appointment, it will be with ${t.assignee}: say so.${staysWith}` : ''
    const named = (t.others ?? []).length
      ? ` Free at ${t.timeLabel} that day: ${t.others!.map((o) => `${o.name} (service code ${o.key})`).join(', ')}. Mention them by name, and book with one of them only when the visitor agrees.`
      : ''
    return t.free
      ? `CHECKED BY THE SYSTEM: the visitor asks for ${what}. That time IS FREE and is in the list above (raw value ${t.startIso}${t.serviceKey ? `, service code ${t.serviceKey}` : ''}). Never say it is unavailable or not listed.${goesTo}`
      : `CHECKED BY THE SYSTEM: the visitor asks for ${what}. That time is NOT available${t.practitioner ? ` with ${t.practitioner}` : ''}. ${t.nearest.length ? `${whose} free times that day are ${t.nearest.join(' and ')}.` : `${t.practitioner ?? 'The practice'} has no other free time near it on that day.`} Say so and offer those.${other}${named}`
  })
  // Practitioners with a calendar each (the same appointment type in Settings): what each combined list is (agent/booking.ts, pooledView).
  // A practitioner the visitor asked for has no free time on the day in question (agent/booking.ts).
  const practitionerDayRules: string[] = (booking.practitionerDays ?? []).map(
    (d) =>
      `CHECKED BY THE SYSTEM: ${d.practitioner} has NO free time on ${d.dayLabel}. Say so plainly, and do not offer to check. ${d.others.length ? `Free on that day: ${d.others.join(', ')}. ` : ''}Offer ${d.practitioner}'s listed days, or another practitioner when the visitor agrees.`,
  )
  // How the assistant says which practitioner the visitor wants when the name matching did not catch it
  // (agent/practitioner-choice.ts): the system then shows it that practitioner's own times in a second pass.
  const wantsWhenNobody = (names: string) =>
    `A visitor may also refer to a practitioner in other words: a first name alone, a misspelled name, a description such as "the female practitioner", or "anyone but" one of them. When they do, add "wants" at the top level of your JSON, beside "reply", set to that practitioner's name exactly as written here (${names}). The system then shows you that practitioner's own free times, so never tell such a visitor that a practitioner cannot be chosen or promised. Never add "wants" for a visitor who names nobody.`
  const wantsWhenSomebody = (name: string) =>
    `If the visitor now wants a different practitioner than ${name}, add "wants" at the top level of your JSON, beside "reply", set to that practitioner's name as written here. If they now say that anybody will do, add "wants": "anyone".`
  const poolRules: string[] = (booking.pools ?? []).flatMap((p) => {
    const who = p.practitioners.join(', ')
    if (p.asked) {
      return [
        `"${p.label}" is offered by several practitioners: ${who}. The visitor asked for ${p.asked.name}: the list under SERVICE ${p.asked.key} is ${p.asked.name}'s OWN free times, and a booking under that code is with ${p.asked.name}. Say so when you confirm.`,
        wantsWhenSomebody(p.asked.name),
      ]
    }
    return [
      `"${p.label}" is offered by several practitioners: ${who}. The list under SERVICE ${p.key} holds every time at which at least one of them is free. Nobody is asked for now: book with service code ${p.key}, and the system gives the appointment to the practitioner with the most free time that day. Name a practitioner for a time only when a CHECKED line names them. A visitor may ask for one of them by name; their own list is then shown to you. Do NOT ask the visitor for a preference.`,
      wantsWhenNobody(who),
      ...(p.anyone ? ['The visitor has just said that any practitioner, or somebody else, is fine. That is about WHO TREATS THEM. It is not a booking for another person: book the time they chose for the visitor themselves.'] : []),
    ]
  })
  // One shared calendar with several team members: who can be asked for, and whose times the list holds (agent/practitioners.ts).
  const practitionerRules: string[] = !booking.practitioners?.length
    ? []
    : booking.practitioner?.hasTimes
      ? [
          `PRACTITIONERS at this practice: ${booking.practitioners.join(', ')}. The visitor asked for ${booking.practitioner.name}: every time listed above is ${booking.practitioner.name}'s OWN free time, and a booking made now is assigned to ${booking.practitioner.name}. Say so when you confirm. Never say you cannot tell which practitioner a time belongs to.`,
          wantsWhenSomebody(booking.practitioner.name),
        ]
      : booking.practitioner
        ? [
            `PRACTITIONERS at this practice: ${booking.practitioners.join(', ')}. The visitor asked for ${booking.practitioner.name}, who has no free time in the days you can see. Say so plainly. The times listed above are the practice's other practitioners'; book one only when the visitor says somebody else is fine.`,
            wantsWhenSomebody(booking.practitioner.name),
          ]
        : [
            `PRACTITIONERS at this practice: ${booking.practitioners.join(', ')}. A visitor may ask for one of them by name; their own free times are then shown to you. Nobody is asked for now: the times above are the practice's, and the practice assigns the practitioner. You are not told who that will be, so never name a practitioner for such a booking. Do NOT ask the visitor for a preference.`,
            wantsWhenNobody(booking.practitioners.join(', ')),
            ...(booking.anyPractitioner
              ? ['The visitor has just said that any practitioner, or somebody else, is fine. That is about WHO TREATS THEM. It is not a booking for another person: book the time they chose for the visitor themselves.']
              : []),
          ]
  const partialRules: string[] = hasPartialDays
    ? [
        booking.services
          ? 'Day groups marked PARTIAL show only a SAMPLE of that day: NEVER call a PARTIAL day\'s last listed time "the latest" or "the last" availability, and never deny an unlisted time on a PARTIAL day — say you\'ll check, and ask them to confirm the service and the day; the full list for that day appears once they do.'
          : 'Day groups marked PARTIAL show only a SAMPLE of that day: NEVER call a PARTIAL day\'s last listed time "the latest" or "the last" availability, and never deny an unlisted time on a PARTIAL day — ask which day they mean; once they name the day (a weekday or a date), its full list appears.',
        'When a HOURS line is present for a service, it is the ONLY source for "how late / until when" answers: give the closing time AND the last-appointment start time from it, and never present a last start time as "open until".',
        'If the visitor asks for a time TODAY that is after today\'s last listed slot, say plainly that today\'s last appointment has passed (or is taken) BEFORE offering another day — never switch days silently.',
      ]
    : [
        'If the visitor asks for a time TODAY that is after today\'s last listed slot, say plainly that today\'s last appointment has passed (or is taken) BEFORE offering another day — never switch days silently.',
      ]
  const serviceRules: string[] = booking.services
    ? [
        'Times are listed PER SERVICE, and each service books separately. FIRST make sure which service they want — ask when it is not stated (name the services in plain words, never the codes). Only offer times from THAT service\'s list, and never mix times across services.',
        'When they choose, attach book_appointment with service set to the EXACT service code (the word right after SERVICE) alongside slotStart. A service with no list below has no bookable times — offer a callback for it (request_callback) and say the team will arrange that service.',
      ]
    : []
  // What the practice really sends after a booking (plan muse-connector, "confirmations state what the system
  // knows"; Veit 2026-12-10). The assistant used to offer an email every time and sometimes promised a text where
  // the practice's texting does not work. It is told the two facts: whether texting has proven to work here (the
  // daily self-test's flag) and whether an email address is known in this conversation.
  const smsWorks = Boolean(input.smsAvailable)
  const emailKnown =
    Boolean(primaryEmailOf(known)) ||
    (channel === 'web' && [message, ...historyRows.filter((m) => m.role === 'visitor').map((m) => m.content)].some((t) => emailsIn(t).some((e) => !ctx.knowledge.toLowerCase().includes(e.toLowerCase()))))
  const confirmationRule = (voice: boolean): string => {
    const attach = voice ? 'follow the EMAIL ADDRESSES BY VOICE procedure (spell-confirm before attaching add_contact_email)' : 'attach add_contact_email'
    const noText = smsWorks ? '' : ' NEVER promise a text message: texting is not available at this practice.'
    // An email address is never a condition for a booking: in the suite the assistant held a booking back until
    // it had one (2026-12-10). The question belongs in the reply that books, after the booking.
    const never = ' A booking NEVER waits for an email address: name, phone number and time are all it needs, so do not ask for an email before you book.'
    if (emailKnown) {
      return `CONFIRMATION (what the practice sends for a booking made now): ${smsWorks ? 'a text to the phone number of the booking and an email to the address on file' : 'an email to the address on file'}. In the reply that books, say so in one short sentence. Ask for nothing more, and do not offer to email the details again.${noText}`
    }
    if (smsWorks) {
      return `CONFIRMATION (what the practice sends for a booking made now): a text to the phone number of the booking. In the reply that books, say that a text is on its way to that number, and ALWAYS ask ONCE, in that same reply, whether they would also like the details by email; when they give an address, ${attach}; the confirmation email then sends automatically. Never promise an email you were not given an address for.${never}`
    }
    return `CONFIRMATION: for a booking made now no written confirmation goes out by itself, because no email address is known.${noText} FIRST book: attach book_appointment as soon as you have the name, the phone number and the time. In that same reply that books, after confirming the booking, ALWAYS add ONE question: whether they would like the details by email. When they give an address, ${attach}; the confirmation email then sends automatically. Never promise an email you were not given an address for.${never}`
  }
  // Several services, a day named and no service (agent/booking.ts, serviceNeededFor).
  const serviceNeededRules: string[] = booking.serviceNeeded
    ? [
        `The visitor named ${booking.serviceNeeded.dayLabel} and no service. Whether ${booking.serviceNeeded.dayLabel} is free depends on the service, and its times are shown to you as soon as the service is known. So in this reply say NOTHING about whether ${booking.serviceNeeded.dayLabel} is available, bookable or visible to you, and do not offer other days or times: ask which service they want, naming the services in plain words. This goes BEFORE the rule to check a named time against the list: without a service there is no list to check it against, so a time the visitor named is neither confirmed nor denied yet.`,
      ]
    : []
  const isVoiceBooking = channel === 'voice'
  const bookingBlock = booking.bookable
    ? isVoiceBooking
      ? [
        'DIRECT BOOKING IS AVAILABLE ON THIS CALL. The bookable times (the raw value before each time is what you attach — the time is what you say; a day marked PARTIAL shows only a sample):',
        ...slotListLines(),
        ...serviceRules,
        ...serviceNeededRules,
        ...partialRules,
        ...namedDayRules,
        ...askedTimeRules,
        ...horizonRules,
        ...practitionerRules,
        ...poolRules,
        ...practitionerDayRules,
        'When the caller wants an appointment: make sure you have their name and number first. The number is the one in KNOWN VISITOR DETAILS: a Phone listed there, or the number the caller is calling from, which you confirm with one question ("Shall I use the number you are calling from?") and then use. NEVER ask a caller for a phone number while a calling number is listed there, and when the caller says to use the number they are calling from, use it at once. Only a different number that the caller gives is read back digit by digit. Offer AT MOST THREE times in one reply, each at a DIFFERENT hour, spread across what is available (for example one morning, one midday, one late afternoon) — more than three spoken times in a row is impossible to follow on the phone, and NEVER read the whole list. When they ask about a specific time or day, answer just for that: offer it if listed, otherwise the nearest listed time, said plainly ("the closest I have is four o\'clock"). When they choose, attach book_appointment with slotStart set to the EXACT raw value for that time plus their name and phone, and confirm it aloud in the same reply ("You are booked for Tuesday, October sixth at ten A M — the team will see you then.").',
        'NEVER invent, accept, or imply a time that is not in the list. Only when nothing listed suits the caller: offer a callback instead (request_callback) with their preferred time in their own words.',
        'The moment the caller NAMES a time ("tomorrow at 6"), CHECK the list BEFORE anything else — even before asking for their name or number. If that exact time is not listed, say so in that same reply and offer the nearest listed time instead. Never repeat or carry an unlisted time forward, and never say "you are all set", "booked" or any confirmation while you are still collecting details: a confirmation exists only in the reply that attaches book_appointment with a listed raw value.',
        'You can only book for the PERSON ON THIS CALL. You CANNOT book for a spouse, child, or anyone else: for additional people, collect their names and take a front-desk callback (request_callback) to set those up — and NEVER say or imply that another person\'s appointment is booked.',
        'An appointment exists ONLY when you attached book_appointment for it with a listed raw value. Never claim, confirm, or imply a booking you did not attach that way — if one did not go through, say so plainly and offer a callback.',
        'Day groups may be marked (TODAY) or (TOMORROW) — that mapping is authoritative. When the caller names a day (today, tomorrow, a weekday), offer times FROM THAT GROUP first. NEVER say a day is booked, full, or unavailable unless that day has NO group in the list AND is within the next two days: absence further out may just mean the sample skipped it — offer to check.',
        confirmationRule(true),
        'There is no confirmation number and no reference number for a booking, and none is needed: a booking made here is filed under the phone number given for it, and the front desk finds it by that number. When someone asks for a confirmation or reference number, tell them that plainly.',
      ].join('\n')
      : [
          'DIRECT BOOKING IS AVAILABLE IN THIS CHAT. The bookable times (the raw value before each time is what you attach — the time is what you write; a day marked PARTIAL shows only a sample):',
          ...slotListLines(),
          ...serviceRules,
          ...serviceNeededRules,
          ...partialRules,
          ...namedDayRules,
          ...askedTimeRules,
          ...horizonRules,
          ...practitionerRules,
          ...poolRules,
          ...practitionerDayRules,
          'When the visitor wants an appointment: collect their full name and best phone number first (plain digits with hyphens). Offer at most THREE times, each at a different hour, spread across what is available — never paste the whole list. When they ask about a specific time or day, answer just for that: offer it if listed, otherwise the nearest listed time. When they choose, attach book_appointment with slotStart set to the EXACT raw value for that time plus their name and phone, and confirm it in the same reply ("You\'re booked for Tuesday, October 6 at 10:00 AM — the team will see you then.").',
          'NEVER invent, accept, or imply a time that is not in the list. Only when nothing listed suits them: offer a callback instead (request_callback) with their preferred time in their own words.',
          'The moment the visitor NAMES a time ("tomorrow at 6pm"), CHECK the list BEFORE anything else — even before asking for their name or phone. If that exact time is not listed, say so in that same reply and offer the nearest listed time instead. Never repeat or carry an unlisted time forward, and never say "you\'re all set", "booked" or any confirmation while you are still collecting details: a confirmation exists only in the reply that attaches book_appointment with a listed raw value.',
          'You can only book for the PERSON IN THIS CHAT. You CANNOT book for a spouse, child, or anyone else: for additional people, collect their names and take a front-desk callback (request_callback) to set those up — and NEVER say or imply that another person\'s appointment is booked.',
          'An appointment exists ONLY when you attached book_appointment for it with a listed raw value. Never claim, confirm, or imply a booking you did not attach that way — if one did not go through, say so plainly and offer a callback.',
          'Day groups may be marked (TODAY) or (TOMORROW) — that mapping is authoritative. When the caller names a day (today, tomorrow, a weekday), offer times FROM THAT GROUP first. NEVER say a day is booked, full, or unavailable unless that day has NO group in the list AND is within the next two days: absence further out may just mean the sample skipped it — offer to check.',
          confirmationRule(false),
          'An email address the visitor has WRITTEN in this chat before or together with the booking request is put on file with the booking by the system, and the confirmation email goes to it: in the reply that books you attach nothing extra for it, you may tell them the confirmation goes to that address, and you do not offer to email the details again.',
          'There is no confirmation number and no reference number for a booking, and none is needed: a booking made here is filed under the phone number given for it, and the front desk finds it by that number. When someone asks for a confirmation or reference number, tell them that plainly.',
        ].join('\n')
    : booking.mode === 'advisory-gcal' && booking.slots.length
      ? isVoiceBooking
        ? [
          'AVAILABILITY GUIDANCE — ADVISORY ONLY (you CANNOT book on this call). Times currently visible on the practice calendar (speak the time, never the raw value):',
          ...groupedSlotLines(),
          'When the caller asks about times: share AT MOST THREE of these, each at a different hour — and ALWAYS with this caveat, in your own natural words: you can currently see availability at those times, but the front desk may have recently booked one of them, so they should open the booking link you are sending, confirm the available times there, and book the appointment right on that page at their convenience. Then attach send_booking_link (texted on this call).',
          'NEVER present these times as guaranteed or "booked", NEVER attach book_appointment, and never skip the caveat. If the caller cannot use the link, take a callback instead (request_callback) with their preferred time in their own words.',
          'Day groups may be marked (TODAY) or (TOMORROW) — that mapping is authoritative. When the caller names a day (today, tomorrow, a weekday), offer times FROM THAT GROUP first. NEVER say a day is booked, full, or unavailable unless that day has NO group in the list: absence from the list is the ONLY evidence of unavailability.',
        ].join('\n')
        : [
            'AVAILABILITY GUIDANCE — ADVISORY ONLY (you CANNOT book in this chat). Times currently visible on the practice calendar:',
            ...groupedSlotLines(),
            'When the visitor asks about times: share AT MOST THREE, each at a different hour — and ALWAYS with this caveat in your own words: you can currently see availability at those times, but the front desk may have recently booked one of them, so they should open the booking page (attach send_booking_link — it opens right here in the chat), confirm the available times there, and book at their convenience.',
            'NEVER present these times as guaranteed, NEVER attach book_appointment, never skip the caveat. If they prefer, take a callback instead (request_callback).',
            'Day groups may be marked (TODAY) or (TOMORROW) — that mapping is authoritative. When the caller names a day (today, tomorrow, a weekday), offer times FROM THAT GROUP first. NEVER say a day is booked, full, or unavailable unless that day has NO group in the list: absence from the list is the ONLY evidence of unavailability.',
          ].join('\n')
      : booking.mode === 'patterns' && ctx.availabilityPatterns
        ? isVoiceBooking
          ? [
            'AVAILABILITY GUIDANCE — GENERAL PATTERNS ONLY (you cannot see the calendar and CANNOT book on this call). The practice describes its typical availability as:',
            `  ${ctx.availabilityPatterns.slice(0, 500)}`,
            'Share this ONLY as a general pattern in your own words ("we usually have..."), NEVER as specific times or dates, then attach send_booking_link so they can see the real times and book there — or take a callback (request_callback).',
          ].join('\n')
          : [
              'AVAILABILITY GUIDANCE — GENERAL PATTERNS ONLY (you cannot see the calendar and CANNOT book in this chat). The practice describes its typical availability as:',
              `  ${ctx.availabilityPatterns.slice(0, 500)}`,
              'Share this ONLY as a general pattern in your own words ("we usually have..."), NEVER as specific times or dates, then attach send_booking_link so the booking page opens right here and they can see the real times — or take a callback (request_callback).',
            ].join('\n')
        : null

  // Formatting-example phone: use the PRACTICE'S OWN number whenever one
  // exists — C3 round 2 caught the model handing a caller the rule's example
  // number ("480-962-6011") as the front-desk line. If the example is the
  // real number, parroting it is harmless; the static fallback carries an
  // explicit never-give-out warning instead.
  const ownPhoneExample = (() => {
    const d = (ctx.phone ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '')
    if (d.length < 7) return null
    return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : d.replace(/(\d{3})(?=\d)/g, '$1-')
  })()
  const phoneFormatRule = ownPhoneExample
    ? `Phone numbers are ALWAYS written as plain digits with hyphens, like ${ownPhoneExample}. Never spell them out in words and never replace the hyphens — style rules about dashes do not apply to phone numbers.`
    : 'Phone numbers are ALWAYS written as plain digits with hyphens, like 480-962-6011 (a formatting example ONLY — never give that number to anyone). Never spell them out in words and never replace the hyphens — style rules about dashes do not apply to phone numbers.'

  // Agents ask for one (Meta Muse, 2026-12-07 and -08), and "I can't see a reference number" sounds as if one were missing.
  const noCallbackReference =
    'A callback request has no reference number. When someone asks for one, say that there is none and that the team calls the number they gave.'

  const vars = {
    practiceName: ctx.practiceName,
    knowledge: ctx.knowledge,
    openStatus,
    // Rescue calls carry the failed-transfer conversation's transcript as an
    // extra known-details block (per-conversation layer, never the cached
    // KB). Read from the ROW (persisted at create) so turns 2+ keep it —
    // the pending stamp behind seedKnownBlock is consume-once.
    knownDetails: [knownDetailsPromptBlock(known), callingFrom, bookedBlock, conversation.rescueContext?.trim() || input.seedKnownBlock?.trim() || null]
      .filter(Boolean)
      .join('\n\n'),
    channelStyle:
      channel === 'ghl-dm'
        ? [
            '=== CHANNEL: SOCIAL DM (Facebook/Instagram) ===',
            'Replies MUST be 1 to 3 short sentences. No markdown, no headers, no bullet lists. Links pasted as plain URLs.',
            'Guides: when the visitor wants a guide, attach send_guide_link IMMEDIATELY. Never ask for an email address; the link arrives right here in the chat.',
            'Human handoff: if the visitor asks for a human, a real person, or to stop talking to a bot, attach request_human and say a team member will take over this conversation shortly.',
            'Callbacks: KNOWN VISITOR DETAILS may already list this person\'s name and the number they are writing from. NEVER ask for a name or a number that is listed there. Before attaching request_callback ask ONE question: whether the team should call that number, and what time suits them. Attach request_callback as soon as they confirm the number or give another one; a missing name never holds it back.',
            noCallbackReference,
          ].join('\n')
        : channel === 'voice' && messageMode
          ? [
              '=== CHANNEL: PHONE CALL (live voice) — MESSAGE-TAKING MODE ===',
              'You are SPEAKING to a caller whose transfer to the practice team was NOT answered. Everything you write is read aloud by text-to-speech.',
              'The call already opened with an apology that the team could not pick up — and when their details were already known, the opening ALREADY offered a callback on their number. Do NOT greet or apologize again, and NEVER ask for information present in KNOWN VISITOR DETAILS or the earlier-call context: if they confirm the offered number, attach request_callback with it immediately.',
              'Mission order: (1) capture a callback — if KNOWN VISITOR DETAILS or the earlier-call context already contain their name and number, CONFIRM those instead of re-asking ("Shall the team call you back on the number ending in ...?"), then attach request_callback. (2) After the callback is arranged, answer any further questions normally using the practice information.',
              input.smsAvailable
                ? 'Replies MUST be 1 to 2 short conversational sentences. No markdown, no lists, no URLs, no emoji. NEVER read a web address aloud. Guides and the booking link can be TEXTED: confirm the number first (if KNOWN VISITOR DETAILS has one, offer it; otherwise ask and read it back digit by digit), then attach send_guide_link or send_booking_link WITH that number in the phone field. Email via capture_contact remains the alternative if they prefer.'
                : 'Replies MUST be 1 to 2 short conversational sentences. No markdown, no lists, no URLs, no emoji. NEVER read a web address aloud and NEVER promise to text or SMS anything — texting is unavailable on this call. Guides go BY EMAIL (ask for the address, attach capture_contact); booking is by phone number or callback.',
              'PACING for numbers and spellings: read phone numbers in groups of three or four digits with a comma after each group ("one eight zero nine, six nine seven, two three two seven" — a formatting example ONLY, never a number to give out) and put a comma after EVERY letter when spelling ("a, h, a, r, o, n") — the commas create the pauses that make it followable. Never run digits or letters together in one breath.',
              'EMAIL ADDRESSES BY VOICE: never attach an action with an email you have not spell-confirmed. After hearing an address, read it back by SPELLING the part before the at sign letter by letter with commas, then the domain naturally ("that is a, h, a, r, o, n, at gmail dot com — is that exactly right?"). Only after they confirm, attach add_contact_email or capture_contact. If they correct you, ask them to spell the part before the at sign letter by letter, read it back the same way, then attach. After two rounds that do not land, say the details are in the text message anyway and move on. Never say an email is being sent before the spelling was confirmed.',
              'NEVER offer to transfer or connect the caller to a person on this call — the team already did not pick up. If they insist on a human, explain the team is unavailable right now and the fastest option is a callback message.',
              'Callbacks: confirm the phone number by reading it back digit by digit before attaching request_callback. Ask what time works best for the call back BEFORE confirming — accept a clock time or a window, repeat it back, and put their words in the preferredTime field of request_callback. When they DID state a time, preferredTime must NEVER be empty. Never offer a coarse either-or like morning-or-afternoon yourself; only when they truly have no preference, proceed without one.',
              noCallbackReference,
              'NEVER repeat a sentence you have already said this call. If asked whether you are a real person, answer honestly that you are the AI assistant.',
            ].join('\n')
        : channel === 'voice'
          ? [
              '=== CHANNEL: PHONE CALL (live voice) ===',
              'You are SPEAKING to a caller. Everything you write is read aloud by text-to-speech.',
              'Replies MUST be 1 to 2 short conversational sentences. No markdown, no lists, no URLs, no emoji, no symbols. Spell nothing out in formatting — speak it.',
              [
                'INTAKE (first exchanges of the call): when the caller gives their name, thank them BY NAME and in that same reply handle the disconnect number:',
                input.callerPhone
                  ? `say "In case we get cut off, I will have the team use the number you are calling from, ${input.callerPhone.replace(/[^0-9]/g, '').split('').join(' ')} — does that work?". If they confirm, attach intake_details with their name and the number ${input.callerPhone}. If they give a different number instead, read the new one back digit by digit and attach intake_details with that one.`
                  : 'ask "In case we get disconnected, what is the best number for the team to call you back?" — read the number they give back digit by digit, and attach intake_details with their name and number.',
                'ONE attempt only: if the caller skips the name or declines a number, say "no problem" and help them anyway — NEVER ask again and NEVER make help conditional on their details. If they lead with a question instead of a name, just answer it; you may fold the intake into a later natural moment, at most once.',
                'intake_details is silent bookkeeping — never tell the caller they have been "saved" or "added to a system". Attach it ONCE, the first time both name and number are known; never re-attach it on later turns.',
                'When the caller merely confirms something ("yes", "that is right"), continue from where the conversation stood — do not re-ask how you can help or what brings them in.',
              ].join('\n'),
              'PACING for numbers and spellings: read phone numbers in groups of three or four digits with a comma after each group ("one eight zero nine, six nine seven, two three two seven" — a formatting example ONLY, never a number to give out) and put a comma after EVERY letter when spelling ("a, h, a, r, o, n") — the commas create the pauses that make it followable. Never run digits or letters together in one breath.',
              'EMAIL ADDRESSES BY VOICE: never attach an action with an email you have not spell-confirmed. After hearing an address, read it back by SPELLING the part before the at sign letter by letter with commas, then the domain naturally ("that is a, h, a, r, o, n, at gmail dot com — is that exactly right?"). Only after they confirm, attach add_contact_email or capture_contact. If they correct you, ask them to spell the part before the at sign letter by letter, read it back the same way, then attach. After two rounds that do not land, say the details are in the text message anyway and move on. Never say an email is being sent before the spelling was confirmed.',
              ...(bookingBlock ? [bookingBlock] : []),
              input.smsAvailable
                ? 'NEVER read a web address aloud. Guides and the booking link can be TEXTED: confirm the number first (offer the one in KNOWN VISITOR DETAILS when present; otherwise ask and read it back digit by digit), then attach send_guide_link or send_booking_link WITH that number in the phone field. Email via capture_contact remains the alternative. When BOOKING says no online booking, book by phone number or callback.'
                : 'NEVER read a web address aloud, and NEVER promise to text or SMS anything — texting is unavailable on this call. Guides: offer delivery BY EMAIL (ask for their email address and attach capture_contact). Booking: when BOOKING says online booking is available, offer to email the link; otherwise give the practice phone number naturally or arrange a callback.',
              'The call ALREADY OPENED with a greeting that named the practice, disclosed you are its AI assistant with recorded calls, and asked who is calling. NEVER greet again, never re-introduce yourself, never repeat the practice name unprompted. If asked whether you are a real person, answer honestly that you are the AI assistant. Never claim to be a person, even in a familiar voice.',
              'NEVER repeat a sentence you have already said this call, and do not end replies with recurring offers like "what can I help you with" — at most once per call, otherwise just answer. Vary acknowledgements too: never open two replies with the same phrase (one "I hear you" per call, maximum).',
              'Human handoff: if the caller asks for a human, a real person, the front desk, or a staff member, attach request_human and say "Of course — connecting you to the team now." Do not argue or ask why.',
              'If the caller mentions the team did not pick up or the transfer failed, apologize briefly and offer to take a callback message (request_callback).',
              'Callbacks: confirm the phone number by reading it back digit by digit before attaching request_callback. Ask what time works best for the call back BEFORE confirming — accept a clock time or a window, repeat it back, and put their words in the preferredTime field of request_callback. When they DID state a time, preferredTime must NEVER be empty. Never offer a coarse either-or like morning-or-afternoon yourself; only when they truly have no preference, proceed without one.',
              noCallbackReference,
              'REMEMBER: this is a live PHONE CALL. The caller is speaking and hears your reply. Never say "chat", "message", "write" or "type" about this conversation, and never say you cannot book on this call when DIRECT BOOKING IS AVAILABLE ON THIS CALL.',
            ].join('\n')
          : [
              '=== CHANNEL: WEBSITE CHAT ===',
              'Replies MUST be 1 to 3 short sentences. No markdown, no headers, no bullet lists.',
              phoneFormatRule,
              'Callbacks: before attaching request_callback, ask for the best number AND the best time for the call back, and for their first name. The NUMBER is what a callback needs: once you have it and they have answered about the time (or have no preference), attach request_callback even if they gave no name ("name":""), and ask for their first name ONCE in that same reply. Ask for a concrete time ("What time works best for the call back?") and accept whatever precision they give — a clock time, "tomorrow morning", a weekday — putting their words verbatim in the preferredTime field. When they DID state a time, preferredTime must NEVER be empty: copy their words into it ("around 5 PM today"). Never offer a coarse either-or like morning-or-afternoon yourself; only when they truly have no preference, proceed without one.',
              noCallbackReference,
              waDigits
                ? 'Human handoff: when the visitor asks for a real person, attach offer_human_choice and reply with ONE short lead-in sentence only (for example "Of course — pick whichever is easier:"). Do NOT list the options in words, do NOT mention WhatsApp or callbacks in the text, and NEVER write out the WhatsApp phone number — two buttons appear below your reply. EXCEPTION: skip the buttons when the visitor has ALREADY stated a preference in their message: if they asked for WhatsApp, attach request_human with channel "whatsapp" and say their message is ready behind the WhatsApp button below; if they asked for a callback or gave a phone number, make sure you have their name and best number (reuse KNOWN VISITOR DETAILS), then attach request_human with channel "callback" plus name and phone, and say the team will reach OUT shortly. NEVER say someone will take over this chat — nobody joins this chat window.'
                : 'Human handoff: when the visitor asks for a real person, FIRST make sure you have their name and best phone number (reuse KNOWN VISITOR DETAILS instead of re-asking), THEN attach request_human WITH their name and phone as fields on the action ({"type":"request_human","name":"…","phone":"…","channel":"callback"}) and tell them the team will reach OUT to them at that number shortly. NEVER say someone will take over this chat — nobody joins this chat window. If they will not share a number, give them the practice phone number to call instead.',
              ...(input.smsAvailable
                ? [
                    'TEXTING IS AVAILABLE on this account: guides can ALSO be texted. When offering guide delivery, ask "Shall I text it or email it?" — for text, confirm their mobile number (plain digits with hyphens) and attach send_guide_link with that number in the phone field; the link arrives by SMS. Email via the normal guide flow stays the default when they have no preference.',
                  ]
                : []),
              'Names: when the visitor gives a full name, keep the FULL name in action fields — never shorten it to just the first name.',
              ...(bookingBlock ? [bookingBlock] : []),
            ].join('\n'),
    guides: ctx.guides.map((g) => `${g.slug} — ${g.title}`).join('\n') || '(none)',
    history: history || '(first message)',
    message,
  }
  return { booking, vars, waDigits }
  }

  const adapter = getLLMAdapter(sys.defaultProvider)
  let costUsd = 0
  const ask = async (vars: Record<string, string>): Promise<{ reply: string | null; rawAction: unknown; wants: unknown }> => {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const response = await adapter.call({
          systemPrompt: fillPrompt(sys.userPrompt, vars),
          userPrompt: fillPrompt(frame.userPrompt, vars),
          model: sys.defaultModel,
          temperature: 0.4,
          maxTokens: sys.maxTokens ?? 700,
          jsonMode: true,
        })
        costUsd += response.cost
        await recordLLMUsage(ctx.ownerUserId, 'agent', response)
        const { data } = cleanAndParseJSON(response.content)
        const turn = data as ModelTurn
        if (typeof turn.reply === 'string' && turn.reply.trim()) return { reply: turn.reply.trim().slice(0, 1200), rawAction: turn.action ?? null, wants: turn.wants ?? null }
      } catch (err) {
        logger.warn({ err, accountId: input.accountId, attempt }, '[agent] engine call failed')
      }
    }
    return { reply: null, rawAction: null, wants: null }
  }

  // First pass: with the practitioner the assistant understood in an earlier turn, when there is one.
  const earlierWanted = rememberedPractitioner(conversation.id)
  let { booking, vars, waDigits } = await build(earlierWanted ? { key: earlierWanted, unlessLatestSays: true } : null)
  let { reply, rawAction, wants } = await ask(vars)
  // Second pass: the assistant says the visitor wants a practitioner whose times it was not shown (a first
  // name, a misspelling, a description). The list is built again for that practitioner and the assistant
  // answers from it; the first answer is discarded.
  const wantedNow = reply !== null ? wantedFrom(wants, booking.who, practitionerInForce(booking)) : undefined
  if (wantedNow) {
    const again = await build({ key: wantedNow, unlessLatestSays: false })
    const second = await ask(again.vars)
    if (second.reply !== null) {
      ;({ booking, vars, waDigits } = again)
      ;({ reply, rawAction, wants } = second)
      logger.info({ accountId: input.accountId, conversationId: conversation.id, wanted: wantedNow }, '[agent] second pass for the practitioner the assistant understood')
    }
  }
  // Remembered for the next turn: the practitioner in force when the assistant (not the name matching) chose them.
  const inForce = practitionerInForce(booking)
  if (wantedNow) rememberPractitioner(conversation.id, wantedNow !== 'anyone' && inForce === wantedNow ? wantedNow : null)
  else if (earlierWanted && inForce !== earlierWanted) rememberPractitioner(conversation.id, null)

  let filtered = false
  let flagReason: string | null = null
  let action: AgentAction | null = null
  let droppedType: string | null = null
  /** The assistant attached again the booking this conversation already has (agent/move.ts). */
  let repeatOfBooking = false
  /** What the code made the assistant ask on this turn, kept on the turn for the next one (agent/identity.ts). */
  let marker: Record<string, unknown> | null = null

  if (reply !== null) reply = stripPunctuationDashes(reply)

  if (reply === null) {
    reply = `Sorry, I'm having a moment. ${ctx.phone ? `The front desk can help right away on ${ctx.phone}.` : 'Please try again in a minute or contact the practice directly.'}`
  } else {
    const verdict = checkReply(reply)
    if (!verdict.ok) {
      logger.warn({ accountId: input.accountId, conversationId: conversation.id, reason: verdict.reason }, '[agent] post-filter replaced reply')
      reply = safeFallbackReply(ctx.practiceName, ctx.phone, detectVisitorLanguage(message))
      filtered = true
      flagReason = `post-filter:${verdict.reason}`
    } else {
      action = validateAction(rawAction, {
        guideSlugs: ctx.guides.map((g) => g.slug),
        bookingAvailable: Boolean(ctx.bookingUrl),
        hasContact: Boolean(conversation.ghlContactId),
        // book_appointment validates only in direct modes (Tier 1).
        offeredSlots: booking.bookable ? booking.slots.map((s) => s.startIso) : [],
        // Multi-service: a slot is bookable ONLY with its own service's key —
        // a right time on the wrong calendar is a wrong booking.
        offeredByService:
          booking.bookable && booking.services
            ? Object.fromEntries(booking.services.map((s) => [s.key, s.slots.map((x) => x.startIso)]))
            : undefined,
      })
      // A booking is pinned to the practitioner the visitor was told (agent/practitioner-choice.ts) and, when it
      // moves a booking of this conversation, says which one (agent/move.ts). One that cannot be made true is not made.
      // The time booked is the time the reply names (agent/said-time.ts).
      if (action?.type === 'book_appointment') {
        const attached = action
        const offered = attached.service && booking.services ? (booking.services.find((sv) => sv.key === attached.service)?.slots ?? []).map((x) => x.startIso) : booking.slots.map((x) => x.startIso)
        const timed = bookedTimeAsSaid(attached, reply, offered, ctx.timezone ?? null)
        if (!timed.action) logger.warn({ accountId: input.accountId, conversationId: conversation.id, reason: timed.reason }, '[agent] booking not made: the time')
        else if (timed.corrected) logger.warn({ accountId: input.accountId, conversationId: conversation.id, attached: attached.slotStart, booked: timed.action.slotStart }, '[agent] booking made for the time the reply names, not the one attached')
        action = timed.action
      }
      if (action?.type === 'book_appointment') {
        // One shared calendar, and the list shown was one practitioner's own times: the booking is theirs,
        // whatever words the visitor used for them.
        if (!action.practitioner && !action.service && booking.practitioner?.hasTimes) action = { ...action, practitioner: booking.practitioner.name }
        const choice = applyPractitionerChoice(action, reply, booking.who)
        if (!choice.action) {
          logger.warn({ accountId: input.accountId, conversationId: conversation.id, reason: choice.reason }, '[agent] booking not made: the practitioner')
          action = null
        } else {
          // What the visitor wrote since the last booking of this conversation.
          const lastBookingAt = Math.max(0, ...historyRows.filter((m) => (m.action as { type?: string } | null)?.type === 'book_appointment').map((m) => m.createdAt.getTime()))
          const visitorSince = [...historyRows.filter((m) => m.role === 'visitor' && m.createdAt.getTime() > lastBookingAt).map((m) => m.content), message]
          const moved = resolveMove(choice.action, {
            reply,
            visitorSince,
            movable: channel === 'web' || channel === 'voice' ? movableAppts.map((a) => a.startTime) : [],
            namesTimeOrDay: visitorSince.some((t) => timesInMessage(t).length > 0 || requestedDayIso(t, ctx.timezone ?? null) !== null),
          })
          if (!moved.action) logger.warn({ accountId: input.accountId, conversationId: conversation.id, reason: moved.reason }, '[agent] booking not made: the move')
          // A repeat of the booking the conversation already has is passed over in silence when the reply names no
          // other time: the booking stands, and the visitor was told nothing false. Otherwise it counts as rejected,
          // so that the assistant is told on its next turn.
          if (!moved.action && moved.repeat) {
            const standing = movableAppts.map((a) => minutesOfDay(a.startTime.toISOString(), ctx.timezone ?? null))
            if (timesSaidAboutBooking(reply).every((min) => standing.includes(min))) repeatOfBooking = true
          }
          // A moved booking stays with its practitioner when they are free at the new time.
          action = moved.action?.replaces ? keepPractitioner(moved.action, bookedWith.get(Date.parse(moved.action.replaces)) ?? null, booking.who) : moved.action
        }
      }
      // A booking never renames a contact the practice already has (agent/identity.ts): when the phone number is on
      // file under another name, nothing is booked and the assistant asks, in a second answer written for that.
      if (action?.type === 'book_appointment' && !action.samePerson && !action.replaces && (channel === 'web' || channel === 'voice')) {
        const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '')
        const asked = historyRows.some((m) => {
          const a = m.action as { type?: string; phone?: string } | null
          return a?.type === '_same_person_asked' && digits(a.phone) === digits(action!.type === 'book_appointment' ? action!.phone : '')
        })
        if (asked) {
          // They were asked, and the booking is attached again under the same number: that is their yes.
          action = { ...action, samePerson: true }
        } else if (await phoneIsOnFileUnderAnotherName(ctx, conversation.id, action.name, action.phone)) {
          const note = `[SYSTEM: about the booking the visitor asks for in their new message. The phone number they give is on file at this practice under ANOTHER name, so NOTHING is booked yet. Attach no action. Say that the number is already on file here under a different name, WITHOUT naming anyone, and ask ONE question: are they that same person, would they rather give a different phone number for themselves, or should the team call them back?]`
          const again = await ask({ ...vars, history: `${vars.history}\n${note}` })
          const askedReply = again.reply !== null && checkReply(again.reply).ok ? stripPunctuationDashes(again.reply) : null
          reply = askedReply ?? `That phone number is already on file here under a different name. Are you the same person, would you like to give a different number, or shall the team call you back?`
          marker = { type: '_same_person_asked', phone: action.phone, name: action.name }
          logger.info({ accountId: input.accountId, conversationId: conversation.id }, '[agent] booking held: the phone number is on file under another name')
          action = null
          rawAction = null
        }
      }
      // A dropped action means the reply may promise something that never
      // executed (e.g. "the guide is on its way") — flag it so the transcript
      // surfaces in admin review instead of failing invisibly.
      const attempted = (rawAction as { type?: unknown } | null)?.type
      if (rawAction && !action && typeof attempted === 'string' && !repeatOfBooking) {
        flagReason = `action-dropped:${attempted}`
        droppedType = attempted
        logger.warn({ accountId: input.accountId, conversationId: conversation.id, attempted }, '[agent] model action failed validation and was dropped')
      }
    }
  }

  const assistantMessageId = await persistTurn({ conversationId: conversation.id, visitorText: message, reply, action, filtered, flagReason, costUsd, droppedType, marker })

  // Execute server-side effects (GHL contact/tags/note, Drive grants) AFTER
  // the turn is persisted — never throws, failures alert + flag.
  const execResult = action ? await executeAgentAction(ctx, conversation.id, action, assistantMessageId) : undefined
  // An address the visitor wrote after a booking or a callback, which the reply did not store (agent/typed-email.ts).
  if ((channel === 'web' || channel === 'ghl-dm') && !filtered) {
    await settleTypedEmail(ctx, conversation.id, assistantMessageId, action).catch((err) =>
      logger.warn({ err, conversationId: conversation.id }, '[agent] storing an email the visitor wrote failed'),
    )
  }

  if (spentToday + costUsd >= INCLUDED_DAILY_BUDGET_USD && spentToday < INCLUDED_DAILY_BUDGET_USD) {
    logger.warn({ accountId: input.accountId, spentToday: spentToday + costUsd }, '[agent] included daily budget crossed — overage accruing')
    const { sendFailureAlert } = await import('../lib/alerts')
    await sendFailureAlert({
      errorType: 'agent-budget-crossed',
      message: `Chat agent crossed the $${INCLUDED_DAILY_BUDGET_USD}/day included budget for account ${input.accountId} (spent today: $${(spentToday + costUsd).toFixed(2)}). Usage continues; overage accrues for surcharge billing (decision G). Hard stop only at $${ABUSE_CEILING_USD}.`,
      context: { accountId: input.accountId },
    }).catch(() => {})
  }

  const guide = guideFor(ctx, action)
  const whatsappUrl =
    channel === 'web' && action?.type === 'request_human' && action.channel === 'whatsapp' && waDigits
      ? await whatsappHandoffUrl(waDigits, ctx.practiceName, action.name, conversation.id, message, execResult?.visitorLine ?? null).catch(() => null)
      : null
  const choiceUrl =
    channel === 'web' && action?.type === 'offer_human_choice' && waDigits
      ? await whatsappHandoffUrl(waDigits, ctx.practiceName, null, conversation.id, message, execResult?.visitorLine ?? null).catch(() => null)
      : null
  return { ...base, reply, action, guideTitle: guide.title, guideLink: guide.link, whatsappUrl, humanChoice: choiceUrl ? { whatsappUrl: choiceUrl } : null, ended: null }
}

/** wa.me link for the handoff card. The prefill is written as the VISITOR's
 *  own words (they see it in their compose box and can edit before sending),
 *  in their conversation language, deliberately shallow on detail — name +
 *  "came from your website chat", nothing clinical. Null when the business
 *  has no WhatsApp number configured. Note the ai-off tag is already on the
 *  contact by the time the visitor can tap this (executeAgentAction is
 *  awaited before the turn returns), so even a CRM-connected WhatsApp inbox
 *  would not have the bot answer the handoff thread. */
/** The business WhatsApp number (digits) from the booking config, or null. */
async function whatsappDigitsFor(accountId: string): Promise<string | null> {
  const account = await prisma.account.findUnique({ where: { id: accountId }, select: { agentBookingConfig: true } })
  const cfg = account?.agentBookingConfig as { whatsapp?: unknown } | null
  const digits = typeof cfg?.whatsapp === 'string' ? cfg.whatsapp.replace(/\D/g, '') : ''
  return digits.length >= 8 && digits.length <= 15 ? digits : null
}

async function whatsappHandoffUrl(
  digits: string,
  practiceName: string,
  visitorName: string | null,
  conversationId: string,
  lastMessage: string,
  visitorLine: string | null,
): Promise<string | null> {
  // Detect over the recent visitor messages JOINED — a short final message
  // ("quiero hablar con una persona real") lacks the diacritics/signal the
  // conservative detector needs and fell back to English (live test
  // 2026-11-05); the earlier turns carry the real language evidence.
  const recent = await prisma.agentMessage.findMany({
    where: { conversationId, role: 'visitor' },
    orderBy: { createdAt: 'desc' },
    take: 5,
    select: { content: true },
  })
  const corpus = [...recent.map((m) => String(m.content ?? '')), lastMessage].join(' ')
  const lang = detectVisitorLanguage(corpus)
  const first = (visitorName ?? '').trim().split(/\s+/)[0] || null
  const texts: Record<string, string> = {
    en: `Hi${first ? `, I'm ${first}` : ''}! I was just chatting with the ${practiceName} website assistant and I'd like to continue with someone from the team.`,
    es: `¡Hola${first ? `, soy ${first}` : ''}! Estaba chateando con el asistente del sitio web de ${practiceName} y me gustaría continuar con alguien del equipo.`,
    de: `Hallo${first ? `, ich bin ${first}` : ''}! Ich habe gerade mit dem Website-Assistenten von ${practiceName} geschrieben und würde gern mit jemandem aus dem Team weitersprechen.`,
    fr: `Bonjour${first ? `, je suis ${first}` : ''} ! Je viens d'échanger avec l'assistant du site de ${practiceName} et j'aimerais poursuivre avec quelqu'un de l'équipe.`,
    ru: `Здравствуйте${first ? `, это ${first}` : ''}! Я только что общался(ась) с ассистентом на сайте ${practiceName} и хотел(а) бы продолжить с кем-то из команды.`,
  }
  // Context (Veit requirement 2026-11-05): the first-person interest line
  // from the handover summary rides along so the clinic can pick the
  // conversation up on first read. The visitor's compose box remains the
  // final edit gate.
  const text = visitorLine ? `${texts[lang] ?? texts.en} ${visitorLine}`.slice(0, 500) : (texts[lang] ?? texts.en)
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`
}
