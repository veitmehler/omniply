/**
 * Outline steps 1 and 4, 2026-12-01 (Veit, after the Gemini read of the first production articles): one question
 * per heading. The structure budget tells the outline to merge overlapping sections, and the merged sections
 * came out with two questions joined in one heading ("Why Does Muscle Fade After Forty, and Does Lifting Lighter
 * Really Help?"), on every main heading of one article.
 *
 * Appends one line to the user prompt of the stored rows for steps 1 and 4 (default vertical). The rows hold the
 * structure budget only in the database, so this script carries the line itself. A row without the structure
 * budget is reported and left as it is. Idempotent.
 *
 * NOT run automatically. By hand, once per environment:
 *   cd packages/db && set -a; . ../../.env; set +a
 *   npx tsx scripts/apply-one-question-headings-2026-12-01.ts            # dry run
 *   npx tsx scripts/apply-one-question-headings-2026-12-01.ts --apply    # write
 */
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
const APPLY = process.argv.includes('--apply')
const LINE =
  '- A heading asks ONE question. When sections are merged, the merged section takes as its heading the one question it mainly answers, and the other question is answered inside it. Never join two questions in one heading with "and".'

async function main() {
  console.log(APPLY ? '⚠️  APPLY mode: prompt text will be written.' : 'ℹ️  Dry run. Pass --apply to write.')
  for (const stepNumber of [1, 4]) {
    const row = await prisma.promptTemplate.findUnique({ where: { stepNumber_vertical: { stepNumber, vertical: 'default' } }, select: { id: true, stepName: true, userPrompt: true } })
    if (!row) { console.log(`  ✗ step ${stepNumber}: no default row`); continue }
    if (row.userPrompt.includes(LINE)) { console.log(`  = step ${stepNumber} (${row.stepName}): already has the line`); continue }
    if (!/STRUCTURE BUDGET/.test(row.userPrompt)) { console.log(`  ✗ step ${stepNumber} (${row.stepName}): no structure budget in this row, left as it is`); continue }
    const next = `${row.userPrompt.replace(/\s+$/, '')}\n${LINE}`
    console.log(`  ⤳ step ${stepNumber} (${row.stepName}): user ${row.userPrompt.length} → ${next.length}`)
    if (APPLY) await prisma.promptTemplate.update({ where: { id: row.id }, data: { userPrompt: next } })
  }
}

main().catch((e) => { console.error(e); process.exit(1) }).finally(() => prisma.$disconnect())
