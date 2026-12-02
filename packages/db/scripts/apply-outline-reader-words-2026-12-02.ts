/**
 * Outline, 2026-12-02 (Veit, after the Gemini read of the second production versions).
 *
 * The how-to framework asked every step for "something observable that shows it worked". The outline planned an
 * "Observable check to confirm completion" for each step, one article got the heading "What Observable Steps
 * Down-regulate Your Nervous System?", and the writer closed three steps on a check in three different wordings.
 * The writer is allowed one such check in an article.
 *
 *   1. outline_frameworks: the sentence is replaced in every framework body that holds it. One step says how the
 *      reader can tell it worked; the others end where the instruction ends.
 *   2. prompt steps 1 and 4 (default vertical): one line is appended. Headings are written in the reader's
 *      everyday words, never in the outline's planning words.
 *
 * Idempotent. A row without the sentence or the structure budget is reported and left as it is.
 *
 * NOT run automatically. By hand, once per environment:
 *   cd packages/db && set -a; . ../../.env; set +a
 *   npx tsx scripts/apply-outline-reader-words-2026-12-02.ts            # dry run
 *   npx tsx scripts/apply-outline-reader-words-2026-12-02.ts --apply    # write
 */
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
const APPLY = process.argv.includes('--apply')

const OLD = "- The steps are real, in order, each beginning with an action and each with something observable that shows it worked."
const NEW = '- The steps are real, in order, each beginning with an action. One step, the one where the reader most needs it, says how they can tell it worked; the others end where the instruction ends.'
const LINE =
  '- Headings are written in the reader\'s everyday words. Planning words such as "observable", "stage", "checkpoint" or "completion check" belong to this outline\'s notes and never appear in a heading.'

async function main() {
  console.log(APPLY ? '⚠️  APPLY mode: text will be written.' : 'ℹ️  Dry run. Pass --apply to write.')
  const frameworks = await prisma.outlineFramework.findMany({ select: { id: true, number: true, label: true, body: true } })
  for (const f of frameworks) {
    if (f.body.includes(NEW)) { console.log(`  = framework ${f.number} (${f.label}): already changed`); continue }
    if (!f.body.includes(OLD)) continue
    console.log(`  ⤳ framework ${f.number} (${f.label}): one check, not one per step`)
    if (APPLY) await prisma.outlineFramework.update({ where: { id: f.id }, data: { body: f.body.replace(OLD, NEW) } })
  }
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
