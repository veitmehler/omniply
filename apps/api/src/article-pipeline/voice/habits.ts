/**
 * Wording limits relative to the author (author-voice plan, stage 2,
 * sections 5 and 6).
 *
 * The writer no longer carries universal limits on questions, exclamations and
 * the like: a habit is a tell only when this author does not have it. The
 * limits are enforced here instead, after the writing, against the author's own
 * rate. Two failures are caught: a habit the author does not have, and a habit
 * the author does have, used so often that the article becomes a caricature.
 *
 * Code counts and picks the surplus sentences. A model that has the author's
 * words in front of it turns each into a plain statement. The first sentence
 * under a heading is never picked for a question limit's sake alone (it is the
 * answer AI search quotes) and a sentence with a link is never touched.
 */
import type { AuthorLimits } from '../../lib/voice/render'
import { contrastPairStarts, hasInterjection, isContrast, isContrastPair, proseSentences } from '../../lib/text/contrast'
import { DELETE_MARK, editAcceptable, htmlSentences, replaceSentences, type HtmlSentence } from './sentence-edits'

export type Habit = 'question' | 'contrast' | 'interjection' | 'completion'

/**
 * A completion check tells the reader a step is finished or working ("You're done with this step when…", "You'll
 * know it's working when…", "…is your checkpoint"). The outline gives one to every stage of a how-to, and the
 * writer's rule allows one in the whole article. Bench 8 (2026-11-30): four of six articles closed three or four
 * stages on that same frame, and the replay with the rule in the prompt still left three in one of them. So the
 * count is enforced here: the first one stays, every later one is said as a plain instruction or dropped.
 */
const COMPLETION_CHECKS_PER_ARTICLE = 1
const COMPLETION_RE = new RegExp(
  [
    // "You're done with this step when…", "You'll know it's working when…", "Step 1 is done when…"
    "\\b(?:you(?:'|’)?(?:ll| will)? know|you(?:(?:'|’)re| are)|(?:step|stage|part|pillar) \\w+ is|this (?:step|stage|part|pillar) is)\\b[^.?!]{0,60}?\\b(?:done|finished|ready|working|shifting|settled|right|complete|set)\\b[^.?!]{0,40}?\\bwhen\\b",
    "\\b(?:your|the|a good) checkpoint\\b",
    // The same check in other words (second production versions, 2026-12-02): "Your sign that it's working is…",
    // "You'll feel it when…", "That's how you know it's working."
    "\\byou(?:'|’)?(?:ll| will) (?:feel|notice|see|know) (?:it|this|that|the difference)(?: working| is working)? when\\b",
    "\\b(?:your|the|a|one) (?:sure |clear |good |first )?(?:sign|signal|cue|clue|tell|test|proof) (?:that |of )?(?:it(?:'|’)s|it is|this is|that(?:'|’)s|that is|you(?:'|’)re|you are|the \\w+ is)? ?(?:working|done|landing|taking hold)\\b",
    "\\b(?:your|the) (?:sign|signal|cue) (?:that )?[^.?!]{0,30}\\bis (?:that|when)\\b",
    "\\bthat(?:'|’)s (?:how you(?:'|’)?(?:ll)? know|your (?:sign|signal|cue))\\b",
  ].join('|'),
  'i',
)
export const isCompletionCheck = (s: string): boolean => COMPLETION_RE.test(s)

/** A spoken filler ("Hmmmm") is the author's own, once. Twice in one piece it is a tic. */
const INTERJECTIONS_PER_ARTICLE = 1

