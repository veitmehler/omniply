/**
 * The newsletter's feature piece as a letter from the owner (Veit, 2026-12-15: the feature is rewritten as a
 * letter, 500 to 650 words, "the personality must shine through"; 2026-12-16: "factual correct, but conversational
 * with a lot of flare and EASY to read. People will read this on the toilet").
 *
 * The old feature was built like a search article: outline, search-intent intro, FAQs, FAQ facts, two facts per
 * section, writer, with the owner's style pasted on at the end. The letter is given (letter-inputs.ts) one story or
 * opinion, one line of the owner's, how they really talk, the practice's own notes on what it offers, and a few
 * facts from ONE research step that returns nothing rather than something doubtful. It is then checked
 * (piece-check.ts): on a fail it is written again once, and a second fail holds the issue. No pass rewrites
 * finished text, and no plain-language pass runs on it: the brief asks for plain words.
 *
 * The letter is on only where both prompt rows exist (nl_letter_writer_system / nl_letter_writer_user). Without
 * them the feature piece is written as before, so a deploy alone changes nothing. The research step and the check
 * are each on where their own row exists (nl_piece_research, nl_piece_check).
 */
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { sanitizeDashesText } from '../lib/text/dash-sanitizer'
import { articleImage, type NewsletterArticle, type UsageRecorder, type VoiceVars } from './article'
import { runNewsletterPrompt, runNewsletterWriterJson } from './llm'
import type { LetterInputs } from './letter-inputs'
import { checkOn, writeChecked, type CheckSources, type PieceCheck } from './piece-check'

export const LETTER_SYSTEM_KEY = 'nl_letter_writer_system'
export const LETTER_USER_KEY = 'nl_letter_writer_user'
export const RESEARCH_KEY = 'nl_piece_research'

/**
 * The prompt rows, as applied to the database (scripts read them from here; this file is their source).
 *
 * The brief is written in the plain, even sentences it asks for. Its first version was written in short contrasts
 * ("It is not an article, not a health explainer...", "Shorter is fine. Longer is not."), and the letters came
 * back in that rhythm: a writer repeats how its brief sounds.
 */
