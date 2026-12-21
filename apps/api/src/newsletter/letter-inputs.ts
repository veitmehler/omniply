/**
 * What the newsletter's feature piece, the letter from the owner, is given to work with (round 2 of the
 * newsletter rework, Veit 2026-12-15: "in newsletters, the personality must shine through... we write for
 * engagement").
 *
 * Until now the owner's personality reached the newsletter as one pasted style note, and the writer obeyed it in
 * every section of every issue: one clinic's note names two metaphors as examples, and nine issues used them 66
 * times. Everything here works on the INPUT side: per issue the letter gets one story or one opinion, one line of
 * the owner's it may use once, and a few sentences they really said. Nothing here rewrites finished text.
 */
import { prisma } from '@omniply/shared'
import type { VoiceProfile } from '../lib/voice/profile'
import { NO_SERVICE_NOTES, practiceServicesFor, speaksOfMoney, statesFree, withoutFree } from '../article-pipeline/practice-services'

export interface LetterMaterial {
  kind: 'story' | 'opinion' | 'myth' | 'none'
  text: string
}

/** One story or view the account holds, as the letter could be given it. `key` names it across issues. */
export interface MaterialCandidate extends LetterMaterial {
  key: string
}

export interface LetterInputs {
  author: string
  practice: string
  voiceCard: string
  material: LetterMaterial
  /** Everything the account holds that a letter could be built around, in the order of their turns (letter-material.ts picks among them). */
  candidates?: MaterialCandidate[]
  /** This letter's line of the issue's plan (issue-plan.ts), or nothing. */
  imagePlan?: string
  /** One line of the owner's for this issue, or ''. */
  signatureLine: string
  /** The owner's own "never" rules, taken from their style note, or ''. */
  ownRules: string
  practiceFacts: string
  /** What the practice offers and how a visit goes, in its own notes, with everything about money taken out; or ''. */
  practiceOffers: string
  spelling: 'American' | 'British'
  /** The style note for the other sections of the issue: the same note without its catchphrase examples. */
  styleForOtherSections: string
}