const isQuestion = (s: string) => /\?["”’)\]]*$/.test(s.trim())

export interface HabitCount {
  habit: Habit
  sentences: number
  found: number
  allowed: number
  surplus: HtmlSentence[]
}

/**
 * Which sentences are over the author's rate. One over is tolerated: at these
 * counts a single sentence is noise. The surplus is taken from the blocks that
 * hold the most of the habit, last first, so an early question or the one the
 * author would open with survives.
 */
export function overLimit(html: string, limits: AuthorLimits, own?: string): HabitCount[] {
  const all = htmlSentences(html)
  const out: HabitCount[] = []
  // A line the author said themselves, word for word, is theirs and is not counted against them.
  const flat = (t: string) => t.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim()
  const theirs = (t: string): boolean => !!own && flat(t).length > 20 && own.includes(flat(t))
  // A contrast across a full stop is one hit covering both sentences, when both sit in the same paragraph.
  const pairs: HtmlSentence[] = []
  for (let i = 0; i + 1 < all.length; i++) {
    const a = all[i]
    const b = all[i + 1]
    if (a.block !== b.block || isContrast(a.text) || isContrast(b.text) || !isContrastPair(a.text, b.text)) continue
    pairs.push({ text: `${a.text} ${b.text}`, block: a.block, from: a.from, to: b.to, hasLink: a.hasLink || b.hasLink, opensSection: a.opensSection })
    i++
  }
  for (const [habit, test, share] of [
    ['question', isQuestion, limits.questionShare],
    ['contrast', isContrast, limits.contrastShare ?? 0.02],
    ['interjection', hasInterjection, 0],
    ['completion', isCompletionCheck, 0],
  ] as const) {
    const hits = (habit === 'contrast' ? [...all.filter((s) => test(s.text)), ...pairs].sort((x, y) => x.from - y.from) : all.filter((s) => test(s.text))).filter((s) => habit !== 'contrast' || !theirs(s.text))
    const allowed = habit === 'interjection' ? INTERJECTIONS_PER_ARTICLE : habit === 'completion' ? COMPLETION_CHECKS_PER_ARTICLE : Math.ceil(all.length * share) + 1
    let surplus: HtmlSentence[] = []
    if (habit === 'completion') {
      // The first check is the article's one; every later one goes, in reading order. A linked sentence is never touched.
      surplus = hits.slice(allowed).filter((s) => !s.hasLink)
    } else if (hits.length > allowed) {
      const perBlock = new Map<number, number>()
      for (const s of hits) perBlock.set(s.block, (perBlock.get(s.block) ?? 0) + 1)
      const candidates = hits.filter((s) => !s.hasLink && !s.opensSection).sort((a, b) => (perBlock.get(b.block) ?? 0) - (perBlock.get(a.block) ?? 0) || b.from - a.from)
      surplus = candidates.slice(0, hits.length - allowed)
    }
    out.push({ habit, sentences: all.length, found: hits.length, allowed, surplus })
  }
  return out
}

export const HABIT_REASON: Record<Habit, string> = {
  question: 'The article asks the reader more questions than you do when you write. Say this one as a plain statement that carries the same point. Do not answer it with a new fact.',
  contrast:
    'The article sets one thing against another ("this, not that", "X rather than Y") far more often than you do when you write. Say this one as a plain statement of what is the case. Keep the point and every figure. Do not bring in another contrast, and do not say what the thing is not.',
  interjection: 'An interjection like this one is yours, but you use it once in a piece and this article already has one. Say the sentence without it.',
  completion:
    'The article has already told the reader once how they can tell a step is finished, and this sentence does it again for another step. Say what the reader does or notices as a plain instruction or observation, in your own way, without telling them that they are done, ready or finished, or that something is working. If nothing is left once that is taken out, output [DELETE].',
}

/** A contrast is still there when the rewrite holds one in a sentence or across two. */
const stillContrast = (s: string): boolean => isContrast(s) || contrastPairStarts(proseSentences(s)).length > 0
const STILL: Record<Habit, (s: string) => boolean> = { question: isQuestion, contrast: stillContrast, interjection: hasInterjection, completion: isCompletionCheck }
const PAIR_REASON =
  'These two sentences set one thing against another across a full stop: one says what something is not or does not do, the other what it is or does. You do that far less often than this article does. Say what is the case in one plain sentence. Keep the point and every figure, and do not say what the thing is not.'

export type HabitRewriter = (sentence: string, reason: string, before: string) => Promise<{ text: string; cost: number }>

export interface HabitTrimResult {
  html: string
  counts: Array<{ habit: Habit; found: number; allowed: number; surplus: number; fixed: number }>
  llmCalls: number
  cost: number
}

/** Bring each habit back to the author's rate. A rewrite that still shows the habit, or adds anything, is not used. */
export async function trimHabits(html: string, limits: AuthorLimits, rewrite: HabitRewriter, own?: string): Promise<HabitTrimResult> {
  const res: HabitTrimResult = { html, counts: [], llmCalls: 0, cost: 0 }
  const all = htmlSentences(html)
  const edits: Array<{ sentence: HtmlSentence; rewrite: string }> = []
  for (const c of overLimit(html, limits, own)) {
    let fixed = 0
    for (const s of c.surplus) {
      // No sentence is rewritten twice, alone or as half of a pair.
      if (edits.some((e) => e.sentence.from < s.to && s.from < e.sentence.to)) continue
      const i = all.findIndex((x) => x.from === s.from)
      const before = i > 0 && all[i - 1].block === s.block ? all[i - 1].text : ''
      try {
        const isPair = c.habit === 'contrast' && !all.some((x) => x.from === s.from && x.to === s.to)
        const r = await rewrite(s.text, isPair ? PAIR_REASON : HABIT_REASON[c.habit], before)
        res.llmCalls++
        res.cost += r.cost
        const text = r.text.trim().replace(/^["“]|["”]$/g, '')
        if (text === DELETE_MARK) {
          // Nothing was left of it. A filler on its own line can go; anything else stays as written.
          if ((c.habit === 'interjection' || c.habit === 'completion') && !s.opensSection) {
            edits.push({ sentence: s, rewrite: '' })
            fixed++
          }
          continue
        }
        if (!STILL[c.habit](text) && editAcceptable(s.text, text, 1.3)) {
          edits.push({ sentence: s, rewrite: text })
          fixed++
        }
      } catch {
        /* the sentence stays as the author's writer left it */
      }
    }
    res.counts.push({ habit: c.habit, found: c.found, allowed: c.allowed, surplus: c.surplus.length, fixed })
  }
  res.html = replaceSentences(html, edits).html
  return res
}
