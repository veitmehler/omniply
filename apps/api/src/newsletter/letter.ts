/**
 * The newsletter's feature piece as a letter from the owner (round 2 of the newsletter rework; Veit, 2026-12-15:
 * the feature is rewritten as a letter, 500 to 650 words, "the personality must shine through").
 *
 * The old feature was built like a search article: outline → search-intent intro → FAQs → FAQ facts → two facts
 * per section → writer, with the owner's style pasted on at the end. The letter keeps two of the five research
 * steps (outline and facts; the research itself is reworked in round 3), drops the intro and the FAQ steps, and
 * hands the writer one story or opinion, one line of the owner's and how they really talk (letter-inputs.ts).
 * No plain-language pass runs on it: the brief asks for plain words, and that pass rewrites finished text.
 *
 * The letter is on only where both prompt rows exist (nl_letter_writer_system / nl_letter_writer_user). Without
 * them the feature piece is written as before, so a deploy alone changes nothing.
 */
import { resolvePromptByKey } from '../lib/prompt-resolver'
import { sanitizeDashesText } from '../lib/text/dash-sanitizer'
import { articleImage, type NewsletterArticle, type UsageRecorder, type VoiceVars } from './article'
import { runNewsletterPrompt, runNewsletterWriterJson } from './llm'
import type { LetterInputs } from './letter-inputs'

export const LETTER_SYSTEM_KEY = 'nl_letter_writer_system'
export const LETTER_USER_KEY = 'nl_letter_writer_user'

/** The two prompt rows, as applied to the database (scripts read them from here; this file is their source). */
export const LETTER_SYSTEM_PROMPT = `You are ghostwriting this week's letter from {{author}} of {{practice}} to the people on the practice's email list: {{who}}.

This is a letter from one person. It is not an article, not a health explainer and not a summary of research. People open it because they like hearing from {{author}}. It works when they read to the end and feel they know this person a little better. Teaching comes second.

HOW {{author}} SOUNDS
{{voiceCard}}

SHAPE
- One idea. The reader knows what it is by the third sentence.
- Build the letter around the PERSONAL MATERIAL in the brief where it fits this week's topic. Tell it or argue it the way {{author}} would across the front desk. Use what is there; add no events, people or details to it. Where it does not fit the topic, never bend it to fit: use only what truly connects, in a few sentences, and let the topic carry the rest.
- At most two facts from RESEARCH, each in plain words. No study names, journals, institutions, sample sizes or statistics terms. If no fact earns its place, use none.
- One thing the reader can do this week. Small and specific.
- The last sentence belongs to this letter alone: it lands the idea or turns to the reader. No stock sign-off. An invitation to come in only if the letter leads there on its own, and then one plain sentence.
- 500 to 650 words in the body. Shorter is fine. Longer is not.
- Plain paragraphs, no headings. At most one short list, and only for things the reader will actually do.

TONE
- First person singular, to one reader, as 'you'.
- Have an opinion and say it. Humor is welcome. So is saying what annoys you.
- State things. Do not hedge every claim, and do not write 'it's important to', 'studies show', 'research suggests' or 'experts say'.
- If the brief gives A LINE OF THEIR OWN, you may use it once, or leave it out. Use no other catchphrase or running metaphor more than once.

LINES YOU DO NOT CROSS
- No promise of a cure or a result, and no claim that this practice's care is safer or better than medical care.
- Nothing about the practice beyond PRACTICE FACTS: no session lengths, opening hours, equipment or staff details from your own knowledge. No prices, ever.
- No invented patients, clients or events. The only people in the letter are {{author}}, the reader and whoever the PERSONAL MATERIAL names.
- A number only when RESEARCH gives it, and never pinned on a named institution.
{{ownRules}}

MECHANICS
- {{spelling}} English spelling.
- No em dashes or en dashes; use commas, colons or separate sentences. Single quotes, never double quotes, inside the text. No words in capitals.
- None of these: 'in today's fast-paced world', 'unlock', 'delve', 'navigate', 'game-changer', 'elevate', 'journey', 'robust', 'tapestry'.

Output STRICT JSON only (no markdown fences, no commentary), in EXACTLY this shape:
{"article_title": "<=6 words, plain text, the idea and not the topic", "article_teaser": "~40 words plain text: the moment or the claim that makes someone open the letter. Do not summarize and do not resolve it.", "article_tldr": "~12 words plain text", "article_body": "HTML using ONLY <p>, <ul>, <ol>, <li>: no title, no headings"}`

export const LETTER_USER_PROMPT = `THIS WEEK'S TOPIC: {{topic}}
Angles you may draw on, where they serve the one idea:
- {{bullet1}}
- {{bullet2}}
- {{bullet3}}

PERSONAL MATERIAL ({{materialKind}}):
{{material}}

A LINE OF THEIR OWN (use once, or not at all): {{signatureLine}}

PRACTICE FACTS:
{{practiceFacts}}

RESEARCH (at most two of these facts, in plain words):
{{articleFacts}}

Write the letter. Output STRICT JSON only, in the shape the system instructions define.`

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

/** The variables the two letter prompts are filled with. Pure. */
export function letterVars(topicText: string, bullets: string[], voice: VoiceVars, inputs: LetterInputs, articleFacts: string): Record<string, string> {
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
    articleFacts,
  }
}

interface LetterJson {
  article_title?: string
  article_teaser?: string
  article_tldr?: string
  article_body?: string
}

/** Write the feature piece as a letter. Throws when the writer gives no usable answer: the feature piece is required. */
export async function generateLetter(
  topicText: string,
  bullets: string[],
  voice: VoiceVars,
  imageKey: string,
  usage: UsageRecorder,
  inputs: LetterInputs,
): Promise<NewsletterArticle> {
  const base = { industry: voice.industry, specialization: voice.specialization, who: voice.targetAudience, bullet1: bullets[0] ?? '', bullet2: bullets[1] ?? '', bullet3: bullets[2] ?? '' }

  // Research, as far as round 2 keeps it: an outline and the facts for it.
  const outline = await runNewsletterPrompt('nl_article_outline', { ...base, topic: topicText }, { useSearch: true })
  await usage.record(outline.response)
  const facts = await runNewsletterPrompt('nl_article_facts', { articleOutline: outline.content }, { useSearch: true })
  await usage.record(facts.response)

  const writer = await runNewsletterWriterJson<LetterJson>(LETTER_SYSTEM_KEY, LETTER_USER_KEY, letterVars(topicText, bullets, voice, inputs, facts.content))
  await usage.record(writer.response)

  const body = await sanitizeDashesText(writer.data.article_body ?? '', { imageKey, surface: 'nl_article_body' })
  const teaser = (await sanitizeDashesText(writer.data.article_teaser ?? '', { imageKey, surface: 'nl_article_teaser' })).trim()
  const imageUrl = await articleImage(teaser || topicText, voice, imageKey, usage)

  return {
    title: (await sanitizeDashesText(writer.data.article_title ?? topicText, { imageKey, surface: 'nl_article_title' })).trim(),
    teaser,
    tldr: (await sanitizeDashesText(writer.data.article_tldr ?? '', { imageKey, surface: 'nl_article_tldr' })).trim(),
    body,
    imageUrl,
  }
}