const PROHIBITION = /\b(never|avoid\w*|reject\w*|no|not|don't|do not|without|ever)\b/i
const SIGNATURE_CUE = /\b(metaphors?|phrases?|like|such as|signature|catchphrases?|sayings?|lines?)\b/i
const QUOTED = /["“]([^"”]{3,80})["”]/g
/** `like "a" or "b"`, with the dashes that often set such a list off. */
const EXAMPLE_LIST = /\s*[—–-]?\s*\b(?:like|such as|e\.g\.,?)\s+(?:["“][^"”]{3,80}["”]\s*(?:,|or|and)?\s*)+[—–-]?\s*/i

const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length

/**
 * Take the catchphrase examples out of a style note and return them as a list.
 *
 * A sentence counts as naming catchphrases when it quotes phrases of two to six words, speaks of metaphors,
 * phrases or the like, and forbids nothing: a quoted phrase in a "never" sentence is the opposite of a signature
 * line. A paragraph that starts with NEVER is returned separately as the owner's own rules. Pure.
 */
export function splitWritingStyle(style: string | null | undefined): { manner: string; signatures: string[]; never: string } {
  const signatures: string[] = []
  let never = ''
  const paragraphs = String(style ?? '').split(/\n{2,}/)
  const kept = paragraphs.map((paragraph) => {
    const m = paragraph.match(/^\s*NEVER\s*:\s*([\s\S]+)$/i)
    if (m) {
      never = m[1].replace(/\s+/g, ' ').trim()
      return paragraph
    }
    return paragraph
      .split(/(?<=[.!?])\s+/)
      .map((sentence) => {
        const phrases = [...sentence.matchAll(QUOTED)].map((q) => q[1].trim()).filter((p) => wordCount(p) >= 2 && wordCount(p) <= 6)
        if (!phrases.length || PROHIBITION.test(sentence) || !SIGNATURE_CUE.test(sentence)) return sentence
        signatures.push(...phrases)
        // Keep what the sentence says about manner; drop only the examples. A sentence that is nothing but examples goes.
        const without = sentence.replace(EXAMPLE_LIST, ' ').replace(/\s+([,.;])/g, '$1').replace(/\s{2,}/g, ' ').trim()
        return without !== sentence.trim() && wordCount(without) >= 4 ? without : ''
      })
      .filter(Boolean)
      .join(' ')
  })
  return { manner: kept.filter((p) => p.trim()).join('\n\n').trim(), signatures: [...new Set(signatures)], never }
}

/** The item for this issue: a different one each time, in a fixed order. Pure. */
export function rotate<T>(pool: T[], index: number): T | null {
  return pool.length ? pool[((index % pool.length) + pool.length) % pool.length] : null
}

/** A text without the sentences that name a price: no price ever reaches a writer. Pure. */
export function withoutPrices(text: string): string {
  return String(text ?? '')
    .split(/(?<=[.!?])\s+/)
    .filter((s) => !/[$€£]\s?\d|\b\d+(?:[.,]\d+)?\s?(?:dollars|usd|euros?|pesos)\b/i.test(s))
    .join(' ')
    .trim()
}

/**
 * What the practice says about itself, without prices and without "free", which is a price too (Veit, 2026-12-18):
 * a sentence that states it goes ("the first screen is free"), and before the thing it prices only the word goes
 * ("a free posture screen" becomes "a posture screen"). Only for texts about the practice: in the owner's own
 * stories "free" is rarely a price ("for the first time I felt free"), so those keep withoutPrices. Pure.
 */
export function withoutPricesOrFree(text: string): string {
  return withoutPrices(withoutFree(String(text ?? '')))
    .split(/(?<=[.!?])\s+/)
    .filter((s) => !statesFree(s))
    .join(' ')
    .trim()
}

/** The first whole sentences of a text, up to a length. Pure. */
export function excerpt(text: string, max: number): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  let out = ''
  for (const s of clean.split(/(?<=[.!?])\s+/)) {
    if ((out + ' ' + s).trim().length > max) break
    out = (out + ' ' + s).trim()
  }
  return out || clean.slice(0, max).replace(/\s+\S*$/, '') + '…'
}

interface Tagged {
  text: string
  topics: string[]
}

const COMMON = new Set(['about', 'after', 'again', 'before', 'being', 'between', 'could', 'every', 'first', 'their', 'there', 'these', 'thing', 'things', 'those', 'through', 'under', 'using', 'what', 'when', 'where', 'which', 'while', 'with', 'without', 'would', 'your', 'yours', 'that', 'this', 'from', 'into', 'like', 'make', 'more', 'most', 'need', 'over', 'some', 'than', 'them', 'they', 'week', 'weeks', 'have', 'help', 'helps', 'during', 'choosing', 'avoiding'])

/**
 * How well an item fits a topic: a tag of the item found in the topic counts double, and so the story bank's own
 * tags lead; beyond that, every distinct word of the topic (five letters or more, no everyday words) that the
 * item's own text contains counts once. `topicLower` is the topic text in lower case. Pure.
 */
export function fitScore(item: Tagged, topicLower: string): number {
  const tags = item.topics.reduce((n, t) => (t && topicLower.includes(t.toLowerCase()) ? n + 2 : n), 0)
  const text = item.text.toLowerCase()
  const words = [...new Set(topicLower.match(/[a-z]{5,}/g) ?? [])].filter((w) => !COMMON.has(w))
  return tags + words.reduce((n, w) => (text.includes(w) ? n + 1 : n), 0)
}

/**
 * Which item this issue gets, given every issue's topic so far (the last one is this issue).
 *
 * An item is not used again while most of the others have not had their turn: with six items, five issues pass
 * before one returns. Among the items that are free, the one that fits the topic best wins; among equals, the one
 * that has waited longest. Worked out afresh from the topics each time, so nothing has to be stored. Pure.
 */
export function pickInTurn<T extends Tagged>(items: T[], topics: string[]): T | null {
  if (!items.length || !topics.length) return null
  const rest = Math.min(items.length - 1, 8)
  const lastUsed = items.map(() => -1)
  let pick = 0
  topics.forEach((topic, issue) => {
    const hay = topic.toLowerCase()
    let best = -1
    let bestScore = -1
    items.forEach((item, k) => {
      if (lastUsed[k] >= 0 && issue - lastUsed[k] <= rest) return
      const score = fitScore(item, hay)
      if (score > bestScore || (score === bestScore && lastUsed[k] < lastUsed[best])) {
        best = k
        bestScore = score
      }
    })
    pick = best < 0 ? 0 : best
    lastUsed[pick] = issue
  })
  return items[pick]
}

export interface LetterSource {
  profile: VoiceProfile | null
  writingStyle: string | null
  pools: Record<string, unknown> | null
  storyBeats: string | null
  stories: Tagged[]
  brand: {
    organizationName?: string | null
    defaultAuthorName?: string | null
    businessDescription?: string | null
    organizationCountryCode?: string | null
    /** The owner's training and how they work (onboarding). */
    ourExperience?: string | null
    /** The practice's notes for its chat assistant: the one place its services are written down. */
    agentExtraKnowledge?: string | null
    /** The practice's own questions and answers: [{q, a}]. */
    clinicFaqs?: unknown
  }
}

const poolOf = (pools: Record<string, unknown> | null, key: string): string[] =>
  Array.isArray(pools?.[key]) ? (pools![key] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []

/**
 * An onboarding answer that holds several stories, each in its own paragraph ("The mistake: ... / The lesson that
 * cost me: ... / The proud moment: ..."), as its stories. A letter is built around one of them; handed all three,
 * the writer told one and bent the other two in. An answer of one paragraph, or with a short stray line, stays whole. Pure.
 */
export function splitStories(entry: string): string[] {
  const whole = String(entry ?? '').trim()
  const parts = whole.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
  return parts.length > 1 && parts.every((p) => p.length >= 120) ? parts : whole ? [whole] : []
}

/**
 * One story or one opinion for this issue, taken in turn (pickInTurn) from everything the account holds: its
 * stories (the story bank first, then the spoken-word profile, then the onboarding answers) and what the owner
 * holds, fights and keeps correcting. `topics` = every issue's topic so far, this issue last. Pure.
 *
 * The onboarding answer to "what should a patient tell a friend about you" (the `leadership` pool) is no letter
 * material: it is written about the owner in a patient's voice, and the writer turned it round into "I want you
 * to walk in believing...". It still shows how the owner talks (buildVoiceCard).
 */
type MaterialItem = Tagged & { kind: LetterMaterial['kind'] }

/** A short, stable name for a piece of material, so that an issue can note which one it used. Pure. */
export function materialKey(text: string): string {
  let h = 5381
  const t = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 400)
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) >>> 0
  return h.toString(36)
}

/** Everything the account holds that a letter could be built around: stories and views, taking turns. Pure. */
function materialItems(src: LetterSource): MaterialItem[] {
  type Item = MaterialItem
  const fromOnboarding = poolOf(src.pools, 'proof').length ? poolOf(src.pools, 'proof') : src.storyBeats ? [src.storyBeats] : []
  const stories: Item[] = (
    src.stories.length
      ? src.stories
      : src.profile?.stories.length
        ? src.profile.stories.map((s) => ({ text: s.text, topics: s.topics }))
        : fromOnboarding.flatMap(splitStories).map((text) => ({ text, topics: [] as string[] }))
  ).map((s) => ({ ...s, kind: 'story' as const }))
  const views: Item[] = src.profile?.beliefs.length
    ? src.profile.beliefs.map((b) => ({ text: b.statement, topics: b.topics, kind: b.kind === 'myth' ? ('myth' as const) : ('opinion' as const) }))
    : [
        ...poolOf(src.pools, 'opinion').map((text) => ({ text, topics: [] as string[], kind: 'opinion' as const })),
        ...poolOf(src.pools, 'belief_shift').map((text) => ({ text, topics: [] as string[], kind: 'myth' as const })),
      ]
  // Stories and views take turns in the order, so that equal candidates alternate between the two kinds.
  const all: Item[] = []
  for (let i = 0; i < Math.max(stories.length, views.length); i++) {
    if (stories[i]) all.push(stories[i])
    if (views[i]) all.push(views[i])
  }
  return all
}

/** The same, as the letter would be given each one (prices out, cut to length), with its key. Pure. */
export function materialCandidates(src: LetterSource): MaterialCandidate[] {
  const seen = new Set<string>()
  const out: MaterialCandidate[] = []
  for (const item of materialItems(src)) {
    const text = excerpt(withoutPrices(item.text), 900)
    const key = materialKey(text)
    if (!text.trim() || seen.has(key)) continue
    seen.add(key)
    out.push({ kind: item.kind, text, key })
  }
  return out
}

export function pickMaterial(src: LetterSource, topics: string[]): LetterMaterial {
  const chosen = pickInTurn(materialItems(src), topics)
  if (!chosen) return { kind: 'none', text: '' }
  return { kind: chosen.kind, text: excerpt(withoutPrices(chosen.text), 900) }
}

// ── Nothing about how a visit goes, and no sales talk about the trade, reaches the letter ─────────────────────
// Veit, 2026-12-21, on a letter about a cold neck that spent a hundred words on "a 30-visit plan sold on day one"
// and "my first visit is about 45 minutes": "The article should be about the content, not a pitch about the
// practice." Asked whether the letter may describe the practice's process where the topic is about a visit:
// "never".

const VISIT_PROCESS_RE =
  /\b(?:first|initial|new[- ]patient|every|each)\s+(?:visit|appointment|consult\w*|session|exam\w*|assessment)\b|\b\d+[- ]?(?:minutes?|mins?|hours?)\b|\b(?:forty[- ]five|thirty|sixty|ninety|twenty)[- ]minutes?\b|\b(?:visits?|sessions?|appointments?|consultations?|treatments?|adjustments?|exams?|examinations?)\s+(?:takes?|lasts?|runs?|begins?|starts?|includes?|consists?|is about|are about)\b|\b(?:his|her|our|my|the|their)\s+process\b|\bbefore\s+(?:any|we|I)\s+(?:treat\w*|adjust\w*|touch\w*)\b|\bmeasur\w+ before\b|\bx-?rays?\b|\bhealth history\b|\bfull history\b|\bcourse of care\b/i

const TRADE_TALK_RE =
  /\b(?:sold|sells?|selling|upsell\w*|oversold)\b|\b\d+[- ]visit\b|\bvisit plans?\b|\btreatment plans?\b|\bpackages?\b|\bgadgets?\b|\bcrack and bill\b|\bother (?:clinics?|practices?|chiropractors?|providers?|studios?|places)\b|\bthe industry\b|\bspent a fortune\b|\bquick[- ]fix promise\b|\bsalesm[ae]n\b/i

/** Does the sentence say how a visit, a session or an appointment at the practice goes? Pure. */
export function saysHowAVisitGoes(text: string): boolean {
  return VISIT_PROCESS_RE.test(String(text ?? ''))
}

/** Is the sentence talk about the trade: what others sell, how they bill, what is wrong with the industry? Pure. */
export function talksAboutTheTrade(text: string): boolean {
  return TRADE_TALK_RE.test(String(text ?? ''))
}

/** The text without the sentences that say how a visit goes. Pure. */
export function withoutVisitProcess(text: string): string {
  return String(text ?? '')
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !saysHowAVisitGoes(sentence))
    .join(' ')
    .trim()
}

