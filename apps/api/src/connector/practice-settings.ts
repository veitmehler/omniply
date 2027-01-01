/**
 * Client AI connector: the settings an assistant may work on (Veit's rulings, 2027-01-01).
 *
 * Three parts of the Settings page, and nothing else: the practice's stories, its business info and chat
 * knowledge, and on which social channels the AI receptionist answers. Writing style, brand profile and social
 * post settings stay in the app only, and so do the Google listing link and the booking calendars (which can be
 * seen here, not changed).
 *
 * Three kinds of change:
 *  - AT ONCE, on the account holder's word in the chat: opening hours, questions and answers, the notes, and
 *    turning a channel down or off. Recorded, and the text changes can be put back.
 *  - ONLY AFTER SIGN-OFF on our own page (the same page and fresh email code as approving content): the practice
 *    phone, the booking link and turning a channel up. These reach patients and cannot be taken back, and they
 *    are what somebody who writes to the practice to mislead the assistant would aim for. An assistant can only
 *    ask for them.
 *  - NEVER THROUGH THE ASSISTANT: a text (hours, an answer, the notes) that brings in a web address or a phone
 *    number the practice does not use yet. "A new phone number or web address should only ever be added in the
 *    actual settings page" (Veit, 2027-01-01). Otherwise the protected fields could be walked around through a
 *    question and its answer.
 *
 * This file is the rules and the saving. The tools are in settings-tools.ts, the page in approval-pages.ts.
 *
 * WORDING: every sentence a client can read here is a draft for Veit's review. Never names the CRM vendor.
 */
import { Prisma } from '@prisma/client'
import { prisma, canonicalAccountUserId } from '@omniply/shared'
import { logger } from '../lib/logger'
import { clearAgentContextFor } from '../agent/context'
import { DM_CHANNEL_KEYS, DM_CHANNEL_MODES, resolveDmChannelModes, type DmChannelKey, type DmChannelMode, type DmChannelModes } from '../agent/dm-gate'

export interface Faq {
  q: string
  a: string
}

export interface PracticeInfo {
  practicePhone: string
  bookingLink: string
  openingHours: string
  questions: Faq[]
  notes: string
}

export interface SettingsState {
  /** The seat whose brand profile the account shares. */
  ownerId: string
  info: PracticeInfo
  replies: DmChannelModes
}

/** What was asked for. Every part is optional; an empty text clears a field. */
export interface SettingsChange {
  practicePhone?: string
  bookingLink?: string
  openingHours?: string
  notes?: string
  setAnswers?: Faq[]
  removeQuestions?: string[]
  messageReplies?: Partial<Record<DmChannelKey, DmChannelMode>>
}

// The same limits the Settings page saves with (routes/agent.ts).
const MAX = { phone: 40, link: 500, hours: 2000, notes: 5000, question: 300, answer: 1500, questions: 60 }

export const CHANNEL_NAMES: Record<DmChannelKey, string> = { whatsapp: 'WhatsApp', instagram: 'Instagram', facebook: 'Facebook Messenger' }
export const MODE_WORDS: Record<DmChannelMode, string> = { off: 'off', inquiries: 'inquiries only', all: 'all messages' }
const RANK: Record<DmChannelMode, number> = { off: 0, inquiries: 1, all: 2 }

const faqsOf = (stored: unknown): Faq[] =>
  Array.isArray(stored)
    ? stored
        .map((f) => ({ q: String((f as Faq)?.q ?? '').trim(), a: String((f as Faq)?.a ?? '').trim() }))
        .filter((f) => f.q && f.a)
    : []

/** The settings as they stand. Null where the practice's profile is not set up yet. */
export async function settingsOf(accountId: string, userId: string): Promise<SettingsState | null> {
  const ownerId = await canonicalAccountUserId(userId)
  const [brand, account] = await Promise.all([
    prisma.brandSettings.findUnique({ where: { userId: ownerId }, select: { organizationPhone: true, bookingUrl: true, openingHours: true, clinicFaqs: true, agentExtraKnowledge: true } }),
    prisma.account.findUnique({ where: { id: accountId }, select: { dmChannelModes: true } }),
  ])
  if (!brand) return null
  return {
    ownerId,
    info: {
      practicePhone: brand.organizationPhone?.trim() ?? '',
      bookingLink: brand.bookingUrl?.trim() ?? '',
      openingHours: brand.openingHours?.trim() ?? '',
      questions: faqsOf(brand.clinicFaqs),
      notes: brand.agentExtraKnowledge?.trim() ?? '',
    },
    replies: resolveDmChannelModes(account?.dmChannelModes),
  }
}

