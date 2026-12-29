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

const clip = (s: string | null, n: number): string | null => (s ? (s.length > n ? `${s.slice(0, n - 1)}…` : s) : null)
const plain = (s: string | null): string | null => (s ? s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || null : null)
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
      const messages = await listGhlConversationMessages(crm.apiKey, conversation.id, limit)
      // An email's own words and subject are kept apart from the list: the newest few are read one by one.
      const emails = messages.filter((m) => channelOf(m.messageType).words === 'email' && newestEmailId(m)).slice(-5)
      await Promise.all(
        emails.map(async (m) => {
          const email = await getGhlEmailMessage(crm.apiKey, newestEmailId(m)!).catch(() => null)
          if (email?.subject) m.subject = email.subject
          if (email?.html && !plain(m.body)) m.body = email.html
        }),
      )
      return { conversation, messages }
    })
    if (isRefusal(read)) return read
    if (!read) return refuse(NO_SUCH_CONVERSATION)
    const lastInbound = [...read.messages].reverse().find((m) => m.direction === 'inbound')
    const channel = channelOf(lastInbound?.messageType ?? read.conversation.lastMessageType ?? read.conversation.type)
    return {
      structured: {
        id: read.conversation.id,
        contact: read.conversation.name ?? 'Unknown contact',
        channel: channel.words,
        canReplyHere: !!channel.send && !!read.conversation.contactId,
        ...(channel.send ? {} : { whyNot: `A reply by ${channel.words} cannot be sent through this connection. The account holder answers it in the Omniply CRM.` }),
        messages: read.messages
          .filter((m) => plain(m.body))
          .map((m) => ({ from: who(m.direction), ...(m.subject ? { subject: m.subject } : {}), text: clip(plain(m.body), 2000), at: m.dateAdded, by: channelOf(m.messageType).words, ...(m.status === 'failed' ? { note: 'This message was not delivered.' } : {}) })),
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
      const messages = await listGhlConversationMessages(crm.apiKey, conversation.id, 30)
      const lastInbound = [...messages].reverse().find((m) => m.direction === 'inbound')
      if (!lastInbound) return refuse('The person has not written in this conversation, so there is nothing to reply to. Nothing was sent.')
      const channel = channelOf(lastInbound.messageType ?? conversation.lastMessageType ?? conversation.type)
      if (!channel.send) return refuse(`A reply by ${channel.words} cannot be sent through this connection. Nothing was sent. The account holder answers it in the Omniply CRM.`)
      if (channel.send === 'Email') {
        // In the thread of the email it answers, under that email's subject.
        const answered = newestEmailId(lastInbound)
        const email = answered ? await getGhlEmailMessage(crm.apiKey, answered).catch(() => null) : null
        const subject = replySubject(email?.subject ?? lastInbound.subject)
        await sendGhlEmailReply(crm.apiKey, { contactId: conversation.contactId, subject, html: emailHtml(message), replyMessageId: answered, threadId: email?.threadId ?? lastInbound.id })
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
