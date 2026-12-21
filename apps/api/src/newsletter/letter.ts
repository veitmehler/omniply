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
import { advertisingRules, checkOn, plainText, writeChecked, type CheckSources, type PieceCheck } from './piece-check'
import { logger } from '../lib/logger'

export const LETTER_SYSTEM_KEY = 'nl_letter_writer_system'
export const LETTER_USER_KEY = 'nl_letter_writer_user'
export const RESEARCH_KEY = 'nl_piece_research'
export const SUBJECT_SYSTEM_KEY = 'nl_letter_subject_system'
export const SUBJECT_USER_KEY = 'nl_letter_subject_user'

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
- Where the brief gives PERSONAL MATERIAL, it was chosen because it belongs to this week's topic: build the letter around it, told or argued the way {{author}} would say it across the front desk. Use what is there and add no events, people or details to it. Where the brief gives none, the letter is about the topic alone, in {{author}}'s voice: bring in no story of {{author}}'s, no opinion about other practitioners or what they sell, and nothing about how {{author}} works.
- One thing the reader can do this week, small and specific. Picture the reader doing it exactly where and how you describe it: the place, the posture and what they have at hand must allow every step.
- The last sentence belongs to this letter alone: it lands the idea or turns to the reader, and it grows out of what the letter has already said. It brings in nothing new: no place, object, plan or person the letter has not mentioned. Leave out stock sign-offs. Invite the reader in only if the letter leads there by itself, and then in one plain sentence.
- The body runs between 500 and 650 words: long enough for the story or the argument to breathe, short enough for one sitting.
- Plain paragraphs without headings. A paragraph has one to four sentences and stays under 50 words, because long paragraphs look like walls on a phone. At most one short list, and only for things the reader will actually do.
- Let the shape follow this week's material; there is no fixed order of story, lesson and tip.

TONE
- First person singular, talking to one reader as 'you'.
- Have an opinion and say it. Humor is welcome, and so is saying what annoys you.
- Write with color, in {{author}}'s spirit: a dry aside, a detail the reader can see. For the moment the letter opens on and for any comparison, follow SCENE AND COMPARISON in the brief where it is given. Where the brief gives none, one comparison from everyday life in the whole letter is enough.
- Say things straight, in everyday words a twelve-year-old would follow. Leave out hedges and phrases such as 'it's important to', 'studies show', 'research suggests' or 'experts say'.
- The turn that sets up a wrong idea in order to correct it (a 'not this, but that' sentence, or a short negative fragment before the real point) may appear once in the whole letter. Everywhere else, say directly what is true.
- Vary how sentences and paragraphs begin and how long they run. A run of short punchy lines, a group of three, or a closing aphorism each works once; repeated, they read as a formula.
- A LINE OF THEIR OWN, where the brief gives one, is a phrase {{author}} uses in conversation. Use it once or leave it out. When you use it, build it into a sentence of your own so that the grammar and the speaker fit: {{author}} is the one talking, and the phrase is about the reader or about people in general. No other catchphrase or running metaphor appears more than once.

FACTS
- At most two facts from RESEARCH, in plain words, and only where one earns its place. A letter without any fact is fine.
- State a fact only as RESEARCH states it. A number about health or the body appears only if RESEARCH gives that number. When you are unsure of a health claim, leave it out; fill no gaps from your own knowledge.
- Name no studies, journals, institutions, sample sizes or statistics terms.

ABOUT THE PRACTICE
- The letter is about this week's topic. It never describes how a visit, a session or an appointment at the practice goes: not how long it takes, not what happens first, not what {{author}} does in it, and not how that differs from other practices. It does not recommend the practice's services.
- Whatever else you say about the practice comes from PRACTICE FACTS or the PERSONAL MATERIAL, in passing and where the letter needs it. What they leave unsaid, you leave unsaid: no equipment, house rules, staff or opening hours from your own knowledge.
- RESEARCH describes the world in general. It never tells you how this practice's own service works: what its equipment delivers, at which setting or dose, or what happens to the body during a session there. Where RESEARCH gives such a detail, leave it out.
- The only people in the letter are {{author}}, the reader and whoever the PERSONAL MATERIAL names. No invented patients, clients, visitors or scenes at the practice, unnamed ones included.
- No price and no cost of the practice, of its services or of any product, and none of them is called free. A remark that an everyday habit costs nothing is fine.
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
{{imagePlan}}
PRACTICE FACTS (who {{author}} is and where the practice is; mention in passing at most):
{{practiceFacts}}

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
ALREADY FOUND (return none of these again, in these or in other words; find different facts):
{{alreadyHave}}

