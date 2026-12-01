/**
 * Stylize the plain diagrams of one finished article again, without re-running its enrichment.
 * (src/article-pipeline/enrichment/diagram-retry.ts explains why.)
 *
 * Calls the image model (up to three attempts per diagram) and, when an attempt passes the label check,
 * changes that one figure in the stored article. Nothing else is touched.
 *
 *   npx tsx --env-file=../../.env scripts/diagram-retry.ts <jobId>              # every plain diagram
 *   npx tsx --env-file=../../.env scripts/diagram-retry.ts <jobId> <position>   # one diagram
 */
import { prisma } from '@omniply/shared'
import { plainDiagramPositions, retryDiagramRestyle, retryPlainDiagrams } from '../src/article-pipeline/enrichment/diagram-retry'

const [JOB, POS] = process.argv.slice(2)

async function main() {
  if (!JOB) throw new Error('usage: diagram-retry.ts <jobId> [position]')
  console.log(`plain diagrams before: ${JSON.stringify(await plainDiagramPositions(JOB))}`)
  const results = POS ? [await retryDiagramRestyle(JOB, Number(POS))] : await retryPlainDiagrams(JOB)
  for (const r of results) console.log(r.stylized ? `  ${r.position}: stylized${r.changed ? '' : ' (already was)'} → ${r.url}` : `  ${r.position}: still plain (${r.reason})`)
  console.log(`plain diagrams after: ${JSON.stringify(await plainDiagramPositions(JOB))}`)
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined)
    process.exit(process.exitCode ?? 0)
  })
