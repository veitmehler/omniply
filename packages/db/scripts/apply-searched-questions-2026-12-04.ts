/**
 * Step 6 (the questions an article answers), 2026-12-04, after Veit's Gemini read of the fourth production
 * versions. The selection took eight questions whatever they were about: "What are the symptoms of autonomic
 * nervous system disorder?" for an article on off-season training, melatonin questions for an article on
 * winding down. The writer answered each, and the article grew a list of bladder and bowel symptoms.
 *
 * Writes the user prompt of step 6 (vertical 'default') from prisma/article-writer-prompts.ts: a question
 * belongs only when it is about the article's own subject, fewer than eight is fine, and the list is padded
 * to four at most, not six. A row that does not hold the earlier wording is reported and left as it is.
 * The azavea row is not touched (it derives its own rules). Idempotent.
 *
 * NOT run automatically. By hand, once per environment:
 *   cd packages/db && set -a; . ../../.env; set +a
 *   npx tsx scripts/apply-searched-questions-2026-12-04.ts            # dry run
 *   npx tsx scripts/apply-searched-questions-2026-12-04.ts --apply    # write
 */
import { PrismaClient } from '@prisma/client'
import { FAQ_USER_PROMPT } from '../prisma/article-writer-prompts'

const prisma = new PrismaClient()
const APPLY = process.argv.includes('--apply')
const EARLIER = 'select the 8 that the article should answer'
const NOW = "A question belongs only when it is about this article's own subject"

async function main() {
  console.log(APPLY ? '⚠️  APPLY mode: prompt text will be written.' : 'ℹ️  Dry run. Pass --apply to write.')
  const row = await prisma.promptTemplate.findUnique({ where: { stepNumber_vertical: { stepNumber: 6, vertical: 'default' } }, select: { id: true, stepName: true, userPrompt: true } })
  if (!row) return console.log('  ✗ step 6: no default row')
  if (row.userPrompt.includes(NOW)) return console.log(`  = step 6 (${row.stepName}): already has the new selection rule`)
  if (!row.userPrompt.includes(EARLIER)) return console.log(`  ✗ step 6 (${row.stepName}): the row does not hold the earlier wording, left as it is`)
  console.log(`  ⤳ step 6 (${row.stepName}): user ${row.userPrompt.length} → ${FAQ_USER_PROMPT.length}`)
  if (APPLY) await prisma.promptTemplate.update({ where: { id: row.id }, data: { userPrompt: FAQ_USER_PROMPT } })
}

main().catch((e) => { console.error(e); process.exit(1) }).finally(() => prisma.$disconnect())
