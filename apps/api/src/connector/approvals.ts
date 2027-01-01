/**
 * Client AI connector: sign-off requests (.plans/client-ai-connector.implementation-plan.md, section 6).
 *
 * An assistant can never approve, publish or send. It can ask: that makes a request and a link. Behind the link is
 * our own page, which approves only for a seat of the same account who is signed in there. A link alone does
 * nothing, so an assistant that can open web pages cannot sign off by itself.
 *
 * A request works once and for 24 hours, and a newer request for the same piece ends the older ones. Only a
 * fingerprint of the link is stored.
 */
import type { Prisma } from '@prisma/client'
import { prisma } from '@omniply/shared'
import type { Caller } from './store'
import { connectorBase } from './config'
import { newSecret, sha256 } from './secrets'

export const APPROVAL_HOURS = 24
export const KEEP_APPROVALS_DAYS = 30

/** A piece of content, or a change to the account's settings (practice-settings.ts). */
export type ApprovalKind = 'article' | 'newsletter' | 'setting'
const KINDS: readonly string[] = ['article', 'newsletter', 'setting']

export const approvalLink = (token: string): string => `${connectorBase()}/approve/${token}`
const TOKEN = /^omp_[A-Za-z0-9_-]{20,80}$/

/**
 * A new sign-off request for one piece, or for a change to the settings (then `payload` is the change that was
 * asked for, and the page applies exactly that). Returns the secret that goes into the link.
 */
export async function newApproval(caller: Caller, kind: ApprovalKind, targetId: string, now: Date = new Date(), payload?: Record<string, unknown>): Promise<string> {
  // Only the newest link for a piece works.
  await prisma.connectorApproval.updateMany({ where: { accountId: caller.accountId, targetKind: kind, targetId, usedAt: null, expiresAt: { gt: now } }, data: { expiresAt: now } })
  const token = newSecret('omp')
  await prisma.connectorApproval.create({
    data: {
      tokenHash: sha256(token),
      accountId: caller.accountId,
      userId: caller.userId,
      connectionId: caller.connectionId,
      clientName: caller.clientName.slice(0, 80),
      targetKind: kind,
      targetId,
      ...(payload ? { payload: payload as Prisma.InputJsonValue } : {}),
      createdAt: now,
      expiresAt: new Date(now.getTime() + APPROVAL_HOURS * 3_600_000),
    },
  })
  return token
}

export interface Approval {
  tokenHash: string
  accountId: string
  userId: string
  connectionId: string
  clientName: string
  kind: ApprovalKind
  targetId: string
  /** For a setting: the change that was asked for. */
  payload: Record<string, unknown> | null
  createdAt: Date
  /** Why it can no longer be used; null while it can. */
  closed: 'used' | 'expired' | null
}

/** The request behind a link, whatever its state. Null for a link that is not one of ours. */
export async function approvalFor(token: string | undefined, now: Date = new Date()): Promise<Approval | null> {
  if (!token || !TOKEN.test(token)) return null
  const row = await prisma.connectorApproval.findUnique({ where: { tokenHash: sha256(token) } })
  if (!row || !KINDS.includes(row.targetKind)) return null
  const payload = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload) ? (row.payload as Record<string, unknown>) : null
  // A request for a settings change is nothing without the change itself.
  if (row.targetKind === 'setting' && !payload) return null
  return {
    tokenHash: row.tokenHash,
    accountId: row.accountId,
    userId: row.userId,
    connectionId: row.connectionId,
    clientName: row.clientName,
    kind: row.targetKind as ApprovalKind,
    targetId: row.targetId,
    payload,
    createdAt: row.createdAt,
    closed: row.usedAt ? 'used' : row.expiresAt <= now ? 'expired' : null,
  }
}

/** Take the request for this sign-off. False where someone was faster or it has run out: it is taken only once. */
export async function takeApproval(tokenHash: string, userId: string, now: Date = new Date()): Promise<boolean> {
  const out = await prisma.connectorApproval.updateMany({ where: { tokenHash, usedAt: null, expiresAt: { gt: now } }, data: { usedAt: now, usedByUserId: userId } })
  return out.count === 1
}

/** The approval itself did not go through: the request can be used again. */
export async function reopenApproval(tokenHash: string): Promise<void> {
  await prisma.connectorApproval.updateMany({ where: { tokenHash }, data: { usedAt: null, usedByUserId: null } })
}

export async function clearOldApprovals(now: Date = new Date()): Promise<number> {
  const out = await prisma.connectorApproval.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - KEEP_APPROVALS_DAYS * 86_400_000) } } })
  return out.count
}
