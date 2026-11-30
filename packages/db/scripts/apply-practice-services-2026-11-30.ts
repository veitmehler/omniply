/**
 * Article writer, 2026-11-30: the writer is given what the practice offers (its own service notes, prices removed
 * in code) and told to state nothing about services beyond it.
 *
 * Standard path: inserts the "What your practice offers" block into the stored step-9 writer rows (every vertical)
 * right after "About you and your practice", by exact insertion. The rest of each row is kept. A row without the
 * anchor is reported and left untouched. Idempotent.
 * Author-voice path: run apply-author-voice-2026-11-26.ts --apply as well (it carries the same block and the rule).
 *
 * NOT run automatically. By hand, once per environment, AFTER the code that knows {{practice_services}} is deployed:
 *   cd packages/db && set -a; . ../../.env; set +a
 *   npx tsx scripts/apply-practice-services-2026-11-30.ts            # dry run
 *   npx tsx scripts/apply-practice-services-2026-11-30.ts --apply    # write
 */
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
const APPLY = process.argv.includes('--apply')
const ANCHOR = '## About you and your practice\n{{business_description}}\n{{who}}\n'
const BLOCK =
  '\n## What your practice offers\nEverything on record about your services: what exists, who gives it, how long it takes, when it runs, who it is not for. It holds no prices, and the article names none. Which services exist, what one includes, how long it takes and how a visit runs come only from this section and the one above: where they do not say it, you do not say it, and you invent no session length, format or schedule.\n{{practice_services}}\n'

async function main() {
  console.log(APPLY ? '⚠️  APPLY mode: prompt text will be written.' : 'ℹ️  Dry run. Pass --apply to write.')
  const rows = await prisma.promptTemplate.findMany({ where: { stepNumber: 9 }, select: { id: true, key: true, vertical: true, userPrompt: true } })
  for (const row of rows) {
    const user = row.userPrompt ?? ''
    const name = `${row.key ?? 'step 9'} (${row.vertical})`
    if (user.includes('{{practice_services}}')) { console.log(`  = ${name}: already has the block`); continue }
    if (!user.includes(ANCHOR)) { console.log(`  ✗ ${name}: anchor not found, left as it is`); continue }
    console.log(`  ⤳ ${name}: block inserted (${user.length} → ${user.length + BLOCK.length} chars)`)
    if (APPLY) await prisma.promptTemplate.update({ where: { id: row.id }, data: { userPrompt: user.replace(ANCHOR, ANCHOR + BLOCK) } })
  }
}

main().catch((e) => { console.error(e); process.exit(1) }).finally(() => prisma.$disconnect())