const sameQuestion = (a: string, b: string): boolean => a.trim().toLowerCase().replace(/[\s?.!]+$/g, '') === b.trim().toLowerCase().replace(/[\s?.!]+$/g, '')

/** What an assistant sent, as a change. A sentence instead where something in it cannot be saved. Pure. */
export function parseChange(args: Record<string, unknown>, allow: Array<keyof SettingsChange>): { change: SettingsChange } | { error: string } {
  const change: SettingsChange = {}
  const has = (k: keyof SettingsChange) => allow.includes(k) && args[k] !== undefined && args[k] !== null
  const str = (k: keyof SettingsChange, max: number, name: string): string | { error: string } => {
    if (typeof args[k] !== 'string') return { error: `"${k}" must be text.` }
    const v = (args[k] as string).trim()
    return v.length > max ? { error: `${name} can be at most ${max} characters.` } : v
  }
  if (has('practicePhone')) {
    const v = str('practicePhone', MAX.phone, 'The practice phone')
    if (typeof v !== 'string') return v
    if (v && (v.replace(/\D/g, '').length < 7 || /[^\d\s()+.\-/x]/i.test(v))) return { error: 'That does not look like a phone number.' }
    change.practicePhone = v
  }
  if (has('bookingLink')) {
    const v = str('bookingLink', MAX.link, 'The booking link')
    if (typeof v !== 'string') return v
    if (v) {
      let ok = false
      try {
        ok = new URL(v).protocol === 'https:'
      } catch {
        ok = false
      }
      if (!ok) return { error: 'The booking link must be a full web address that starts with https://.' }
    }
    change.bookingLink = v
  }
  if (has('openingHours')) {
    const v = str('openingHours', MAX.hours, 'The opening hours')
    if (typeof v !== 'string') return v
    change.openingHours = v
  }
  if (has('notes')) {
    const v = str('notes', MAX.notes, 'The notes')
    if (typeof v !== 'string') return v
    change.notes = v
  }
  if (has('setAnswers')) {
    if (!Array.isArray(args.setAnswers) || !args.setAnswers.length) return { error: '"setAnswers" must be a list of questions with their answers.' }
    const out: Faq[] = []
    for (const item of args.setAnswers as Array<Record<string, unknown>>) {
      const q = typeof item?.question === 'string' ? item.question.trim() : ''
      const a = typeof item?.answer === 'string' ? item.answer.trim() : ''
      if (!q || !a) return { error: 'Every entry in "setAnswers" needs a question and an answer.' }
      if (q.length > MAX.question || a.length > MAX.answer) return { error: `A question can be at most ${MAX.question} characters and an answer at most ${MAX.answer}.` }
      out.push({ q, a })
    }
    change.setAnswers = out
  }
  if (has('removeQuestions')) {
    if (!Array.isArray(args.removeQuestions) || !args.removeQuestions.length || args.removeQuestions.some((q) => typeof q !== 'string' || !q.trim())) return { error: '"removeQuestions" must be a list of questions, each written as it stands now.' }
    change.removeQuestions = (args.removeQuestions as string[]).map((q) => q.trim())
  }
  if (has('messageReplies')) {
    const raw = args.messageReplies
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: '"messageReplies" must name a channel and its setting.' }
    const out: Partial<Record<DmChannelKey, DmChannelMode>> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!(DM_CHANNEL_KEYS as string[]).includes(k)) return { error: `"${k}" is not a channel. The channels are: ${DM_CHANNEL_KEYS.join(', ')}.` }
      if (typeof v !== 'string' || !(DM_CHANNEL_MODES as string[]).includes(v)) return { error: `The setting for a channel is one of: ${DM_CHANNEL_MODES.join(', ')}.` }
      out[k as DmChannelKey] = v as DmChannelMode
    }
    if (!Object.keys(out).length) return { error: '"messageReplies" must name a channel and its setting.' }
    change.messageReplies = out
  }
  if (!Object.keys(change).length) return { error: 'Nothing to change was given.' }
  return { change }
}