export const LETTER_SYSTEM_PROMPT = `You are ghostwriting this week's letter from {{author}} of {{practice}} to the people on the practice's email list: {{who}}.

It is a personal letter from one person to people who like hearing from them. Most of them read it on a phone, in a spare couple of minutes. It has done its job when they read to the end, enjoyed it, and know {{author}} a little better. Whatever it teaches comes along the way.

HOW {{author}} SOUNDS
{{voiceCard}}

SHAPE
- One idea, clear to the reader by the third sentence.
- Build the letter around the PERSONAL MATERIAL in the brief where it fits this week's topic, told or argued the way {{author}} would say it across the front desk. Use what is there and add no events, people or details to it. Where it does not fit the topic, take only the part that truly connects, in a few sentences, and let the topic carry the rest.
- One thing the reader can do this week, small and specific. Picture the reader doing it exactly where and how you describe it: the place, the posture and what they have at hand must allow every step.
- The last sentence belongs to this letter alone: it lands the idea or turns to the reader. Leave out stock sign-offs. Invite the reader in only if the letter leads there by itself, and then in one plain sentence.
- The body runs between 500 and 650 words: long enough for the story or the argument to breathe, short enough for one sitting.
- Plain paragraphs without headings. A paragraph has one to four sentences and stays under 50 words, because long paragraphs look like walls on a phone. At most one short list, and only for things the reader will actually do.
- Let the shape follow this week's material; there is no fixed order of story, lesson and tip.

TONE
- First person singular, talking to one reader as 'you'.
- Have an opinion and say it. Humor is welcome, and so is saying what annoys you.
- Write with color: a comparison from everyday life, a dry aside, a detail the reader can see. Once or twice in the letter, in {{author}}'s spirit.
- Say things straight, in everyday words a twelve-year-old would follow. Leave out hedges and phrases such as 'it's important to', 'studies show', 'research suggests' or 'experts say'.
- The turn that sets up a wrong idea in order to correct it (a 'not this, but that' sentence, or a short negative fragment before the real point) may appear once in the whole letter. Everywhere else, say directly what is true.
- Vary how sentences and paragraphs begin and how long they run. A run of short punchy lines, a group of three, or a closing aphorism each works once; repeated, they read as a formula.
- A LINE OF THEIR OWN, where the brief gives one, is a phrase {{author}} uses in conversation. Use it once or leave it out. When you use it, build it into a sentence of your own so that the grammar and the speaker fit: {{author}} is the one talking, and the phrase is about the reader or about people in general. No other catchphrase or running metaphor appears more than once.

FACTS
- At most two facts from RESEARCH, in plain words, and only where one earns its place. A letter without any fact is fine.
- State a fact only as RESEARCH states it. A number about health or the body appears only if RESEARCH gives that number. When you are unsure of a health claim, leave it out; fill no gaps from your own knowledge.
- Name no studies, journals, institutions, sample sizes or statistics terms.

ABOUT THE PRACTICE
- Everything you say about the practice, its services, how a visit or a session goes and what {{author}} does there comes from PRACTICE FACTS, WHAT THE PRACTICE OFFERS or the PERSONAL MATERIAL. What they leave unsaid, you leave unsaid: no session lengths, steps, equipment, house rules, staff or opening hours from your own knowledge.
- The only people in the letter are {{author}}, the reader and whoever the PERSONAL MATERIAL names. No invented patients, clients, visitors or scenes at the practice, unnamed ones included.
- No prices and no costs of any kind.
- No promise of a cure or a result, and no claim that this practice's care is safer or better than medical care.
{{ownRules}}

MECHANICS
- {{spelling}} English spelling.
- No em dashes or en dashes; use commas, colons or separate sentences. Single quotes, never double quotes, inside the text. No words in capitals.
- None of these: 'in today's fast-paced world', 'unlock', 'delve', 'navigate', 'game-changer', 'elevate', 'journey', 'robust', 'tapestry'.
- Read the finished letter once as its editor: every sentence is complete, every 'a' and 'an' fits the word after it, and 'I', 'you' and 'my' stay with the same people from start to finish.

Output STRICT JSON only (no markdown fences, no commentary), in EXACTLY this shape:
{"article_title": "<=6 words, plain text, the idea of the letter", "article_teaser": "~40 words plain text: the moment or the claim that makes someone open the letter, left unresolved. It holds to every rule above.", "article_tldr": "~12 words plain text", "article_body": "HTML using ONLY <p>, <ul>, <ol>, <li>: no title, no headings"}`

export const LETTER_USER_PROMPT = `THIS WEEK'S TOPIC: {{topic}}
Angles you may draw on, where they serve the one idea:
- {{bullet1}}
- {{bullet2}}
- {{bullet3}}

PERSONAL MATERIAL ({{materialKind}}):
{{material}}

A LINE OF THEIR OWN (once, built into a sentence of your own, or left out): {{signatureLine}}

PRACTICE FACTS:
{{practiceFacts}}

WHAT THE PRACTICE OFFERS (its own notes, and the only source for how a visit or a session goes):
{{practiceOffers}}

RESEARCH (the only source for facts and numbers about health; at most two, in plain words):
{{research}}
{{checkNotes}}
Write the letter. Output STRICT JSON only, in the shape the system instructions define.`

/**
 * The one research step of a newsletter piece (search-grounded). It replaces the outline and the
 * "2 verifiable facts or statistics per section" step, which returned a figure for every heading whether or not
 * one existed: "ten pounds per inch" reached a letter that way. This one may return nothing.
 */
export const RESEARCH_SYSTEM_PROMPT = `You are a careful health researcher. You report only what you found stated in a reliable source during this search, and you return nothing rather than something doubtful.`

export const RESEARCH_USER_PROMPT = `Find well-established facts that the owner of a practice could mention in a short, friendly piece for their email list.

TOPIC: {{topic}}
ANGLES:
{{angles}}
THE PRACTICE: {{industry}} ({{specialization}})
THE READERS: {{who}}

Return up to four facts. Each one has to meet all of these:
- You found it stated in a primary or authoritative source during this search: a peer-reviewed review or study, a national health body, or a professional guideline. Popular articles, product pages and blogs do not count as sources.
- It is settled, and the source states it plainly. Leave out anything contested, anything that rests on one small study, and any figure that is repeated widely without a traceable origin.
- It fits the topic as an everyday reader meets it.
- It does not argue against {{specialization}} care itself; this piece is not the place for that debate.
- It is about health, the body or everyday life. Leave out how a treatment or a session is run, what a provider does, and what a client wears, brings or is asked to do there: the practice has its own notes for that, and they differ from place to place.

Give each fact in exactly this form:
FACT: one plain sentence that a twelve-year-old would follow. Include a number only if the source states exactly that number, and say what the number measures.
SOURCE: the name of the source and its URL.

If fewer than four facts meet the bar, return fewer. If none does, return exactly: NO FACTS
Return only the facts.`

