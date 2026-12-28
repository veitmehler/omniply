/**
 * Client AI connector: the daily allowance (.plans/client-ai-connector.implementation-plan.md, section 7).
 *
 * Reading and editing by hand cost us nothing: the client's chat tool pays for its own thinking. A few tools make
 * OUR writer or checker work (regenerating a newsletter section, "fix this point"). Those are counted per account
 * and day, so an assistant in a loop cannot run up a bill. The day is the UTC day.
 *
 * NOT IN USE since 2026-12-28: Veit ruled that the connector offers no tool that makes our writer work (an
 * assistant edits the flagged words with the client instead). Kept for the day a paid tool is offered again.
 */
import { prisma } from '@omniply/shared'

export function dailyAllowance(): number {
  const n = Number(process.env.CONNECTOR_DAILY_PAID_ACTIONS ?? 20)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 20
}

const dayOf = (now: Date): string => now.toISOString().slice(0, 10)

/**
 * Take one from today's allowance. False when it is used up, and then nothing is taken. Done in one statement, so
 * two calls arriving together cannot both take the last one.
 */
export async function takeFromAllowance(accountId: string, now: Date = new Date()): Promise<boolean> {
  const limit = dailyAllowance()
  if (limit === 0) return false
  const rows = await prisma.$queryRaw<Array<{ used: number }>>`
    INSERT INTO "connector_allowances" ("accountId", "day", "used") VALUES (${accountId}, ${dayOf(now)}, 1)
    ON CONFLICT ("accountId", "day") DO UPDATE SET "used" = "connector_allowances"."used" + 1
      WHERE "connector_allowances"."used" < ${limit}
    RETURNING "used"`
  return rows.length > 0
}

/** Give one back: the paid work did not happen after all. */
export async function returnToAllowance(accountId: string, now: Date = new Date()): Promise<void> {
  await prisma.connectorAllowance.updateMany({ where: { accountId, day: dayOf(now), used: { gt: 0 } }, data: { used: { decrement: 1 } } })
}

export async function allowanceToday(accountId: string, now: Date = new Date()): Promise<{ used: number; limit: number }> {
  const row = await prisma.connectorAllowance.findUnique({ where: { accountId_day: { accountId, day: dayOf(now) } }, select: { used: true } })
  return { used: row?.used ?? 0, limit: dailyAllowance() }
}
