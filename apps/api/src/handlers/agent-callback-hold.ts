import type PgBoss from 'pg-boss'
import { logger } from '../lib/logger'
import { fireHeldCallbacks } from '../agent/actions'

export interface CallbackHoldJobData {
  conversationId: string
}

/**
 * The end of a callback hold (agent/callback-hold.ts): a callback filed on a phone number alone waited for a
 * name; if none arrived the front desk is notified now. When the name did arrive, that turn already notified and
 * there is nothing left to do here.
 */
export async function agentCallbackHoldHandler(jobs: PgBoss.Job<CallbackHoldJobData>[]): Promise<void> {
  for (const job of jobs) {
    const { conversationId } = job.data
    try {
      const fired = await fireHeldCallbacks(conversationId)
      logger.info({ conversationId, fired }, '[agent-callback-hold] hold ended')
    } catch (err) {
      logger.warn({ err, conversationId }, '[agent-callback-hold] failed — the finalizer will try again')
      throw err
    }
  }
}