/**
 * The facts of a research answer as the writer and the check get them: one line per fact, without the sources
 * (the writer is to name no institution, and what it never reads it cannot print). '' when the research found
 * nothing that holds. An answer in another form is passed on without its source lines and links. Pure.
 */
export function factsOnly(research: string): string {
  const text = String(research ?? '').trim()
  if (!text || /^\W*NO FACTS\W*$/i.test(text)) return ''
  const facts = [...text.matchAll(/^\s*(?:[-*]\s*|\d+[.)]\s*)?\**FACT\**\s*:\**\s*(.+)$/gim)].map((m) => m[1].replace(/\*\*/g, '').replace(/\s*\[[^\]]*\]\([^)]*\)/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean)
  if (facts.length) return facts.slice(0, 4).map((f) => `- ${f}`).join('\n')
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:[-*]\s*)?\**SOURCES?\**\s*:/i.test(line))
    .map((line) => line.replace(/\(?https?:\/\/\S+\)?/g, '').trimEnd())
    .join('\n')
    .trim()
    .slice(0, 2500)
}

export const NO_RESEARCH = '(none this week: state no facts and no numbers about health)'

/**
 * Research one piece. Uses the single research step where its row exists; otherwise the two old steps (outline,
 * then facts per section), so that the letter still works where only its two writer rows were applied.
 */
export async function pieceResearch(topicText: string, bullets: string[], voice: VoiceVars, usage: UsageRecorder): Promise<{ facts: string; full: string }> {
  const row = await resolvePromptByKey(RESEARCH_KEY).catch(() => null)
  if (row?.isActive) {
    const angles = bullets.map((b) => b?.trim()).filter(Boolean)
    const found = await runNewsletterPrompt(
      RESEARCH_KEY,
      { topic: topicText, angles: angles.length ? angles.map((a) => `- ${a}`).join('\n') : '- (none given)', industry: voice.industry, specialization: voice.specialization, who: voice.targetAudience },
      { useSearch: true },
    )
    await usage.record(found.response)
    return { facts: factsOnly(found.content), full: found.content.trim() }
  }
  const base = { industry: voice.industry, specialization: voice.specialization, who: voice.targetAudience, bullet1: bullets[0] ?? '', bullet2: bullets[1] ?? '', bullet3: bullets[2] ?? '' }
  const outline = await runNewsletterPrompt('nl_article_outline', { ...base, topic: topicText }, { useSearch: true })
  await usage.record(outline.response)
  const facts = await runNewsletterPrompt('nl_article_facts', { articleOutline: outline.content }, { useSearch: true })
  await usage.record(facts.response)
  return { facts: facts.content, full: facts.content }
}

const MATERIAL_LABEL: Record<LetterInputs['material']['kind'], string> = {
  story: 'a true story of theirs; tell it in the first person as they would',
  opinion: 'something they hold and have said; argue it',
  myth: 'a myth they keep correcting; take it apart',
  none: 'none this week; write from the topic and the voice alone',
}

/** Both prompt rows exist and are active: the letter is on for this account. */
export async function letterModeOn(userId?: string | null): Promise<boolean> {
  const [sys, usr] = await Promise.all([
    resolvePromptByKey(LETTER_SYSTEM_KEY, { userId: userId ?? undefined }).catch(() => null),
    resolvePromptByKey(LETTER_USER_KEY, { userId: userId ?? undefined }).catch(() => null),
  ])
  return !!sys?.isActive && !!usr?.isActive
}

