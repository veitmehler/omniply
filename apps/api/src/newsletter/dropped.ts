/**
 * Why a section of a newsletter is missing.
 *
 * Every section but the feature article is optional: when its step fails, the newsletter is still written and
 * goes to review without it. Until now the reason was only a line in the worker's log, which every deploy
 * replaces. Whealth's newsletter of 2026-11-21 lost its second article that way and the cause could not be
 * established afterwards (2026-12-15). Each dropped section now leaves a row on the admin Errors page.
 *
 * No email is sent for these and the account owner sees nothing new: the row is for us.
 */
import type { Prisma } from '@prisma/client'
import { prisma } from '@omniply/shared'
import { logger } from '../lib/logger'

export interface DroppedSection {
  /** The section as the completeness check names it: secondaryArticle, teasers, tips, facts, trivia, joke, subjectLine, previewText, recipe, recipe2. */
  section: string
  reason: string
}

export const SECTION_DROPPED = 'newsletter_section_dropped'

/** A failure as one readable line. Pure. */
export function dropReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const line = raw.replace(/\s+/g, ' ').trim()
  return (line || 'no reason given').slice(0, 300)
}

/** Add a dropped section to the list a generation run keeps. */
export function noteDropped(dropped: DroppedSection[] | undefined, section: string, err: unknown): void {
  dropped?.push({ section, reason: dropReason(err) })
}

/** One Errors-page row per dropped section. Never throws: a failed write must not fail the newsletter. */
export async function recordDroppedSections(input: {
  userId: string
  newsletterId: string
  topicId: string
  dropped: DroppedSection[]
}): Promise<void> {
  for (const d of input.dropped) {
    await prisma.errorLog
      .create({
        data: {
          userId: input.userId,
          errorType: SECTION_DROPPED,
          errorMessage: `${d.section}: ${d.reason}`,
          context: { newsletterId: input.newsletterId, topicId: input.topicId, section: d.section } as Prisma.InputJsonValue,
        },
      })
      .catch((err) => logger.error({ err, section: d.section }, '[newsletter/dropped] could not record a dropped section'))
  }
}
