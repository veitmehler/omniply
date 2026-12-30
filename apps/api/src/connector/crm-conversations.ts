/**
 * Client AI connector: the conversations of the practice's CRM
 * (.plans/client-ai-connector.implementation-plan.md, sections 4 and 8; phase 3).
 *
 * Three tools: the recent conversations, one conversation's messages, and a reply in a conversation that exists.
 *
 * The rules:
 *  - Only the CRM account connected to the caller's own Omniply account is ever read or written. A conversation
 *    is looked up inside that account before anything is done with it.
 *  - A reply goes out on the channel the person last wrote on. An email is answered in its own thread, under the
 *    subject of the email it answers, as properly formed paragraphs (Veit, 2026-12-28: "email replies should be
 *    possible"). No tool starts a conversation (same ruling). The chat tool asks the account holder before it
 *    sends (Veit: "May I send this is enough").
 *  - Nothing that was READ is kept by us. The record of actions keeps that a reply was sent and its text, not the
 *    contact's name and not their messages (plan section 8).
 *  - The CRM vendor is never named: everything leaving here passes the scrubber in protocol.ts, and a refusal by
 *    the CRM becomes our own sentence.
 *
 * WORDING: every sentence an assistant is given here is a draft for Veit's review.
 */
import type { Caller } from './store'
import type { ConnectorTool, ToolResult } from './tools'
import { crmConnectionIsDown } from './messages'
import { getGhlCredentials } from '../lib/ghl/settings'
import { getGhlEmailMessage, listGhlConversationMessages, searchGhlConversations, sendGhlEmailReply, sendGhlReply, type GhlConversationMessage, type GhlConversationSummary } from '../lib/ghl/client'

const refuse = (message: string, more: Record<string, unknown> = {}): ToolResult => ({ structured: { error: message, ...more }, isError: true })

export const CRM_NOT_CONNECTED = 'Your Omniply CRM is not connected to this account, so this cannot be done here. Please contact support.'
export const CRM_DOWN = 'Your Omniply CRM connection is not working, so this could not be done. Please contact support.'
const NO_SUCH_CONVERSATION = 'There is no conversation with this id in your Omniply CRM. Use list_conversations to see the ids.'

/** The CRM account of the caller's own Omniply account, or the refusal to hand back. */
export async function crmOf(caller: Caller): Promise<{ apiKey: string; locationId: string } | ToolResult> {
  const creds = await getGhlCredentials(caller.userId).catch(() => null)
  return creds ? { apiKey: creds.apiKey, locationId: creds.locationId } : refuse(CRM_NOT_CONNECTED)
}

/** Run a call to the CRM. A connection the CRM refuses becomes a plain refusal; anything else is left to the protocol's own "try again". */
export async function withCrm<T>(run: () => Promise<T>): Promise<T | ToolResult> {
  try {
    return await run()
  } catch (err) {
    if (crmConnectionIsDown(err instanceof Error ? err.message : String(err))) return refuse(CRM_DOWN)
    throw err
  }
}
export const isRefusal = (v: unknown): v is ToolResult => !!v && typeof v === 'object' && 'structured' in (v as object) && (v as ToolResult).isError === true

/** A channel in the client's words, and the type a reply is sent with where a plain text reply is possible. */
const CHANNELS: Record<string, { words: string; send: string | null }> = {
  TYPE_SMS: { words: 'text message', send: 'SMS' },
  TYPE_CUSTOM_SMS: { words: 'text message', send: 'SMS' },
  TYPE_RCS: { words: 'text message', send: 'RCS' },
  TYPE_WHATSAPP: { words: 'WhatsApp', send: 'WhatsApp' },
  TYPE_FACEBOOK: { words: 'Facebook message', send: 'FB' },
  TYPE_INSTAGRAM: { words: 'Instagram message', send: 'IG' },
  TYPE_LIVE_CHAT: { words: 'website chat', send: 'Live_Chat' },
  TYPE_WEBCHAT: { words: 'website chat', send: 'Live_Chat' },
  TYPE_GMB: { words: 'Google Business message', send: null },
  TYPE_EMAIL: { words: 'email', send: 'Email' },
  TYPE_CUSTOM_EMAIL: { words: 'email', send: 'Email' },
  TYPE_CALL: { words: 'phone call', send: null },
  TYPE_IVR_CALL: { words: 'phone call', send: null },
  TYPE_FACEBOOK_COMMENT: { words: 'Facebook comment', send: null },
  TYPE_INSTAGRAM_COMMENT: { words: 'Instagram comment', send: null },
  TYPE_REVIEW: { words: 'review', send: null },
}
/** How a message type reads to a client. Unknown types are an "other entry" (appointment notes, activity lines). Pure. */
export function channelOf(type: string | null | undefined): { words: string; send: string | null } {
  const t = String(type ?? '').toUpperCase()
  return CHANNELS[t] ?? CHANNELS[`TYPE_${t}`] ?? { words: 'other entry', send: null }
}