Return up to {{howMany}} facts. Each one has to meet all of these:
- You found it stated in a primary or authoritative source during this search: a peer-reviewed review or study, a national health body, or a professional guideline. Popular articles, product pages and blogs do not count as sources.
- It is settled, and the source states it plainly. Leave out anything contested, anything that rests on one small study, and any figure that is repeated widely without a traceable origin.
- It fits the topic as an everyday reader meets it.
- It does not argue against {{specialization}} care itself; this piece is not the place for that debate.
- It is about the reader's body, health habits or everyday life. Leave out how a treatment or a session is run, what a provider does, and what a client wears, brings or is asked to do there. Leave out a treatment's technical settings as well: pressures, concentrations, doses, intensities, temperatures, durations and how often. All of these differ from provider to provider, the practice has its own notes for them, and a figure from a hospital setting would be wrong for a small practice.

Give each fact in exactly this form:
FACT: one plain sentence that a twelve-year-old would follow. Include a number only if the source states exactly that number, and say what the number measures.
SOURCE: the name of the source and its URL.

If fewer than {{howMany}} facts meet the bar, return fewer. If none does, return exactly: NO FACTS
Return only the facts.`

/** How many facts a piece's writer is handed. */
export const LETTER_FACTS = 6
/**
 * How many facts the research on the NEWSLETTER'S topic is asked for. The letter is handed the first six and uses
 * two at most; the rest feed the 'Did You Know?' facts, the trivia and the tips, which are all on that topic
 * (Veit, 2026-12-17). One search call either way: the larger ask costs a few more words of answer, not a second search.
 */
export const ISSUE_FACTS = 10
const IN_WORDS: Record<number, string> = { 6: 'six', 10: 'ten' }

/**
 * The facts of a research answer as the writer and the check get them: one line per fact, without the sources
 * (the writer is to name no institution, and what it never reads it cannot print). '' when the research found
 * nothing that holds. An answer in another form is passed on without its source lines and links. Pure.
 */
export function factsOnly(research: string, max = LETTER_FACTS): string {
  const text = String(research ?? '').trim()
  if (!text || /^\W*NO FACTS\W*$/i.test(text)) return ''
  const facts = [...text.matchAll(/^\s*(?:[-*]\s*|\d+[.)]\s*)?\**FACT\**\s*:\**\s*(.+)$/gim)].map((m) => m[1].replace(/\*\*/g, '').replace(/\s*\[[^\]]*\]\([^)]*\)/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean)
  if (facts.length) return facts.slice(0, max).map((f) => `- ${f}`).join('\n')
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
export async function pieceResearch(
  topicText: string,
  bullets: string[],
  voice: VoiceVars,
  usage: UsageRecorder,
  /** Facts an earlier search of this issue returned: this search is to find others. */
  alreadyHave = '',
  /** How many facts to ask for at most. */
  wanted = LETTER_FACTS,
): Promise<{ facts: string; full: string }> {
  const row = await resolvePromptByKey(RESEARCH_KEY).catch(() => null)
  if (row?.isActive) {
    const angles = bullets.map((b) => b?.trim()).filter(Boolean)
    const found = await runNewsletterPrompt(
      RESEARCH_KEY,
      { topic: topicText, angles: angles.length ? angles.map((a) => `- ${a}`).join('\n') : '- (none given)', industry: voice.industry, specialization: voice.specialization, who: voice.targetAudience, alreadyHave: alreadyHave.trim() || '(nothing yet)', howMany: IN_WORDS[wanted] ?? String(wanted) },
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
    imagePlan: inputs.imagePlan ?? '',
    // For a prompt row that still carries the block the letter used to get (between a deploy and the row update):
    // it reads as "no notes", which is what the letter is given now.
    practiceOffers: '(no notes on record: describe no visit, session or service)',
    research: research || NO_RESEARCH,
    checkNotes: notes,
  }
}

/** What the check of a letter compares it against: everything the writer was given. Pure. */
export function letterSources(inputs: LetterInputs, research: string, restrictions = ''): CheckSources {
  return {
    pieceKind: 'a personal letter from the owner of the practice to the people on its email list',
    author: inputs.author,
    practice: inputs.practice,
    practiceFacts: inputs.practiceFacts,
    // The letter is not given the practice's notes on how a visit goes (Veit, 2026-12-21: "never"), so the check
    // has no source for such a sentence either and turns it down.
    practiceOffers: '',
    material: inputs.material.text,
    voiceCard: inputs.voiceCard,
    signatureLine: inputs.signatureLine,
    research,
    restrictions,
  }
}

interface LetterJson {
  article_title?: string
  article_teaser?: string
  article_tldr?: string
  article_body?: string
}

/** A newsletter piece with how its check went and the research it rests on (kept with the piece for whoever reviews a held issue). */
export type CheckedArticle = NewsletterArticle & { check?: PieceCheck; research?: string; /** How often the client has had the piece written again (generate.ts: MAX_FLAGGED_REGENERATIONS). */ regenerations?: number }

export interface LetterOptions {
  /**
   * Whether the writer thinks before it writes. The default is that it does: on ten topics written both ways from
   * the same brief (staging, 2026-12-16), eight letters passed the check at the first go with thinking, three
   * without, and the longest paragraph averaged 52 words against 74. The output limit is raised with it, since
   * thinking counts against it.
   */
  thinking?: 'off' | 'adaptive'
  /**
   * The research this issue already holds for the letter (the full answer of its search, as stored with the
   * piece). A letter that is written AGAIN for the same issue rests on it: no second search, and the same facts
   * as the 'Did You Know?' and tips sections, which were written from it (Veit, 2026-12-18: "it doesn't make
   * sense to run a new research and then have different facts for the same newsletter issue").
   */
  research?: string
}

/** Stored research as a search result, where it still holds a fact; null where a new search is needed. Pure. */
export function storedResearch(full: string | null | undefined): { facts: string; full: string } | null {
  const text = String(full ?? '').trim()
  const facts = text ? factsOnly(text) : ''
  return facts ? { facts, full: text } : null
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
 * required. A letter that failed its check twice is still returned, with `check.passed === false`: it is kept
 * with its errors for the client to regenerate or edit.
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
  // Up to ten facts on the newsletter's topic in the one search: six for this letter, all of them for the small sections.
  const kept = storedResearch(opts.research)
  const [research, restrictions] = await Promise.all([kept ?? pieceResearch(topicText, bullets, voice, usage, '', ISSUE_FACTS), advertisingRules(voice.industry)])
  const write = (notes: string) => writeLetter(letterVars(topicText, bullets, voice, inputs, research.facts, notes), imageKey, usage, opts)

  let letter: Awaited<ReturnType<typeof writeLetter>>
  let check: PieceCheck | undefined
  if (await checkOn()) {
    // One or two errors that sit in a sentence are repaired in place before the letter is written again (piece-check.ts).
    const checked = await writeChecked(write, letterSources(inputs, research.facts, restrictions), usage, { repair: true })
    letter = checked.piece
    check = checked.check
  } else {
    letter = await write('')
  }
  if (!letter.body.trim()) throw new Error(`"${LETTER_SYSTEM_KEY}" returned a letter without a body`)

  const imageUrl = await articleImage(letter.teaser || topicText, voice, imageKey, usage)
  return { ...letter, imageUrl, ...(check ? { check } : {}), research: research.full }
}

/**
 * The subject line and the preview text, written FROM THE LETTER (Veit, 2026-12-16: "take from letter and make
 * sure these are not illegal claims"). Until now a small model wrote both from the topic alone, in the voice the
 * letter was built to leave behind: "Explore the science", "balance cortisol", "power deep cellular recovery".
 * They are the first thing a subscriber sees, and they promised what no letter said.
 */
export const SUBJECT_SYSTEM_PROMPT = `You write the subject line and the preview text of the email that carries this week's letter from {{author}} of {{practice}}. They are the two lines a subscriber sees in the inbox before deciding whether to open.