/** A line of the owner's that shows how they talk without describing the practice or the trade. Pure. */
function showsOnlyTheVoice(text: string): boolean {
  return !saysHowAVisitGoes(text) && !talksAboutTheTrade(text)
}

/** A phone number (nine digits or more in one run of digits, spaces, dots, dashes and brackets), a web address or an e-mail address. */
export function carriesContact(text: string): boolean {
  if (/\bhttps?:\/\/\S+|\bwww\.\S+|[\w.+-]+@[\w-]+\.[a-z]{2,}|\b[\w-]+\.(?:com|org|net|io|co|health|clinic|care)\b/i.test(text)) return true
  for (const m of text.matchAll(/\+?\(?\d[\d\s().-]{7,}\d/g)) if (m[0].replace(/\D/g, '').length >= 9) return true
  return false
}

/** The practice's notes without the sentences that say how to reach or book it: the tips writer has no use for them. Pure. */
export function withoutContact(notes: string): string {
  return String(notes ?? '')
    .split(/\r?\n/)
    .map((line) => {
      if (!carriesContact(line)) return line
      const bullet = (line.match(/^\s*(?:[-*•]|\d+[.)])\s+/) ?? [''])[0]
      const sentences = line.slice(bullet.length).split(/(?<=[.!?])\s+/).filter((sentence) => !carriesContact(sentence))
      const kept = sentences.join(' ').trim()
      // What is left of such a line must still say something: "Questions?" alone does not, and neither does a
      // question of the practice's own list whose answer was the phone number ("How can I schedule an appointment?").
      const onlyQuestions = sentences.every((sentence) => /\?\s*$/.test(sentence))
      return kept.split(/\s+/).length >= 4 && !onlyQuestions ? `${bullet}${kept}` : null
    })
    .filter((line): line is string => line !== null)
    .join('\n')
    .trim()
}