/** The variables the two letter prompts are filled with. `notes` = the errors of a turned-down first version, or ''. Pure. */
export function letterVars(topicText: string, bullets: string[], voice: VoiceVars, inputs: LetterInputs, research: string, notes = ''): Record<string, string> {
  return {
    author: inputs.author,
    practice: inputs.practice,
    who: voice.targetAudience,
    voiceCard: inputs.voiceCard || 'No notes on their voice exist. Write plainly and warmly, as a practitioner who likes their patients.',
    ownRules: inputs.ownRules ? `- ${inputs.author}'s own rules. Never: ${inputs.ownRules}` : '',
    spelling: inputs.spelling,
    topic: topicText,
    bullet1: bullets[0] ?? '',
    bullet2: bullets[1] ?? '',
    bullet3: bullets[2] ?? '',
    materialKind: MATERIAL_LABEL[inputs.material.kind],
    material: inputs.material.text || '(none)',
    signatureLine: inputs.signatureLine || '(none this week)',
    practiceFacts: inputs.practiceFacts || '(none given: say nothing specific about the practice)',
    practiceOffers: inputs.practiceOffers || '(no notes on record: describe no visit, session or service)',
    research: research || NO_RESEARCH,
    checkNotes: notes,
  }
}

/** What the check of a letter compares it against: everything the writer was given. Pure. */
export function letterSources(inputs: LetterInputs, research: string): CheckSources {
  return {
    pieceKind: 'a personal letter from the owner of the practice to the people on its email list',
    author: inputs.author,
    practice: inputs.practice,
    practiceFacts: inputs.practiceFacts,
    practiceOffers: inputs.practiceOffers,
    material: inputs.material.text,
    voiceCard: inputs.voiceCard,
    signatureLine: inputs.signatureLine,
    research,
  }
}

interface LetterJson {
  article_title?: string
  article_teaser?: string
  article_tldr?: string
  article_body?: string
}

/** A newsletter piece with how its check went and the research it rests on (kept with the piece for whoever reviews a held issue). */
export type CheckedArticle = NewsletterArticle & { check?: PieceCheck; research?: string }

export interface LetterOptions {
  /**
   * Whether the writer thinks before it writes. The default is that it does: on ten topics written both ways from
   * the same brief (staging, 2026-12-16), eight letters passed the check at the first go with thinking, three
   * without, and the longest paragraph averaged 52 words against 74. The output limit is raised with it, since
   * thinking counts against it.
   */
  thinking?: 'off' | 'adaptive'
}

/** Write one version of the letter from its brief. */
export async function writeLetter(vars: Record<string, string>, imageKey: string, usage: UsageRecorder, opts: LetterOptions = {}): Promise<{ title: string; teaser: string; tldr: string; body: string }> {
  const writer = await runNewsletterWriterJson<LetterJson>(LETTER_SYSTEM_KEY, LETTER_USER_KEY, vars, opts.thinking === 'off' ? {} : { thinking: 'adaptive', maxTokens: 8000 })
  await usage.record(writer.response)
  return {
    title: (await sanitizeDashesText(writer.data.article_title ?? vars.topic, { imageKey, surface: 'nl_article_title' })).trim(),
    teaser: (await sanitizeDashesText(writer.data.article_teaser ?? '', { imageKey, surface: 'nl_article_teaser' })).trim(),
    tldr: (await sanitizeDashesText(writer.data.article_tldr ?? '', { imageKey, surface: 'nl_article_tldr' })).trim(),
    body: await sanitizeDashesText(writer.data.article_body ?? '', { imageKey, surface: 'nl_article_body' }),
  }
}

/**
 * Write the feature piece as a letter. Throws when the writer gives no usable answer: the feature piece is
 * required. A letter that failed its check twice is still returned, with `check.passed === false`: the caller
 * holds the issue.
 */
export async function generateLetter(
  topicText: string,
  bullets: string[],
  voice: VoiceVars,
  imageKey: string,
  usage: UsageRecorder,
  inputs: LetterInputs,
  opts: LetterOptions = {},
): Promise<CheckedArticle> {
  const research = await pieceResearch(topicText, bullets, voice, usage)
  const write = (notes: string) => writeLetter(letterVars(topicText, bullets, voice, inputs, research.facts, notes), imageKey, usage, opts)

  let letter: Awaited<ReturnType<typeof writeLetter>>
  let check: PieceCheck | undefined
  if (await checkOn()) {
    const checked = await writeChecked(write, letterSources(inputs, research.facts), usage)
    letter = checked.piece
    check = checked.check
  } else {
    letter = await write('')
  }
  if (!letter.body.trim()) throw new Error(`"${LETTER_SYSTEM_KEY}" returned a letter without a body`)

  const imageUrl = await articleImage(letter.teaser || topicText, voice, imageKey, usage)
  return { ...letter, imageUrl, ...(check ? { check } : {}), research: research.full }
}
