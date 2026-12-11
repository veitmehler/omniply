import type PgBoss from 'pg-boss'
import { prisma } from '@omniply/shared'
import { logger } from '../lib/logger'

/**
 * Chat-agent transcript retention (chat-agent plan, decision D): delete
 * conversations older than 180 days. Messages cascade via FK. Daily cron.
 * Also our booking records, 180 days after the appointment date.
 */
const RETENTION_DAYS = 180

export async function agentRetentionCleanupHandler(_jobs: PgBoss.Job<object>[]): Promise<void> {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000)
  const result = await prisma.agentConversation.deleteMany({
    where: { createdAt: { lt: cutoff } },
  })
  if (result.count > 0) {
    logger.info({ deleted: result.count, cutoff }, '[agent-retention] expired conversations deleted')
  }
  // Our own record of a booking (name, phone, time; the reference an agent holds) goes 180 days after the
  // appointment date (Veit, 2026-12-11; privacy policy, "Bookings made by AI agents on your behalf"). The
  // appointment and the contact in the practice's own system are the practice's records and are not touched.
  const bookings = await prisma.agentAppointment.deleteMany({ where: { startTime: { lt: cutoff } } })
  if (bookings.count > 0) {
    logger.info({ deleted: bookings.count, cutoff }, '[agent-retention] booking records past 180 days after the appointment deleted')
  }
}