/** A sentence that tells the reader how to book: "You can book by calling the office or online". */
const HOW_TO_BOOK_RE = /\bbook(?:ed|ing)?\s+(?:an?\s+|your\s+|the\s+)?(?:appointments?|visits?|sessions?|slots?|online|ahead|in advance|now|through|via|by)\b|\bbookings?\b|\bschedul\w*|\breservations?\b|\breserve (?:an?|your)\b/i

/** Questions a letter has no use for: where, when, how to book, who to call, what it costs. */
const FAQ_NOT_FOR_A_LETTER = /\b(?:insur\w*|health funds?|cancel\w*|reschedul\w*|schedul\w*|book\w*|park\w*|located|location|address|contact|e-?mail|phone|languages?|opening hours|outside|practitioners?|referral|respon\w+)\b/i
const MAX_FAQ_CHARS = 1800

/**
 * What the practice offers and how a visit there goes, from its own notes: the service sheet it keeps for its chat
 * assistant (prices, packages and memberships taken out in code, and the services this issue is not about in their
 * short form: practice-services.ts) and its own questions and answers about a visit. Nothing about money, booking
 * or opening hours comes through. The letter described a session from general research ("cotton clothing",
 * "I run the session"); now it is given the practice's own account and told to say nothing beyond it.
 *
 * Nothing about how to REACH or BOOK the practice comes through either (Veit, 2026-12-18): the demo clinic's own
 * answer to "How can I schedule an appointment?" handed every writer "by calling the office at 507-483-5331", and
 * a tip printed it. A question about scheduling is left out, so is a sentence of an answer that says how to book,
 * and no sentence with a phone number, a web address or an e-mail address is passed on. Pure.
 */
