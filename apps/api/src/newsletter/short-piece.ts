/**
 * The second piece of the newsletter as a short read (Veit, 2026-12-16: cap the second article at 400 to 500 words;
 * a whole issue ran to about 2,900 words, twelve minutes, and the second article was 1,000 of them).
 *
 * Until now it went through the same five research steps as a search article (outline, search-intent intro, FAQs,
 * FAQ facts, two facts per section) and was asked for "500-750 words"; with that much handed to it the writer
 * produced 940 to 1,150. A length limit holds when the brief states it as a limit AND the input is no bigger than
 * the piece, so the short piece gets one research step (letter.ts: pieceResearch) and a brief of its own. It goes
 * through the same check as the letter (piece-check.ts). No plain-language additions are made to it: at this length and in
 * these words there is nothing for them to explain, and they would take it over the limit.
 *
 * On only where both prompt rows exist (nl_short_piece_system / nl_short_piece_user); otherwise the second article
 * is written as before.
 */
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { sanitizeDashesText } from '../lib/text/dash-sanitizer'
import { articleImage, type UsageRecorder, type VoiceVars } from './article'
import { runNewsletterWriterJson } from './llm'
import { NO_RESEARCH, pieceResearch, type CheckedArticle, storedResearch } from './letter'
import { advertisingRules, checkOn, writeChecked, type CheckSources, type PieceCheck } from './piece-check'

export const SHORT_SYSTEM_KEY = 'nl_short_piece_system'
export const SHORT_USER_KEY = 'nl_short_piece_user'

export const SHORT_SYSTEM_PROMPT = `You are writing the second, shorter piece of this week's email newsletter from {{practice}}, a business in the {{industry}} field (specialization: {{specialization}}). The readers: {{who}}.

The newsletter opens with a personal letter from the owner. This piece is the useful short read that follows it: one practical idea, explained well, for someone reading on a phone with two minutes to spare.

SHAPE
- The body runs between 400 and 500 words, and never past 500.
- Open on the point, in an everyday moment the reader knows from their own life. Where the brief gives SCENE AND COMPARISON, the moment and any comparison follow it.
- Two or three short subheadings that say in plain words what the part is about.
- A paragraph has one to four sentences and stays under 50 words. At most one short list.
- End on something the reader can use today. Leave out sales talk, invitations to book and stock closing lines.

TONE
- Friendly and direct, to one reader as 'you', in everyday words a twelve-year-old would follow.
- Say things straight. Leave out hedges and phrases such as 'it's important to', 'studies show', 'research suggests' or 'experts say'.
- The turn that sets up a wrong idea in order to correct it may appear once in the piece. Vary how sentences begin and how long they run.
- A note on the practice's style follows. Take its tone from it and ignore whatever it says about structure, headers, lists, length, calls to action or how to end; those are set in this brief:
{{writingStyle}}

FACTS
- At most three facts from RESEARCH, in plain words. A number about health or the body appears only if RESEARCH gives that number. When you are unsure of a health claim, leave it out; fill no gaps from your own knowledge.
- Name no studies, journals or institutions.
- Every tip can be done exactly as written, in the place and the posture you describe.

ABOUT THE PRACTICE
- Say nothing specific about the practice, its services, its staff, its visits or its patients, and bring in no invented people or scenes.
- No price and no cost of the practice, of its services or of any product, and none of them is called free. A remark that an everyday habit costs nothing is fine. No promise of a cure or a result, and no claim that this kind of care is safer or better than medical care.

MECHANICS
- {{spelling}} English spelling.
- No em dashes or en dashes; use commas, colons or separate sentences. Single quotes, never double quotes, inside the text. No words in capitals.
- None of these: 'in today's fast-paced world', 'unlock', 'delve', 'navigate', 'game-changer', 'elevate', 'journey', 'robust', 'tapestry'.
- Read the finished piece once as its editor: every sentence is complete and every 'a' and 'an' fits the word after it.

Output STRICT JSON only (no markdown fences, no commentary), in EXACTLY this shape:
{"article_title": "<=6 words, plain text", "article_teaser": "~35 words plain text: the everyday moment or the question that makes someone read on, left unresolved. It holds to every rule above.", "article_tldr": "~12 words plain text", "article_body": "HTML using ONLY <h2>, <p>, <ul>, <ol>, <li>: no title"}`

