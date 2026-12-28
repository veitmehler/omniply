/**
 * Client AI connector: the seats of an account. Content belongs to the seat that made it, and every seat of the
 * account sees it, so the tools look for content under any of the account's seats and under nobody else's.
 */
import { prisma } from '@omniply/shared'

export async function memberIds(accountId: string): Promise<string[]> {
  return (await prisma.user.findMany({ where: { accountId }, select: { id: true } })).map((u) => u.id)
}