/** The subject of a reply: the subject of the email it answers, marked as a reply once. Pure. */
export function replySubject(subject: string | null | undefined): string {
  const s = String(subject ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return 'Re: your message'
  return /^re\s*:/i.test(s) ? s : `Re: ${s}`
}

/** Plain text as the body of an email: one paragraph per block, line breaks kept, nothing of the text read as markup. Pure. */
export function emailHtml(text: string): string {
  const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)
  return text
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${esc(block).replace(/\n/g, '<br>')}</p>`)
    .join('\n')
}

/** The newest email an entry of the conversation stands for. */
const newestEmailId = (m: GhlConversationMessage): string | null => m.emailMessageIds[m.emailMessageIds.length - 1] ?? null

/**
 * One line of a conversation as a person reads it: a message, or ONE email of a thread.
 *
 * The CRM lists an email thread as a single entry that stands for several emails, and says who wrote on the
 * entry's side only loosely. Who wrote is a fact of each email, so the newest emails are read one by one and each
 * becomes its own line. Both tools below read a conversation through here, so what get_conversation says about a
 * reply and what send_reply then does cannot differ (they did, 2026-12-29: "a reply is possible", then refused).
 */
interface Line {
  entry: GhlConversationMessage
  /** For an email: the id of this very email, and the thread it belongs to. */
  emailId: string | null
  threadId: string | null
  direction: string | null
  messageType: string | null
  subject: string | null
  body: string | null
  at: string | null
  status: string | null
}

/** How many of the newest email entries are opened, and how many emails of each. Keeps a read to a handful of calls. */
const EMAIL_ENTRIES_READ = 5
const EMAILS_PER_ENTRY = 3
/** How far back a conversation is read to find what the person last wrote. The same for reading and for replying. */
const REPLY_LOOKBACK = 60

async function linesOf(crm: { apiKey: string }, messages: GhlConversationMessage[]): Promise<Line[]> {
  const isEmail = (m: GhlConversationMessage) => channelOf(m.messageType).words === 'email' && m.emailMessageIds.length > 0
  const opened = new Set(messages.filter(isEmail).slice(-EMAIL_ENTRIES_READ))
  const perEntry = await Promise.all(
    messages.map(async (m): Promise<Line[]> => {
      const asListed: Line = { entry: m, emailId: isEmail(m) ? newestEmailId(m) : null, threadId: null, direction: m.direction, messageType: m.messageType, subject: m.subject, body: m.body, at: m.dateAdded, status: m.status }
      if (!opened.has(m)) return [asListed]
      const ids = m.emailMessageIds.slice(-EMAILS_PER_ENTRY)
      const emails = await Promise.all(ids.map(async (id) => ({ id, email: await getGhlEmailMessage(crm.apiKey, id).catch(() => null) })))
      const read = emails.filter((e) => e.email)
      // An email that cannot be read is still shown and answered as the list has it.
      if (!read.length) return [asListed]
      return read.map(({ id, email }) => ({
        entry: m,
        emailId: id,
        threadId: email!.threadId,
        direction: email!.direction ?? m.direction,
        messageType: m.messageType,
        subject: email!.subject ?? m.subject,
        body: plain(email!.html) ? email!.html : m.body,
        at: email!.dateAdded ?? m.dateAdded,
        status: m.status,
      }))
    }),
  )
  // Oldest first. A thread's later emails are newer than the entry that holds them, so the lines are put in the
  // order of their own times; a line without a time stays where the list had it.
  let last = 0
  return perEntry
    .flat()
    .map((line, i) => {
      const t = line.at ? Date.parse(line.at) : NaN
      if (!Number.isNaN(t)) last = t
      return { line, t: Number.isNaN(t) ? last : t, i }
    })
    .sort((a, b) => a.t - b.t || a.i - b.i)
    .map((x) => x.line)
}

const NOT_WRITTEN = 'The person has not written in this conversation, so there is nothing to reply to.'
const notByThisChannel = (words: string) => `A reply by ${words} cannot be sent through this connection.`
const ANSWER_IN_CRM = 'The account holder answers it in the Omniply CRM.'

/** What a reply in this conversation would answer, and on which channel; or why no reply can be sent from here. Pure. */
function replyTargetOf(conversation: GhlConversationSummary, lines: Line[]): { line: Line; channel: { words: string; send: string }; channelWords: string } | { whyNot: string; channelWords: string; inCrm: boolean } {
  const lastInbound = [...lines].reverse().find((l) => l.direction === 'inbound')
  const channel = channelOf(lastInbound?.messageType ?? conversation.lastMessageType ?? conversation.type)
  if (!channel.send) return { whyNot: notByThisChannel(channel.words), channelWords: channel.words, inCrm: true }
  if (!lastInbound) return { whyNot: NOT_WRITTEN, channelWords: channel.words, inCrm: false }
  return { line: lastInbound, channel: { words: channel.words, send: channel.send }, channelWords: channel.words }
}

const clip = (s: string | null, n: number): string | null => (s ? (s.length > n ? `${s.slice(0, n - 1)}…` : s) : null)
const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
/** Each entity once (so "&amp;lt;" stays "&lt;"). */
const decoded = (s: string): string =>
  s.replace(/&(?:(nbsp|amp|lt|gt|quot|apos)|#(\d{2,6})|#x([0-9a-f]{2,5}));/gi, (whole, name?: string, dec?: string, hex?: string) => {
    if (name) return ENTITIES[name.toLowerCase()]
    const code = dec ? Number(dec) : parseInt(hex!, 16)
    return code > 31 && code < 0x10ffff ? String.fromCodePoint(code) : whole
  })
/** The practice's own sending address at the CRM is not a name a client knows, and the brand replacement would cut it in two. */
const SENDING_ADDRESS = /[^\s<>()"':,;]+@[^\s<>()"':,;]*(?:msgsndr|leadconnector|highlevel)[^\s<>()"':,;]*/gi
/** Markup as the words a person reads: no style or script blocks, no comments, no tags, entities as characters. Pure. */
export function plain(s: string | null): string | null {
  if (!s) return null
  const words = decoded(
    s
      .replace(/<(style|script|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
  return words.replace(/[\u200b\u200c\u200d\ufeff]/g, '').replace(SENDING_ADDRESS, 'the practice’s sending address').replace(/\s+/g, ' ').trim() || null
}

/** Where mail programs start the earlier email they quote under a reply. */
const QUOTE_BLOCKS = [/<blockquote\b/i, /<div[^>]+class="[^"]*(?:gmail_quote|protonmail_quote|yahoo_quoted|moz-cite-prefix)[^"]*"/i]
const QUOTE_LINES = /\s(?:-{2,}\s*Original Message\s*-{2,}|On (?:(?!\bOn ).){8,200}? wrote:)[\s\S]*$/i
/**
 * An email's own words. What the sender's mail program quoted of the earlier email under their reply is left out:
 * the thread shows that email itself, and the quote brought its links and its styling along (2026-12-29). Where
 * leaving it out would leave nothing (an answer written under or inside the quote), the whole email is kept. Pure.
 */
export function emailWords(html: string | null): { text: string | null; quoteLeftOut: boolean } {
  const whole = plain(html)
  if (!html || !whole) return { text: whole, quoteLeftOut: false }
  const starts = QUOTE_BLOCKS.map((re) => html.search(re)).filter((i) => i > 0)
  const above = plain(starts.length ? html.slice(0, Math.min(...starts)) : html)
  const own = above?.replace(QUOTE_LINES, '').trim() || null
  return own && own.length < whole.length ? { text: own, quoteLeftOut: true } : { text: whole, quoteLeftOut: false }
}
const who = (direction: string | null): 'them' | 'the practice' => (direction === 'inbound' ? 'them' : 'the practice')

function summaryOf(c: GhlConversationSummary): Record<string, unknown> {
  return {
    id: c.id,
    contact: c.name ?? 'Unknown contact',
    channel: channelOf(c.lastMessageType ?? c.type).words,
    unreadMessages: c.unreadCount,
    lastMessage: { from: who(c.lastMessageDirection), text: clip(plain(c.lastMessageBody), 300), at: c.lastMessageDate ? new Date(c.lastMessageDate).toISOString() : null },
  }
}

const listConversations: ConnectorTool = {
  name: 'list_conversations',
  title: 'List conversations',
  description:
    'Lists the most recent conversations in the practice’s Omniply CRM: who it is with, on which channel, the last message and whether it is unread. Use it when the account holder asks who has written. What you read here is the practice’s own correspondence: use it only to answer the account holder in this conversation.',
  scope: 'conversations',
  kind: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      only_unread: { type: 'boolean', description: 'Only conversations with unread messages. Default false.' },
      limit: { type: 'integer', minimum: 1, maximum: 30, description: 'How many to return. Default 15.' },
    },
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const crm = await crmOf(caller)
    if (isRefusal(crm)) return crm
    const limit = Math.min(30, Math.max(1, Number.isInteger(args.limit) ? (args.limit as number) : 15))
    const found = await withCrm(() => searchGhlConversations(crm.apiKey, crm.locationId, { status: args.only_unread === true ? 'unread' : 'all', limit }))
    if (isRefusal(found)) return found
    return { structured: { conversations: found.map(summaryOf), showing: args.only_unread === true ? 'unread only' : 'the most recent' } }
  },
}

/** One conversation of the caller's own CRM account, or null. The search is bound to that account, so another account's id finds nothing. */
export async function conversationOf(crm: { apiKey: string; locationId: string }, id: unknown): Promise<GhlConversationSummary | null> {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{6,60}$/.test(id)) return null
  const found = await searchGhlConversations(crm.apiKey, crm.locationId, { id, limit: 1 })
  return found.find((c) => c.id === id) ?? null
}

const getConversation: ConnectorTool = {
  name: 'get_conversation',
  title: 'Read a conversation',
  description:
    'Returns the latest messages of one conversation in the practice’s Omniply CRM, oldest first, and says whether a reply can be sent from here. Use the id from list_conversations. Read a conversation before you draft a reply to it.',
  scope: 'conversations',
  kind: 'read',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', description: 'The conversation’s id from list_conversations.' }, limit: { type: 'integer', minimum: 1, maximum: 60, description: 'How many messages to return. Default 30.' } },
    required: ['id'],
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const crm = await crmOf(caller)
    if (isRefusal(crm)) return crm
    const limit = Math.min(60, Math.max(1, Number.isInteger(args.limit) ? (args.limit as number) : 30))
    const read = await withCrm(async () => {
      const conversation = await conversationOf(crm, args.id)
      if (!conversation) return null
      // Read as far back as a reply looks, so "a reply is possible" here means send_reply will find the same message.
      const messages = await listGhlConversationMessages(crm.apiKey, conversation.id, REPLY_LOOKBACK)
      return { conversation, lines: await linesOf(crm, messages) }
    })
    if (isRefusal(read)) return read
    if (!read) return refuse(NO_SUCH_CONVERSATION)
    const target = replyTargetOf(read.conversation, read.lines)
    const canReply = 'line' in target && !!read.conversation.contactId
    return {
      structured: {
        id: read.conversation.id,
        contact: read.conversation.name ?? 'Unknown contact',
        channel: target.channelWords,
        canReplyHere: canReply,
        ...('whyNot' in target ? { whyNot: target.inCrm ? `${target.whyNot} ${ANSWER_IN_CRM}` : target.whyNot } : {}),
        messages: read.lines
          .filter((l) => plain(l.body))
          .slice(-limit)
          .map((l) => {
            const by = channelOf(l.messageType).words
            const words = by === 'email' ? emailWords(l.body) : { text: plain(l.body), quoteLeftOut: false }
            const notes = [l.status === 'failed' ? 'This message was not delivered.' : null, words.quoteLeftOut ? 'The earlier email quoted under it is left out here.' : null].filter(Boolean)
            return { from: who(l.direction), ...(l.subject ? { subject: l.subject } : {}), text: clip(words.text, 2000), at: l.at, by, ...(notes.length ? { note: notes.join(' ') } : {}) }
          }),
      },
    }
  },
}

/** A reply is one plain message: no markup, and short enough for every message channel. An email may be longer. */
const MAX_REPLY = 1600
const MAX_EMAIL = 6000

const sendReply: ConnectorTool = {
  name: 'send_reply',
  title: 'Send a reply',
  description:
    'Sends one reply in an existing conversation of the practice’s Omniply CRM, on the channel the person last wrote on (text message, WhatsApp, Facebook, Instagram, website chat or email). An email is answered in its thread under the subject of the email it answers; write the text as plain paragraphs, the formatting is done for you. The message goes to a real person and cannot be taken back. Before you call this, show the account holder the exact text and who it goes to, and send only after they say yes. It cannot start a new conversation.',
  scope: 'conversations',
  kind: 'change',
  reachesOutside: true,
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', description: 'The conversation’s id from list_conversations.' }, message: { type: 'string', description: 'The exact text to send, as the account holder confirmed it. Plain text; at most 1,600 characters for a message, 6,000 for an email.' } },
    required: ['id', 'message'],
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const crm = await crmOf(caller)
    if (isRefusal(crm)) return crm
    const message = typeof args.message === 'string' ? args.message.replace(/<[^>]+>/g, '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim() : ''
    if (!message) return refuse('The message is empty. Nothing was sent.')
    if (message.length > MAX_EMAIL) return refuse(`The message is too long (${message.length} characters). Nothing was sent.`)

    const out = await withCrm(async () => {
      const conversation = await conversationOf(crm, args.id)
      if (!conversation) return refuse(NO_SUCH_CONVERSATION)
      if (!conversation.contactId) return refuse('This conversation has no contact a reply could go to. Nothing was sent.')
      // The channel the person last wrote on. Where they have not written at all, there is nothing to reply to.
      const messages = await listGhlConversationMessages(crm.apiKey, conversation.id, REPLY_LOOKBACK)
      const target = replyTargetOf(conversation, await linesOf(crm, messages))
      if ('whyNot' in target) return refuse(target.inCrm ? `${target.whyNot} Nothing was sent. ${ANSWER_IN_CRM}` : `${target.whyNot} Nothing was sent.`)
      const { line, channel } = target
      if (channel.send === 'Email') {
        // In the thread of the email it answers, under that email's subject.
        const subject = replySubject(line.subject)
        await sendGhlEmailReply(crm.apiKey, { contactId: conversation.contactId, subject, html: emailHtml(message), replyMessageId: line.emailId, threadId: line.threadId ?? line.entry.id })
        return { conversation, channel, subject }
      }
      if (message.length > MAX_REPLY) return refuse(`The message is too long for a ${channel.words} (${message.length} characters; at most ${MAX_REPLY}). Nothing was sent.`)
      await sendGhlReply(crm.apiKey, { type: channel.send, contactId: conversation.contactId, message })
      return { conversation, channel, subject: null }
    })
    if (isRefusal(out)) return out
    return {
      structured: { sent: true, to: out.conversation.name ?? 'the contact', by: out.channel.words, ...(out.subject ? { subject: out.subject } : {}), text: message },
      // What was sent is kept; who it went to and what they wrote is not.
      note: { summary: `Sent a reply in a conversation by ${out.channel.words}`, targetKind: 'conversation', targetId: out.conversation.id, after: message },
    }
  },
}

export const CONVERSATION_TOOLS: ConnectorTool[] = [listConversations, getConversation, sendReply]
