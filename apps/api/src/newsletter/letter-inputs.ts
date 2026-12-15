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

export interface LetterMaterial {
  kind: 'story' | 'opinion' | 'myth' | 'none'
  text: string
}

export interface LetterInputs {
  author: string
  practice: string
  voiceCard: string
  material: LetterMaterial
  /** One line of the owner's for this issue, or ''. */
  signatureLine: string
  /** The owner's own "never" rules, taken from their style note, or ''. */
  ownRules: string
  practiceFacts: string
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

/** The best topical match; among equals, and where nothing matches, a different one per issue. Pure. */
export function pickTagged(items: Tagged[], topicText: string, index: number): Tagged | null {
  if (!items.length) return null
  const hay = topicText.toLowerCase()
  const scored = items.map((item) => ({ item, score: item.topics.reduce((n, t) => (t && hay.includes(t.toLowerCase()) ? n + 1 : n), 0) }))
  const best = Math.max(...scored.map((s) => s.score))
  return rotate(scored.filter((s) => s.score === best).map((s) => s.item), index)
}

export interface LetterSource {
  profile: VoiceProfile | null
  writingStyle: string | null
  pools: Record<string, unknown> | null
  storyBeats: string | null
  stories: Tagged[]
  brand: { organizationName?: string | null; defaultAuthorName?: string | null; businessDescription?: string | null; organizationCountryCode?: string | null }
}

const poolOf = (pools: Record<string, unknown> | null, key: string): string[] =>
  Array.isArray(pools?.[key]) ? (pools![key] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []

/**
 * One story or one opinion for this issue. Issues alternate: a story, then an opinion or a myth, then a story.
 * Where an account has only one kind, every issue gets that kind. Stories come from the story bank first, then
 * from the spoken-word profile, then from the onboarding answers. Pure.
 */
export function pickMaterial(src: LetterSource, topicText: string, index: number): LetterMaterial {
  const stories: Tagged[] = src.stories.length
    ? src.stories
    : src.profile?.stories.length
      ? src.profile.stories.map((s) => ({ text: s.text, topics: s.topics }))
      : [...poolOf(src.pools, 'proof'), ...(src.storyBeats && !poolOf(src.pools, 'proof').length ? [src.storyBeats] : [])].map((text) => ({ text, topics: [] }))
  const views: Array<Tagged & { kind: 'opinion' | 'myth' }> = src.profile?.beliefs.length
    ? src.profile.beliefs.map((b) => ({ text: b.statement, topics: b.topics, kind: b.kind === 'myth' ? ('myth' as const) : ('opinion' as const) }))
    : [
        ...poolOf(src.pools, 'opinion').map((text) => ({ text, topics: [], kind: 'opinion' as const })),
        ...poolOf(src.pools, 'belief_shift').map((text) => ({ text, topics: [], kind: 'myth' as const })),
        ...poolOf(src.pools, 'leadership').map((text) => ({ text, topics: [], kind: 'opinion' as const })),
      ]
  const turn = Math.floor(index / 2)
  const story = pickTagged(stories, topicText, turn)
  const view = pickTagged(views, topicText, turn) as (Tagged & { kind: 'opinion' | 'myth' }) | null
  const first = index % 2 === 0 ? 'story' : 'view'
  const chosen = first === 'story' ? (story ? ({ kind: 'story', text: story.text } as const) : view) : view ?? (story ? ({ kind: 'story', text: story.text } as const) : null)
  if (!chosen) return { kind: 'none', text: '' }
  return { kind: chosen.kind, text: excerpt(withoutPrices(chosen.text), 900) }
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
    const said = [0, 1, 2].map((i) => rotate(p.manner.ownWords, index * 3 + i)).filter((w): w is NonNullable<typeof w> => !!w)
    const unique = [...new Map(said.map((w) => [w.text, w])).values()].map((w) => `- '${excerpt(w.text, 280)}'`)
    if (unique.length) lines.push(`Things ${author} really said. Match the rhythm and the nerve; do not reuse the sentences:\n${unique.join('\n')}`)
    return lines.join('\n\n')
  }
  const { manner } = splitWritingStyle(src.writingStyle)
  if (manner) lines.push(`A note on their style. Ignore anything in it about structure, headings, lists, length or how to end; those are set in this brief:\n${manner}`)
  const said = [...poolOf(src.pools, 'leadership'), ...poolOf(src.pools, 'framework'), ...poolOf(src.pools, 'opinion')]
  const picks = [0, 1].map((i) => rotate(said, index * 2 + i)).filter((s): s is string => !!s)
  const unique = [...new Set(picks)].map((s) => `- '${excerpt(s, 280)}'`)
  if (unique.length) lines.push(`Things ${author} really said. Match the rhythm and the nerve; do not reuse the sentences:\n${unique.join('\n')}`)
  return lines.join('\n\n')
}

export function spellingFor(countryCode: string | null | undefined): 'American' | 'British' {
  return ['GB', 'UK', 'AU', 'NZ', 'IE', 'ZA', 'IN'].includes(String(countryCode ?? '').toUpperCase()) ? 'British' : 'American'
}

/** Everything the letter is given, from what the account holds. Pure. */
export function buildLetterInputs(src: LetterSource, topicText: string, index: number): LetterInputs {
  const author = src.profile?.author.name?.trim() || src.brand.defaultAuthorName?.trim() || src.brand.organizationName?.trim() || 'the owner'
  const practice = src.profile?.author.practice?.trim() || src.brand.organizationName?.trim() || 'the practice'
  const split = splitWritingStyle(src.writingStyle)
  const pool = src.profile?.manner.phrases.filter((x) => x?.trim()).length ? src.profile.manner.phrases.filter((x) => x?.trim()) : split.signatures
  const facts = [src.brand.businessDescription, src.profile?.identity.stated].filter((x): x is string => !!x?.trim()).map((x) => excerpt(withoutPrices(x), 700))
  return {
    author,
    practice,
    voiceCard: buildVoiceCard(src, author, index),
    material: pickMaterial(src, topicText, index),
    signatureLine: rotate(pool, index) ?? '',
    ownRules: split.never,
    practiceFacts: facts.join('\n'),
    spelling: spellingFor(src.brand.organizationCountryCode),
    styleForOtherSections: split.manner,
  }
}

/** Read what the account holds and build the letter's inputs. `index` = how many issues this account had before this one. */
export async function loadLetterInputs(userId: string, topicText: string, index: number): Promise<LetterInputs> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      accountId: true,
      settings: { select: { writingStyle: true } },
      brandSettings: { select: { organizationName: true, defaultAuthorName: true, businessDescription: true, organizationCountryCode: true, authorityPools: true, storyBeats: true } },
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
      brand: { organizationName: b?.organizationName, defaultAuthorName: b?.defaultAuthorName, businessDescription: b?.businessDescription, organizationCountryCode: b?.organizationCountryCode },
    },
    topicText,
    index,
  )
}
