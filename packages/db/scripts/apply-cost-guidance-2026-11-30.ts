/**
 * Standard article writer, 2026-11-30 (Veit, after bench 8): the cost rule of the voice writer, for the standard
 * writer too. Cost keywords stay ("these are buying keywords"), the writer gives guidance: one real answer on what
 * the cost depends on, never a heading, never a figure. The old line told the writer to invite the reader to
 * "ask the practice directly", and the articles printed exactly that.
 *
 * Replaces two exact lines in the stored step-9 writer rows (every clinic vertical; the azavea row is skipped): the price rule in the system prompt
 * and the instruction under the readers' questions in the user prompt. The rest of each row is kept. A row without
 * a line is reported and left as it is. Idempotent.
 *
 * NOT run automatically. By hand, once per environment:
 *   cd packages/db && set -a; . ../../.env; set +a
 *   npx tsx scripts/apply-cost-guidance-2026-11-30.ts            # dry run
 *   npx tsx scripts/apply-cost-guidance-2026-11-30.ts --apply    # write
 */
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
const APPLY = process.argv.includes('--apply')

const OLD_RULE = '- No prices in the article. A question about cost is answered with what drives the cost and an invitation to ask the practice directly; a printed price goes stale and a stale price is a false claim.'
const NEW_RULE =
  '- No prices in the article, ever: no figure, no price range, no package, membership, discount or "from" amount, for your practice or for anyone else\'s. Where a reader\'s question about cost belongs in the article, it gets one real answer of two or three sentences: the concrete things the cost of this kind of care depends on, and that your team will tell them what applies to them. Cost is answered once in the article and never appears in a heading.'
const OLD_FAQ = 'Answer these inside the article where each belongs. Never present them as a list of questions people ask.'
const NEW_FAQ = `${OLD_FAQ} A question about what something costs gets no heading of its own and shares none: it is answered once, in two or three sentences, inside the section where it fits.`

async function main() {
  console.log(APPLY ? '⚠️  APPLY mode: prompt text will be written.' : 'ℹ️  Dry run. Pass --apply to write.')
  const rows = await prisma.promptTemplate.findMany({ where: { stepNumber: 9 }, select: { id: true, key: true, vertical: true, systemPrompt: true, userPrompt: true } })
  for (const row of rows) {
    const name = `${row.key ?? 'step 9'} (${row.vertical})`
    // Azavea's own articles are written for practice owners, not patients: the wording about care does not fit them.
    if (row.vertical === 'azavea') { console.log(`  – ${name}: skipped (not a clinic writer)`); continue }
    let system = row.systemPrompt ?? ''
    let user = row.userPrompt ?? ''
    const notes: string[] = []
    if (system.includes(NEW_RULE)) notes.push('rule: already new')
    else if (system.includes(OLD_RULE)) { system = system.replace(OLD_RULE, NEW_RULE); notes.push('rule: replaced') }
    else notes.push('rule: old line not found, left as it is')
    if (user.includes(NEW_FAQ)) notes.push('questions: already new')
    else if (user.includes(OLD_FAQ)) { user = user.replace(OLD_FAQ, NEW_FAQ); notes.push('questions: extended') }
    else notes.push('questions: line not found, left as it is')
    const changed = system !== (row.systemPrompt ?? '') || user !== (row.userPrompt ?? '')
    console.log(`  ${changed ? '⤳' : '='} ${name}: ${notes.join('; ')}`)
    if (APPLY && changed) await prisma.promptTemplate.update({ where: { id: row.id }, data: { systemPrompt: system, userPrompt: user } })
  }
}

main().catch((e) => { console.error(e); process.exit(1) }).finally(() => prisma.$disconnect())