Both come from the letter, and from nothing else.
- The subject line carries the letter's one idea or its opening moment, the way {{author}} would say it to a friend. 30 to 55 characters, sentence case, no emoji and no exclamation mark.
- The preview text continues the thought and gives a second reason to open, without repeating the subject line. 60 to 100 characters.
- Make the reader curious about something the letter really delivers, and promise nothing it does not contain.
- Promise or imply no health result: nothing about curing, fixing, healing, relieving, preventing, resetting or boosting anything, and none of 'science-backed', 'proven', 'protocol' or 'secret'. No figures and no prices.
- Plain words. Single quotes, never double quotes, inside the two texts. No em dashes or en dashes. {{spelling}} English spelling.

Output STRICT JSON only (no markdown fences, no commentary), with standard double quotes around every key and every value, in EXACTLY this shape:
{"subject_line": "...", "preview_text": "..."}`

export const SUBJECT_USER_PROMPT = `THE LETTER
TITLE: {{title}}
TEASER: {{teaser}}
BODY:
{{body}}
{{checkNotes}}
Write the subject line and the preview text. Output STRICT JSON only, in the shape the system instructions define.`

/** Both prompt rows exist and are active: the subject line and the preview text are written from the letter. */
export async function subjectFromLetterOn(userId?: string | null): Promise<boolean> {
  const [sys, usr] = await Promise.all([
    resolvePromptByKey(SUBJECT_SYSTEM_KEY, { userId: userId ?? undefined }).catch(() => null),
    resolvePromptByKey(SUBJECT_USER_KEY, { userId: userId ?? undefined }).catch(() => null),
  ])
  return !!sys?.isActive && !!usr?.isActive
}

/** The first sentence of a text, for a preview line. Pure. */
export function firstSentence(text: string, max = 110): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  const first = clean.split(/(?<=[.!?])\s+/)[0] ?? ''
  return first.length <= max ? first : first.slice(0, max).replace(/\s+\S*$/, '')
}

/**
 * The letter's own title and the first sentence of its teaser: both went through the letter's check, so they are
 * what the email carries when nothing better passes. Pure.
 */
export function subjectFallback(letter: { title: string; teaser: string }): { subjectLine: string; previewText: string } {
  return { subjectLine: letter.title.trim(), previewText: firstSentence(letter.teaser) }
}

/**
 * Subject line and preview text for the email that carries this letter. They are checked like the letter (against
 * the letter itself: they may say only what it says); a pair that fails is written once more, and when that fails
 * too the letter's own title and first teaser sentence are used. Never throws, and never holds an issue.
 */
export async function letterSubject(
  letter: { title: string; teaser: string; body: string },
  inputs: LetterInputs,
  research: string,
  industry: string,
  usage: UsageRecorder,
): Promise<{ subjectLine: string; previewText: string; from: 'letter' | 'fallback' }> {
  const fallback = { ...subjectFallback(letter), from: 'fallback' as const }
  try {
    const write = async (notes: string) => {
      const out = await runNewsletterWriterJson<{ subject_line?: string; preview_text?: string }>(SUBJECT_SYSTEM_KEY, SUBJECT_USER_KEY, {
        author: inputs.author,
        practice: inputs.practice,
        spelling: inputs.spelling,
        title: letter.title,
        teaser: letter.teaser,
        body: plainText(letter.body),
        checkNotes: notes,
      })
      await usage.record(out.response)
      return {
        title: (await sanitizeDashesText(out.data.subject_line ?? '', { surface: 'nl_subject' })).trim(),
        teaser: (await sanitizeDashesText(out.data.preview_text ?? '', { surface: 'nl_preview' })).trim(),
        body: '',
      }
    }
    if (!(await checkOn())) {
      const pair = await write('')
      return pair.title ? { subjectLine: pair.title, previewText: pair.teaser, from: 'letter' } : fallback
    }
    const sources: CheckSources = {
      ...letterSources(inputs, research, await advertisingRules(industry)),
      pieceKind: 'the subject line (given as TITLE) and the preview text (given as TEASER) of the email that carries the letter below; they may say only what that letter says, and there is no body',
      material: `THE LETTER THE EMAIL CARRIES\n${letter.title}\n${plainText(letter.body)}`,
    }
    const { piece, check } = await writeChecked(write, sources, usage)
    if (check.passed && piece.title) return { subjectLine: piece.title, previewText: piece.teaser, from: 'letter' }
    logger.warn({ check }, '[newsletter/letter] subject line and preview text did not pass: using the letter\'s own title and teaser')
    return fallback
  } catch (err) {
    logger.warn({ err }, '[newsletter/letter] subject line and preview text could not be written: using the letter\'s own title and teaser')
    return fallback
  }
}