/** What a tool saves at once, and what a sign-off request may carry. Nothing is in both. */
export const AT_ONCE_PARTS: Array<keyof SettingsChange> = ['openingHours', 'notes', 'setAnswers', 'removeQuestions']
export const SIGN_OFF_PARTS: Array<keyof SettingsChange> = ['practicePhone', 'bookingLink', 'messageReplies']

/** A change as a sign-off request keeps it. Pure. */
export const storedChange = (change: SettingsChange): Record<string, unknown> => ({ ...change })

/** The change out of a sign-off request, checked again as if it had just been asked for. Null where it is not one. Pure. */
export function changeFromStored(stored: unknown): SettingsChange | null {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null
  // A request that carries anything but the three things a sign-off is for is not one of ours.
  if (Object.keys(stored as Record<string, unknown>).some((k) => !(SIGN_OFF_PARTS as string[]).includes(k))) return null
  const parsed = parseChange(stored as Record<string, unknown>, SIGN_OFF_PARTS)
  return 'error' in parsed ? null : parsed.change
}

/** The settings as they would stand after the change. A sentence instead where it cannot be applied. Pure. */
export function afterChange(state: SettingsState, change: SettingsChange): { info: PracticeInfo; replies: DmChannelModes } | { error: string } {
  const info: PracticeInfo = { ...state.info, questions: state.info.questions.map((f) => ({ ...f })) }
  if (change.practicePhone !== undefined) info.practicePhone = change.practicePhone
  if (change.bookingLink !== undefined) info.bookingLink = change.bookingLink
  if (change.openingHours !== undefined) info.openingHours = change.openingHours
  if (change.notes !== undefined) info.notes = change.notes
  for (const q of change.removeQuestions ?? []) {
    const at = info.questions.findIndex((f) => sameQuestion(f.q, q))
    if (at < 0) return { error: `There is no question “${q}”. Read the settings again and give the question as it stands now.` }
    info.questions.splice(at, 1)
  }
  for (const f of change.setAnswers ?? []) {
    const at = info.questions.findIndex((x) => sameQuestion(x.q, f.q))
    if (at >= 0) info.questions[at] = f
    else info.questions.push(f)
  }
  if (info.questions.length > MAX.questions) return { error: `There can be at most ${MAX.questions} questions and answers.` }
  // The Settings page does not save an empty list either: the receptionist answers from these.
  if (!info.questions.length && state.info.questions.length) return { error: 'The last question cannot be removed: the AI receptionist needs at least one question and answer.' }
  return { info, replies: { ...state.replies, ...(change.messageReplies ?? {}) } }
}

// ── What needs the account holder's own sign-off ──

