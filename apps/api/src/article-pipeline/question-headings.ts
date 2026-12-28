/**
 * Question headings the article can answer (Veit, 2026-12-28).
 *
 * An outline often ends with a section of questions ("Is pediatric chiropractic care safe for infants and
 * toddlers?"). Until now nobody looked for a fact for them: the fact steps research the questions people ask
 * (step 6) and the main headings (step 8), not the outline's own questions. The writer then had to write under a
 * question it had nothing to answer with, and wrote around it. A client's assistant caught exactly that.
 *
 * Two parts, both before the writer and neither touching its prompt:
 *  - The outline's question headings are researched with the questions people ask (research-units.ts, step 7).
 *  - A question heading for which no fact was found is taken out of the outline the writer is given. A section
 *    whose questions are all gone, and that holds nothing else, goes with them.
 *
 * Nothing is taken out where the fact step's answer cannot be read: a rule that cannot see has found nothing.
 */

const norm = (s: string): string => s.toLowerCase().replace(/[*_`"“”'‘’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()

/**
 * A line of the outline that is a question of its own. The outline steps write these in two ways: as a sub
 * heading ("### Is … safe?"), or as a bolded line under the section, with or without a bullet or a number
 * ("* **At what age can children …?**"). The second form was missed at first (test article of 2026-12-28).
 * Returns the question, or null. Pure.
 */
export function questionLine(line: string): string | null {
  const m = /^\s*#{3,4}\s+(.+?)\s*$/.exec(line) ?? /^\s*(?:[*+-]|\d+[.)])?\s*\*\*(.+?)\*\*\s*$/.exec(line)
  if (!m) return null
  const q = m[1].replace(/\*\*/g, '').replace(/^\s*(?:Q\d*[:.]|\d+[.)])\s*/i, '').trim()
  return /\?$/.test(q) && q.length > 12 && q.length < 200 ? q : null
}

/** A line that opens a block of its own under a section: a sub heading, or a question written as a bolded line. */
const opensBlock = (line: string): boolean => /^\s*#{3,4}\s+\S/.test(line) || questionLine(line) !== null

/** The outline's own question headings, in order, each once. Pure. */
export function outlineQuestions(outline: string): string[] {
  const out: string[] = []
  for (const line of outline.split(/\r?\n/)) {
    const q = questionLine(line)
    if (q && !out.some((o) => norm(o) === norm(q))) out.push(q)
  }
  return out
}

/**
 * The questions the fact step holds at least one fact for. Its answer is a list of blocks, each a question in bold
 * followed by numbered facts. Null where no block can be read at all. Pure.
 */
export function answeredQuestions(factOutput: string): Set<string> | null {
  const answered = new Set<string>()
  let blocks = 0
  let current: string | null = null
  for (const line of factOutput.split(/\r?\n/)) {
    const head = /^\s*\*\*(.+?)\*\*\s*$/.exec(line)
    if (head) {
      blocks++
      current = norm(head[1])
      continue
    }
    if (current && /^\s*\d+\.\s+\S/.test(line)) answered.add(current)
  }
  return blocks > 0 ? answered : null
}

/**
 * The outline without the question headings no fact was found for. `factOutput` is the answer of the step that
 * researches questions. Pure.
 */
export function withoutUnansweredQuestions(outline: string, factOutput: string): { outline: string; dropped: string[] } {
  const questions = outlineQuestions(outline)
  const answered = answeredQuestions(factOutput)
  if (!questions.length || !answered) return { outline, dropped: [] }
  const drop = new Set(questions.filter((q) => !answered.has(norm(q))).map(norm))
  if (!drop.size) return { outline, dropped: [] }

  // The outline as sections (## …), each a list of blocks: what stands before its first ### and one per ###.
  type Block = { head: string | null; lines: string[] }
  type Section = { head: string | null; blocks: Block[] }
  const sections: Section[] = [{ head: null, blocks: [{ head: null, lines: [] }] }]
  for (const line of outline.split(/\r?\n/)) {
    if (/^\s*##\s+\S/.test(line)) sections.push({ head: line, blocks: [{ head: null, lines: [] }] })
    else if (opensBlock(line)) sections[sections.length - 1].blocks.push({ head: line, lines: [] })
    else sections[sections.length - 1].blocks[sections[sections.length - 1].blocks.length - 1].lines.push(line)
  }
  const questionOf = (b: Block): string | null => (b.head ? questionLine(b.head) : null)
  const isDropped = (b: Block) => {
    const q = questionOf(b)
    return !!q && drop.has(norm(q))
  }
  const dropped: string[] = []
  const kept: string[] = []
  for (const s of sections) {
    const gone = s.blocks.filter(isDropped)
    const stay = s.blocks.filter((b) => !isDropped(b))
    gone.forEach((b) => dropped.push(questionOf(b)!))
    // A section that only held questions, all of them gone, has nothing left to write about.
    const holdsSomething = stay.some((b) => b.head !== null || b.lines.some((l) => l.trim() && !/^\s*-{3,}\s*$/.test(l)))
    if (s.head && gone.length && !holdsSomething) continue
    if (s.head) kept.push(s.head)
    for (const b of stay) {
      if (b.head) kept.push(b.head)
      kept.push(...b.lines)
    }
  }
  return { outline: kept.join('\n').replace(/\n{3,}/g, '\n\n'), dropped }
}
