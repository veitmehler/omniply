/**
 * A record of every time an owner confirms as correct what the check objected to (Veit, 2026-12-17: "3. yes").
 *
 * The check is a net, not a judge: it sometimes objects to something true about the practice. The owner can then
 * say so, and the piece goes out as written. Each time leaves one row on the admin Errors page with the exact
 * words and the check's reason, so that we can see where the check is wrong and where owners wave through
 * something it had right. The row is written as resolved: it is a record, not an open error.
 *
 * No email is sent and the account owner sees nothing new: the row is for us.
 */
import type { Prisma } from '@prisma/client'
import { prisma } from '@omniply/shared'
import { logger } from '../lib/logger'
import { errorsInWords, type CheckError } from './piece-check'

export const CHECK_CONFIRMED = 'newsletter_check_confirmed'

/** One Errors-page row for a confirmed piece. Never throws: a failed write must not undo the confirmation. */
export async function recordConfirmedCheck(input: {
  userId: string
  newsletterId: string
  topicId: string | null
  section: string
  label: string
  errors: CheckError[]
}): Promise<void> {
  await prisma.errorLog
    .create({
      data: {
        userId: input.userId,
        errorType: CHECK_CONFIRMED,
        errorMessage: `${input.label}: the owner confirmed as correct what the check objected to: ${errorsInWords(input.errors)}`.slice(0, 3000),
        context: { newsletterId: input.newsletterId, topicId: input.topicId, section: input.section, errors: input.errors } as unknown as Prisma.InputJsonValue,
        resolved: true,
      },
    })
    .catch((err) => logger.error({ err, section: input.section }, '[newsletter/confirmed] could not record a confirmed check'))
}
