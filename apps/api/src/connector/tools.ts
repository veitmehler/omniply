/**
 * Client AI connector: the tools (.plans/client-ai-connector.implementation-plan.md, section 4).
 *
 * Every tool is either a read or a change and says so, names the permission it needs, and runs as the seat that
 * made the connection, inside that seat's account only. A chat tool is shown only the tools its connection may
 * use.
 *
 * Here: who is connected and the list of content. The tools that read and change one article or newsletter are in
 * content-tools.ts, the CRM tools in the crm-*.ts files, and the settings tools in settings-tools.ts.
 */
import { prisma } from '@omniply/shared'
import type { Caller } from './store'
import { SCOPE_LABELS, type Scope } from './scopes'
import type { ActionNote } from './actions'
import { memberIds } from './members'
import { sendSettingsFor, sendsLine } from './send-time'
import { CONTENT_TOOLS, articleState, newsletterState } from './content-tools'
import { CONVERSATION_TOOLS } from './crm-conversations'
import { CALENDAR_TOOLS } from './crm-calendars'
import { SOCIAL_TOOLS } from './crm-social'
import { SETTINGS_TOOLS } from './settings-tools'

export interface ToolResult {
  /** What the assistant reads. Also sent as text, for chat tools that take text only. */
  structured: Record<string, unknown>
  /** The tool ran but could not do what was asked (not a protocol fault). */
  isError?: boolean
  /** For the record of actions: what was done, and for a change the text before and after. */
  note?: ActionNote
}

export interface ConnectorTool {
  name: string
  title: string
  description: string
  /** The permission the connection needs; null = every connection may call it. */
  scope: Scope | null
  kind: 'read' | 'change'
  /** The tool reaches a person outside the account (a message that is sent). Chat tools weigh this when they ask the client first. */
  reachesOutside?: boolean
  inputSchema: Record<string, unknown>
  run: (caller: Caller, args: Record<string, unknown>) => Promise<ToolResult>
}

const NO_ARGS = { type: 'object', properties: {}, additionalProperties: false }

const whoAmI: ConnectorTool = {
  name: 'whoami',
  title: 'Who is connected',
  description: 'Shows which Omniply account this connection belongs to, who connected it, and what it is allowed to do. Use it first to confirm the connection works.',
  scope: null,
  kind: 'read',
  inputSchema: NO_ARGS,
  run: async (caller) => {
    const [account, user] = await Promise.all([
      prisma.account.findUnique({ where: { id: caller.accountId }, select: { name: true } }),
      prisma.user.findUnique({ where: { id: caller.userId }, select: { name: true, email: true } }),
    ])
    return {
      structured: {
        account: account?.name ?? 'Your Omniply account',
        connectedBy: user?.name || user?.email || 'a seat of this account',
        connectedFrom: caller.clientName,
        allowed: caller.scopes.map((s) => SCOPE_LABELS[s].title),
        note: 'Approving, publishing or sending an article or a newsletter always needs the account holder’s own sign-off on an Omniply page. A new practice phone, a new booking link and turning the AI receptionist’s replies up need that sign-off too. A reply, an appointment, a social post and the other settings changes take effect at once: ask the account holder for a yes first.',
      },
    }
  },
}

const listContent: ConnectorTool = {
  name: 'list_content',
  title: 'List articles and newsletters',
  description:
    'Lists this account’s recent articles and newsletters with their state (for example: waiting for your review, approved and scheduled, sent, published). Use it to see what is waiting for the account holder’s review, and to get the id that get_article and get_newsletter need. Returns titles, dates and states only; it does not return the texts.',
  scope: 'content:read',
  kind: 'read',
  inputSchema: {
    type: 'object',
    properties: { limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many of each to return. Default 20.' } },
    additionalProperties: false,
  },
  run: async (caller, args) => {
    const limit = Math.min(50, Math.max(1, Number.isInteger(args.limit) ? (args.limit as number) : 20))
    const users = await memberIds(caller.accountId)
    const settings = await sendSettingsFor(caller.userId)
    const [newsletters, articles] = await Promise.all([
      prisma.newsletter.findMany({
        where: { userId: { in: users } },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: { id: true, status: true, subjectLine: true, scheduledFor: true, sentAt: true, topic: { select: { topic: true, date: true } } },
      }),
      prisma.articleJob.findMany({
        where: { userId: { in: users } },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: { id: true, status: true, createdAt: true, topic: { select: { topic: true } }, sitePage: { select: { title: true } } },
      }),
    ])
    return {
      structured: {
        newsletters: newsletters.map((n) => ({
          id: n.id,
          topic: n.topic.topic,
          subjectLine: n.subjectLine ?? null,
          issueDate: n.topic.date.toISOString().slice(0, 10),
          state: newsletterState(n.status),
          // When it goes out, in words: an issue in review has no fixed time yet, but a planned one (send-time.ts).
          sends: sendsLine({ status: n.status, scheduledFor: n.scheduledFor, sentAt: n.sentAt, issueDate: n.topic.date }, settings),
        })),
        articles: articles.map((a) => ({
          id: a.id,
          title: a.sitePage?.title ?? a.topic.topic,
          state: articleState(String(a.status)),
          startedOn: a.createdAt.toISOString().slice(0, 10),
        })),
      },
    }
  },
}

export const TOOLS: ConnectorTool[] = [whoAmI, listContent, ...CONTENT_TOOLS, ...CONVERSATION_TOOLS, ...CALENDAR_TOOLS, ...SOCIAL_TOOLS, ...SETTINGS_TOOLS]

/** The tools a connection may use: those that need no permission, and those whose permission it holds. */
export function toolsFor(scopes: Scope[]): ConnectorTool[] {
  return TOOLS.filter((t) => t.scope === null || scopes.includes(t.scope))
}

/** A tool as a chat tool is told about it. Marked as a read or a change, which several chat tools require. */
export function describeTool(t: ConnectorTool): Record<string, unknown> {
  const read = t.kind === 'read'
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: { title: t.title, readOnlyHint: read, destructiveHint: false, idempotentHint: read, openWorldHint: !!t.reachesOutside },
    // One chat tool reads the sign-in a tool needs from here.
    _meta: { securitySchemes: [{ type: 'oauth2', scopes: t.scope ? [t.scope] : [] }] },
  }
}