export function practiceNotes(sheet: string | null | undefined, faqs: unknown, about: string): string {
  const parts: string[] = []
  const services = practiceServicesFor(sheet, about)
  if (services && services !== NO_SERVICE_NOTES) parts.push(services)
  const lines: string[] = []
  let used = 0
  for (const f of Array.isArray(faqs) ? (faqs as Array<{ q?: unknown; a?: unknown }>) : []) {
    const q = typeof f?.q === 'string' ? withoutFree(f.q.replace(/\s+/g, ' ').trim()) : ''
    const answer = typeof f?.a === 'string' ? withoutFree(f.a.replace(/\s+/g, ' ').trim()) : ''
    if (!q || !answer || FAQ_NOT_FOR_A_LETTER.test(q) || speaksOfMoney(q)) continue
    const a = answer.split(/(?<=[.!?])\s+/).filter((sentence) => !speaksOfMoney(sentence) && !HOW_TO_BOOK_RE.test(sentence) && !carriesContact(sentence)).join(' ').trim()
    if (!a) continue
    const line = `- ${q} ${a}`
    if (used + line.length > MAX_FAQ_CHARS) break
    lines.push(line)
    used += line.length
  }
  if (lines.length) parts.push(`In the practice's own words:\n${lines.join('\n')}`)
  return withoutContact(parts.join('\n\n'))
}

/** How the owner sounds, for the writer: from the spoken-word profile where there is one, else from the style note and the onboarding answers. Pure. */
export function buildVoiceCard(src: LetterSource, author: string, index: number): string {
  const lines: string[] = []
  const p = src.profile
  if (p) {
    if (p.identity.role) lines.push(`How ${author} sees their own role: ${p.identity.role}.`)
    if (p.manner.reader) lines.push(`How they talk to people: ${p.manner.reader}`)
    const habits = p.manner.habits.slice(0, 4).map((h) => `- ${h.habit}${h.example ? ` (for example: '${excerpt(h.example, 160)}')` : ''}`)
    if (habits.length) lines.push(`Habits of speech:\n${habits.join('\n')}`)
    // Lines that describe a visit or the trade showed up in the letters word for word, "do not reuse" or not.
    const own = p.manner.ownWords.filter((w) => showsOnlyTheVoice(w?.text ?? ''))
    const said = [0, 1, 2].map((i) => rotate(own, index * 3 + i)).filter((w): w is NonNullable<typeof w> => !!w)
    const unique = [...new Map(said.map((w) => [w.text, w])).values()].map((w) => `- '${excerpt(w.text, 280)}'`)
    if (unique.length) lines.push(`Things ${author} really said. Match the rhythm and the nerve; do not reuse the sentences:\n${unique.join('\n')}`)
    return lines.join('\n\n')
  }
  const { manner } = splitWritingStyle(src.writingStyle)
  if (manner) lines.push(`A note on their style. Ignore anything in it about structure, headings, lists, length or how to end; those are set in this brief:\n${manner}`)
  const said = [...poolOf(src.pools, 'leadership'), ...poolOf(src.pools, 'framework'), ...poolOf(src.pools, 'opinion')].filter(showsOnlyTheVoice)
  const picks = [0, 1].map((i) => rotate(said, index * 2 + i)).filter((s): s is string => !!s)
  const unique = [...new Set(picks)].map((s) => `- '${excerpt(s, 280)}'`)
  if (unique.length) lines.push(`Things ${author} really said. Match the rhythm and the nerve; do not reuse the sentences:\n${unique.join('\n')}`)
  return lines.join('\n\n')
}