// A web address that says so ("https://", "www."), and an email address (which also sends a patient somewhere).
const ADDRESS = /\b(?:https?:\/\/|www\.)[^\s<>"')]+|\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi
// A web address written bare ("clinic-one.com", "forms.example/intake"): names joined by dots that end in letters.
// It counts where the ending is one that web addresses use, or where a path follows; "e.g." and "a.m." are neither.
const BARE = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.([a-z]{2,})(?![a-z0-9-]|\.[a-z0-9])(\/[^\s<>"')]*)?/gi
const ENDINGS = new Set('com net org io co app me info biz health clinic care us uk ca au de nz ie link site online page ly gl dev ai shop store'.split(' '))
// A run of digits long enough to be dialed, whatever is written between them.
const NUMBER = /\+?\d[\d\s().\-]{5,}\d/g

const hostOf = (address: string): string =>
  address
    .toLowerCase()
    .replace(/^[a-z0-9._%+-]+@/, '')
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/[/?#].*$/, '')
    .replace(/[.,;:!]+$/, '')

/** The web hosts and the phone numbers (digits only) a text names. Pure. */
export function placesIn(text: string): { hosts: string[]; numbers: string[] } {
  const said = text.match(ADDRESS) ?? []
  const bare = [...text.replace(ADDRESS, ' ').matchAll(BARE)].filter((m) => ENDINGS.has(m[1].toLowerCase()) || !!m[2]).map((m) => m[0])
  const hosts = [...new Set([...said, ...bare].map(hostOf).filter(Boolean))]
  const numbers = [...new Set((text.match(NUMBER) ?? []).map((n) => n.replace(/\D/g, '')).filter((n) => n.length >= 7))]
  return { hosts, numbers }
}

const everyText = (info: PracticeInfo): string => [info.practicePhone, info.bookingLink, info.openingHours, info.notes, ...info.questions.flatMap((f) => [f.q, f.a])].join('\n')

export interface ProtectedPart {
  what: 'practicePhone' | 'bookingLink' | 'messageReplies'
  /** In words, for the assistant and the record. */
  why: string
}

/**
 * The parts of a change that only the account holder can confirm, on our page. Empty = the change may be saved
 * at once. Pure.
 */
export function protectedParts(state: SettingsState, change: SettingsChange): ProtectedPart[] {
  const parts: ProtectedPart[] = []
  if (change.practicePhone !== undefined && change.practicePhone !== state.info.practicePhone) parts.push({ what: 'practicePhone', why: 'the practice phone' })
  if (change.bookingLink !== undefined && change.bookingLink !== state.info.bookingLink) parts.push({ what: 'bookingLink', why: 'the booking link' })
  for (const [k, mode] of Object.entries(change.messageReplies ?? {}) as Array<[DmChannelKey, DmChannelMode]>) {
    if (RANK[mode] > RANK[state.replies[k]]) parts.push({ what: 'messageReplies', why: `turning ${CHANNEL_NAMES[k]} up to “${MODE_WORDS[mode]}”` })
  }
  return parts
}

/**
 * What a text would send patients to that the practice does not send them to today: a web or email address, or a
 * phone number, that stands nowhere in its business info yet. Such a text is never saved through an assistant.
 * In words, for the refusal; empty = nothing new. Pure.
 */
export function newPlaces(state: SettingsState, change: SettingsChange): string[] {
  const known = placesIn(everyText(state.info))
  const added = placesIn([change.openingHours ?? '', change.notes ?? '', ...(change.setAnswers ?? []).flatMap((f) => [f.q, f.a])].join('\n'))
  const hosts = added.hosts.filter((h) => !known.hosts.includes(h))
  const numbers = added.numbers.filter((n) => !known.numbers.some((k) => k.endsWith(n) || n.endsWith(k)))
  return [...(hosts.length ? [`a web or email address the practice does not use yet (${hosts.slice(0, 3).join(', ')})`] : []), ...(numbers.length ? [`a phone number the practice does not use yet (${numbers.slice(0, 3).join(', ')})`] : [])]
}

// ── The change in words ──

export interface ChangeLine {
  label: string
  now: string
  next: string
  /** What it means for patients. Shown on the sign-off page. */
  effect: string
}

const shown = (v: string): string => v || 'not set'

/** Every difference the change makes, in words: for the sign-off page, the assistant and the record. Pure. */
export function changeLines(state: SettingsState, after: { info: PracticeInfo; replies: DmChannelModes }): ChangeLine[] {
  const lines: ChangeLine[] = []
  const { info } = state
  if (after.info.practicePhone !== info.practicePhone) {
    lines.push({ label: 'Practice phone', now: shown(info.practicePhone), next: shown(after.info.practicePhone), effect: 'This is the number your AI receptionist gives to people who ask how to reach the practice, and the number AI assistants that book with you are shown.' })
  }
  if (after.info.bookingLink !== info.bookingLink) {
    lines.push({ label: 'Booking link', now: shown(info.bookingLink), next: shown(after.info.bookingLink), effect: 'This is where your AI receptionist and your messages send people who want to book online.' })
  }
  for (const k of DM_CHANNEL_KEYS) {
    if (after.replies[k] === state.replies[k]) continue
    const mode = after.replies[k]
    const effect =
      mode === 'all'
        ? `Your AI receptionist will answer every message that comes in on ${CHANNEL_NAMES[k]}, also from people who are not patients. A reply that was sent cannot be taken back.`
        : mode === 'inquiries'
          ? RANK[mode] > RANK[state.replies[k]]
            ? `Your AI receptionist will start answering messages on ${CHANNEL_NAMES[k]} that read like a question from a possible patient. A reply that was sent cannot be taken back.`
            : `Your AI receptionist will only answer messages on ${CHANNEL_NAMES[k]} that read like a question from a possible patient.`
          : `Your AI receptionist will no longer answer messages on ${CHANNEL_NAMES[k]}.`
    lines.push({ label: `AI receptionist replies on ${CHANNEL_NAMES[k]}`, now: MODE_WORDS[state.replies[k]], next: MODE_WORDS[mode], effect })
  }
  const tells = 'Your AI receptionist answers from this, on chat and on the phone.'
  if (after.info.openingHours !== info.openingHours) lines.push({ label: 'Opening hours', now: shown(info.openingHours), next: shown(after.info.openingHours), effect: tells })
  for (const f of after.info.questions) {
    const old = info.questions.find((x) => sameQuestion(x.q, f.q))
    if (!old) lines.push({ label: `New question: ${f.q}`, now: 'not there yet', next: f.a, effect: tells })
    else if (old.a !== f.a || old.q !== f.q) lines.push({ label: `Answer to: ${f.q}`, now: old.a, next: f.a, effect: tells })
  }
  for (const f of info.questions) {
    if (!after.info.questions.some((x) => sameQuestion(x.q, f.q))) lines.push({ label: `Question removed: ${f.q}`, now: f.a, next: 'removed', effect: 'Your AI receptionist no longer has this answer.' })
  }
  if (after.info.notes !== info.notes) lines.push({ label: 'Anything else the assistant should know', now: shown(info.notes), next: shown(after.info.notes), effect: tells })
  return lines
}

/** One line for the client's own list of actions. Pure. */
export function inShort(lines: ChangeLine[]): string {
  const names = lines.map((l) => l.label.replace(/^(New question|Answer to|Question removed): .*/, 'questions and answers'))
  return [...new Set(names)].join(', ')
}

// ── Saving ──

/** What is kept of a state for the record and for putting a change back. */
export const snapshot = (s: { info: PracticeInfo; replies: DmChannelModes }): string => JSON.stringify({ info: s.info, replies: s.replies })

/**
 * Save the settings as they should stand, and do what the Settings page does after a save: the AI receptionist
 * reads the new facts at once, and a changed booking link is carried into the message that sends it.
 */
export async function saveSettings(accountId: string, state: SettingsState, after: { info: PracticeInfo; replies: DmChannelModes }): Promise<void> {
  const { info } = after
  const infoChanged = JSON.stringify(info) !== JSON.stringify(state.info)
  const linkChanged = info.bookingLink !== state.info.bookingLink
  if (infoChanged) {
    // Only what differs is written, so a field somebody is changing in the app at the same moment is left alone.
    await prisma.brandSettings.update({
      where: { userId: state.ownerId },
      data: {
        ...(info.practicePhone !== state.info.practicePhone ? { organizationPhone: info.practicePhone || null } : {}),
        ...(linkChanged ? { bookingUrl: info.bookingLink || null } : {}),
        // As on the Settings page: a link added later makes a phone-only practice bookable online everywhere.
        ...(linkChanged && info.bookingLink ? { bookingMode: 'online' } : {}),
        ...(info.openingHours !== state.info.openingHours ? { openingHours: info.openingHours || null } : {}),
        ...(JSON.stringify(info.questions) !== JSON.stringify(state.info.questions) ? { clinicFaqs: info.questions as unknown as Prisma.InputJsonValue } : {}),
        ...(info.notes !== state.info.notes ? { agentExtraKnowledge: info.notes || null } : {}),
      },
    })
  }
  if (JSON.stringify(after.replies) !== JSON.stringify(state.replies)) {
    await prisma.account.update({ where: { id: accountId }, data: { dmChannelModes: after.replies as unknown as Prisma.InputJsonValue } })
    logger.info({ accountId, modes: after.replies }, '[connector] message reply settings changed')
  }
  clearAgentContextFor(accountId)
  if (linkChanged) {
    void import('../leadgen/compile')
      .then((m) => m.repointBookingTriggerLink(state.ownerId))
      .catch((err: unknown) => logger.warn({ err, accountId }, '[connector] the booking link could not be carried into the message that sends it'))
  }
}
