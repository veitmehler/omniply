/**
 * Chat agent, 2026-11-30: a callback is filed on a phone number alone (the name no longer holds it back).
 *
 * Changes three sentences of the stored `agent_system` prompt rows, on every vertical, by exact replacement.
 * The rest of each row is left as it is, so wording edited by hand on the admin page survives. A row in which
 * a sentence is not found word for word is reported and left untouched: read it and change it by hand.
 * Idempotent: a row that already holds the new sentence is skipped.
 *
 * NOT run automatically anywhere. Run by hand, once per environment, AFTER the code that accepts a callback
 * without a name is deployed there:
 *   cd packages/db && set -a; . ../../.env; set +a
 *   npx tsx scripts/apply-callback-phone-first-2026-11-30.ts            # dry run
 *   npx tsx scripts/apply-callback-phone-first-2026-11-30.ts --apply    # write
 */
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
const APPLY = process.argv.includes('--apply')

const REPLACEMENTS: Array<[string, string]> = [
  [
    '1. If you have their phone number but not their name: confirm the number back and ask ONLY their first name.',
    '1. If you have their phone number but not their name: the number is enough. Attach request_callback RIGHT AWAY with the phone number and an empty name ("name":""), confirm the number back and that the team will call them, and in that SAME reply ask ONCE for their first name so the team knows who to ask for. The callback never waits for a name: if they do not answer, it is already filed. If KNOWN VISITOR DETAILS lists their name, use it and do not ask.',
  ],
  [
    '2. The moment you have name AND phone: attach request_callback IMMEDIATELY — do not ask anything else first.',
    '2. The moment you have name AND phone: attach request_callback IMMEDIATELY — do not ask anything else first. If the callback was already attached without a name and they now give one, attach request_callback AGAIN with the same number and the name: that adds the name to the request already filed, and nobody is asked to call twice.',
  ],
  [
    '— ONLY after the visitor has given name AND phone for a callback.',
    '— as soon as the visitor has agreed to a callback and there is a phone number for it. The name may be empty ("") when they have not given one; NEVER hold this action back for a name.',
  ],
]

async function main() {
  console.log(APPLY ? '⚠️  APPLY mode: prompt text will be written.' : 'ℹ️  Dry run: showing what would change. Pass --apply to write.')
  const rows = await prisma.promptTemplate.findMany({ where: { key: 'agent_system' }, select: { id: true, vertical: true, systemPrompt: true, userPrompt: true } })
  for (const row of rows) {
    let system = row.systemPrompt ?? ''
    let user = row.userPrompt ?? ''
    const report: string[] = []
    for (const [oldText, newText] of REPLACEMENTS) {
      const label = oldText.slice(0, 44)
      if (system.includes(newText) || user.includes(newText)) { report.push(`= already new: "${label}…"`); continue }
      if (system.includes(oldText)) { system = system.split(oldText).join(newText); report.push(`⤳ system: "${label}…"`); continue }
      if (user.includes(oldText)) { user = user.split(oldText).join(newText); report.push(`⤳ user: "${label}…"`); continue }
      report.push(`✗ NOT FOUND, left as it is: "${label}…"`)
    }
    console.log(`  agent_system (${row.vertical}):`)
    for (const line of report) console.log(`     ${line}`)
    const changed = system !== (row.systemPrompt ?? '') || user !== (row.userPrompt ?? '')
    if (APPLY && changed) await prisma.promptTemplate.update({ where: { id: row.id }, data: { systemPrompt: system, userPrompt: user } })
  }
  console.log(APPLY ? '\nDone. The agent reads its prompt per turn (cache of a few minutes at most).' : '\nNothing written.')
}

main()
  .catch((e) => { console.error(e); process.exit(1) })
  .finally(() => prisma.$disconnect())
