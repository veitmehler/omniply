/**
 * Client AI connector: the record of every action (.plans/client-ai-connector.implementation-plan.md, section 7).
 *
 * One row per use of a tool: who, from which chat tool, what, when. For a change, the text before and after, so
 * the client can see what their assistant did and we can answer for it. For a read, only that it happened.
 * Writing the record never stops the tool: a failed write is logged and the answer still goes out.
 */
import { prisma } from '@omniply/shared'
import { logger } from '../lib/logger'
import type { Caller } from './store'

export const KEEP_ACTIONS_DAYS = 180
const MAX_TEXT = 60_000

export interface ActionNote {
  /** One plain line for the client's own list. */
  summary?: string
  targetKind?: 'article' | 'newsletter' | 'conversation' | 'appointment' | 'post' | 'setting' | 'story'
  targetId?: string
  before?: string
  after?: string
}

export async function recordAction(input: { caller: Caller; tool: string; kind: 'read' | 'change'; ok: boolean; note?: ActionNote }): Promise<void> {
  const { caller, note } = input
  try {
    await prisma.connectorAction.create({
      data: {
        accountId: caller.accountId,
        userId: caller.userId,
        connectionId: caller.connectionId,
        clientName: caller.clientName.slice(0, 80),
        tool: input.tool,
        kind: input.kind,
        ok: input.ok,
        at: new Date(),
        summary: note?.summary?.slice(0, 300) ?? null,
        targetKind: note?.targetKind ?? null,
        targetId: note?.targetId ?? null,
        // A read keeps nothing of what was read, whatever a tool hands in.
        before: input.kind === 'change' ? (note?.before?.slice(0, MAX_TEXT) ?? null) : null,
        after: input.kind === 'change' ? (note?.after?.slice(0, MAX_TEXT) ?? null) : null,
      },
    })
  } catch (err) {
    logger.error({ err, tool: input.tool, connectionId: caller.connectionId }, '[connector] an action could not be recorded')
  }
}

export interface ActionLine {
  id: string
  at: string
  tool: string
  kind: 'read' | 'change'
  ok: boolean
  from: string
  summary: string | null
  hasBeforeAfter: boolean
}

/** The account's latest actions, newest first, for Settings. */
export async function recentActions(accountId: string, limit = 30): Promise<ActionLine[]> {
  const rows = await prisma.connectorAction.findMany({
    where: { accountId },
    orderBy: { at: 'desc' },
    take: Math.min(100, Math.max(1, limit)),
    select: { id: true, at: true, tool: true, kind: true, ok: true, clientName: true, summary: true, before: true, after: true },
  })
  return rows.map((r) => ({ id: r.id, at: r.at.toISOString(), tool: r.tool, kind: r.kind === 'change' ? 'change' : 'read', ok: r.ok, from: r.clientName, summary: r.summary, hasBeforeAfter: r.before !== null || r.after !== null }))
}