export const SHORT_USER_PROMPT = `TOPIC: {{topic}}
{{imagePlan}}
RESEARCH (the only source for facts and numbers about health; at most three, in plain words):
{{research}}
{{checkNotes}}
Write the piece. Output STRICT JSON only, in the shape the system instructions define.`

/** Both prompt rows exist and are active: the second article is written as the short piece. */
export async function shortPieceOn(userId?: string | null): Promise<boolean> {
  const [sys, usr] = await Promise.all([
    resolvePromptByKey(SHORT_SYSTEM_KEY, { userId: userId ?? undefined }).catch(() => null),
    resolvePromptByKey(SHORT_USER_KEY, { userId: userId ?? undefined }).catch(() => null),
  ])
  return !!sys?.isActive && !!usr?.isActive
}

export interface ShortPieceContext {
  practice: string
  spelling: string
  /** This piece's line of the issue's plan (issue-plan.ts), or nothing. */
  imagePlan?: string
}

/** What the check of the short piece compares it against: the research, and nothing about the practice. Pure. */
export function shortPieceSources(ctx: ShortPieceContext, research: string, restrictions = ''): CheckSources {
  return {
    pieceKind: 'a short practical piece in the practice\'s email newsletter; it is to say nothing specific about the practice',
    author: 'the practice',
    practice: ctx.practice,
    practiceFacts: '',
    practiceOffers: '',
    material: '',
    voiceCard: '',
    signatureLine: '',
    research,
    restrictions,
  }
}

interface PieceJson {
  article_title?: string
  article_teaser?: string
  article_tldr?: string
  article_body?: string
}

/**
 * Write the second piece. Throws when the writer gives no usable answer (the caller drops the section). A piece
 * that failed its check twice comes back with `check.passed === false`: it is kept with its errors for the client
 * to regenerate or edit.
 */
export async function generateShortPiece(topicText: string, voice: VoiceVars, imageKey: string, usage: UsageRecorder, ctx: ShortPieceContext, keptResearch?: string): Promise<CheckedArticle> {
  // A piece written again for the same issue rests on the research the issue already holds (letter.ts: storedResearch).
  const research = storedResearch(keptResearch) ?? (await pieceResearch(topicText, [], voice, usage))
  const write = async (notes: string) => {
    // The writer thinks first, like the letter's (letter.ts: LetterOptions), with the output limit raised for it.
    const writer = await runNewsletterWriterJson<PieceJson>(SHORT_SYSTEM_KEY, SHORT_USER_KEY, {
      practice: ctx.practice,
      industry: voice.industry,
      specialization: voice.specialization,
      who: voice.targetAudience,
      writingStyle: voice.writingStyle || '(no note on record: write plainly and warmly)',
      spelling: ctx.spelling,
      topic: topicText,
      imagePlan: ctx.imagePlan ?? '',
      research: research.facts || NO_RESEARCH,
      checkNotes: notes,
    }, { thinking: 'adaptive', maxTokens: 8000 })
    await usage.record(writer.response)
    return {
      title: (await sanitizeDashesText(writer.data.article_title ?? topicText, { imageKey, surface: 'nl_article_title' })).trim(),
      teaser: (await sanitizeDashesText(writer.data.article_teaser ?? '', { imageKey, surface: 'nl_article_teaser' })).trim(),
      tldr: (await sanitizeDashesText(writer.data.article_tldr ?? '', { imageKey, surface: 'nl_article_tldr' })).trim(),
      body: await sanitizeDashesText(writer.data.article_body ?? '', { imageKey, surface: 'nl_article_body' }),
    }
  }

  let piece: Awaited<ReturnType<typeof write>>
  let check: PieceCheck | undefined
  if (await checkOn()) {
    const checked = await writeChecked(write, shortPieceSources(ctx, research.facts, await advertisingRules(voice.industry)), usage, { repair: true })
    piece = checked.piece
    check = checked.check
  } else {
    piece = await write('')
  }
  if (!piece.body.trim()) throw new Error(`"${SHORT_SYSTEM_KEY}" returned a piece without a body`)
  const imageUrl = await articleImage(piece.teaser || topicText, voice, imageKey, usage)
  return { ...piece, imageUrl, ...(check ? { check } : {}), research: research.full }
}