export function spellingFor(countryCode: string | null | undefined): 'American' | 'British' {
  return ['GB', 'UK', 'AU', 'NZ', 'IE', 'ZA', 'IN'].includes(String(countryCode ?? '').toUpperCase()) ? 'British' : 'American'
}

/** Everything the letter is given, from what the account holds. `topics` = every issue's topic so far, this issue last. Pure. */
export function buildLetterInputs(src: LetterSource, topics: string[]): LetterInputs {
  const index = Math.max(0, topics.length - 1)
  const author = src.profile?.author.name?.trim() || src.brand.defaultAuthorName?.trim() || src.brand.organizationName?.trim() || 'the owner'
  const practice = src.profile?.author.practice?.trim() || src.brand.organizationName?.trim() || 'the practice'
  const split = splitWritingStyle(src.writingStyle)
  const pool = src.profile?.manner.phrases.filter((x) => x?.trim()).length ? src.profile.manner.phrases.filter((x) => x?.trim()) : split.signatures
  const facts = [src.brand.businessDescription, src.brand.ourExperience, src.profile?.identity.stated]
    .filter((x): x is string => !!x?.trim())
    .map((x) => excerpt(withoutVisitProcess(withoutPricesOrFree(x)), 700))
    .filter((x) => x.trim())
  return {
    author,
    practice,
    voiceCard: buildVoiceCard(src, author, index),
    material: pickMaterial(src, topics),
    candidates: materialCandidates(src),
    signatureLine: rotate(pool, index) ?? '',
    ownRules: split.never,
    practiceFacts: facts.join('\n'),
    practiceOffers: practiceNotes(src.brand.agentExtraKnowledge, src.brand.clinicFaqs, topics[topics.length - 1] ?? ''),
    spelling: spellingFor(src.brand.organizationCountryCode),
    styleForOtherSections: split.manner,
  }
}

/** Read what the account holds and build the letter's inputs. `topics` = every issue's topic so far, this issue last. */
export async function loadLetterInputs(userId: string, topics: string[]): Promise<LetterInputs> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      accountId: true,
      settings: { select: { writingStyle: true } },
      brandSettings: { select: { organizationName: true, defaultAuthorName: true, businessDescription: true, organizationCountryCode: true, authorityPools: true, storyBeats: true, ourExperience: true, agentExtraKnowledge: true, clinicFaqs: true } },
    },
  })
  const [profileRow, stories] = await Promise.all([
    prisma.voiceProfile.findUnique({ where: { userId }, select: { profile: true } }).catch(() => null),
    user?.accountId
      ? prisma.clientStory.findMany({ where: { accountId: user.accountId }, select: { storyText: true, topicTags: true }, orderBy: { createdAt: 'asc' }, take: 200 }).catch(() => [])
      : Promise.resolve([]),
  ])
  const b = user?.brandSettings
  return buildLetterInputs(
    {
      profile: (profileRow?.profile as unknown as VoiceProfile | null) ?? null,
      writingStyle: user?.settings?.writingStyle ?? null,
      pools: (b?.authorityPools as Record<string, unknown> | null) ?? null,
      storyBeats: typeof b?.storyBeats === 'string' ? b.storyBeats : null,
      stories: stories.map((s) => ({ text: s.storyText, topics: s.topicTags })),
      brand: {
        organizationName: b?.organizationName,
        defaultAuthorName: b?.defaultAuthorName,
        businessDescription: b?.businessDescription,
        organizationCountryCode: b?.organizationCountryCode,
        ourExperience: b?.ourExperience,
        agentExtraKnowledge: b?.agentExtraKnowledge,
        clinicFaqs: b?.clinicFaqs,
      },
    },
    topics,
  )
}
