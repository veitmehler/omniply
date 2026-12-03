/**
 * The author's spoken words from talks and interviews (Veit, 2026-12-03: "She wants to sound more like her
 * spoken words than like the website, and so she should").
 *
 * A profile used to rest on the seven onboarding answers and one written piece. For an author whose piece
 * is the outline of a talk, the writer was shown the outline, notes to herself included ("Warm, intimate.
 * Take your time."), and wrote solemnly. Here the same talk is taken as it was spoken, and freer speech
 * from interviews is added beside it.
 *
 * Everything that is not the author's wording is taken out before anything reads the text:
 *   - caption marks: "[music]", "[applause]", "(laughs)", ">>", time codes, speaker labels;
 *   - directions to the speaker in a script: "[PAUSE. Move to the easel]", "(SHOW)", "Take your time.";
 *   - the other person in an interview. A model points at passages the author spoke; code cuts them out
 *     of the transcript word for word, and a passage it cannot find is not used.
 * Old captions have no punctuation. A model may add punctuation and capitals to a passage; code checks
 * that not one word changed, and the passage is dropped when one did.
 */
import { slicePassage } from './profile'

const decodeEntities = (s: string) => s.replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')

/** A WebVTT caption file as running text. Rolling captions repeat each line; every line is kept once. */
export function captionsToText(vtt: string): string {
  const lines: string[] = []
  for (const raw of vtt.split(/\r?\n/)) {
    if (!raw.trim() || raw.includes('-->') || /^(WEBVTT|Kind:|Language:|NOTE\b|STYLE\b)/.test(raw) || /^\d+$/.test(raw.trim())) continue
    const t = decodeEntities(raw.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim()
    if (!t) continue
    const last = lines[lines.length - 1]
    if (last && (t === last || last.endsWith(t))) continue
    lines.push(t)
  }
  return lines.join(' ')
}

const BACKCHANNEL = new Set(
  'yeah yes yep yup okay ok right mhm mm hmm hm hi hello hey thanks thank you i agree agreed exactly wow nice woo whoo woohoo sure totally absolutely for there go got it love that amazing cool great oh ah uh huh no way really true so good'.split(' '),
)
const isBackchannel = (turn: string): boolean => {
  const words = turn.toLowerCase().match(/[a-z']+/g) ?? []
  return words.length > 0 && words.length <= 4 && words.every((w) => BACKCHANNEL.has(w))
}

/**
 * Captions mark each change of speaker with ">>". A turn that is only a "Yeah.", an "I agree." or an outcry
 * is the listener, or the room ("Woo!" before the applause): it is nobody's wording and goes, whoever said it.
 * Without this, the host's "Yeah." lands in the middle of the author's sentence once the marks are removed.
 */
export function dropBackchannels(text: string): string {
  if (!/>{2,}|&gt;&gt;/.test(text)) return text
  return decodeEntities(text)
    .split(/>{2,}/)
    .filter((turn) => !isBackchannel(turn.replace(/\[[^\]\n]{0,240}\]/g, ' ')))
    .join(' >> ')
}

/** Marks a caption or a transcript adds: sounds, the change of speaker, time codes, a name before a colon at a line start. */
export function stripCaptionMarks(text: string): string {
  return decodeEntities(text)
    .replace(/\[[^\]\n]{0,240}\]/g, ' ')
    .replace(/\((?:laugh(?:s|ter|ing)?|applause|music|cheer(?:s|ing)?|pause|inaudible|crosstalk|sighs?|chuckles?|clears throat)[^)\n]{0,40}\)/gi, ' ')
    .replace(/>{2,}/g, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?\b(?!\s*(?:a\.?m|p\.?m)\b)/gi, ' ')
    .replace(/^[ \t]*(?:[A-Z][A-Za-z.'-]{1,20}(?:[ \t][A-Z][A-Za-z.'-]{1,20}){0,2}|SPEAKER[ \t]*\d*|HOST|GUEST|INTERVIEWER)[ \t]*:[ \t]+/gm, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([,.!?;:])/g, '$1')
    .trim()
}

/**
 * A note to oneself in a script or an outline, not in brackets: a short order about how to deliver the next
 * lines. Recognized by what it is about (pace, the room, the stage, the slides), never by its being short.
 */
const STAGE_NOTE_RE = new RegExp(
  '^(?:' +
    [
      // Pace.
      String.raw`(?:long |short |brief )?(?:pause|beat)(?: here| for [\w ]{1,24})?`,
      String.raw`take your time`,
      String.raw`slow down|slow here|slowly`,
      String.raw`don['’]t rush(?: it| this)?`,
      // Tone, named as two or more qualities ("Warm, intimate."). One word alone can be the author's own fragment.
      String.raw`(?:warm|intimate|soft|quiet|gentle|playful|light|serious|firm)(?:,? (?:and |but )?(?:warm|intimate|soft|quiet|gentle|playful|light|serious|firm))+`,
      // The room and the stage: always with what is on a stage, so that "Ask your doctor" is never one.
      String.raw`(?:ask|look(?: up)? at|scan|turn to|face|smile at|gesture (?:to|at)|point (?:to|at)) (?:the |a )?(?:room|audience|crowd|camera|balcony|front row|slide|screen|easel|host|moderator)\b[^.!?]{0,40}`,
      String.raw`(?:walk|move|step) (?:to|toward|towards|across|forward|back)\b[^.!?]{0,40}`,
      String.raw`wait for (?:the )?(?:laugh|laughter|applause|room|answer|hands)\b[^.!?]{0,30}`,
      String.raw`hold for [\w ]{1,20}`,
      String.raw`let (?:it|that|this) land`,
      String.raw`(?:really )?(?:get|let) them (?:feel(?:ing)?|think(?:ing)?|laugh(?:ing)?|find|sit|settle)\b[^.!?]{0,60}`,
      String.raw`show (?:the )?(?:slide|image|photo|chart)\b[^.!?]{0,30}`,
      String.raw`click|next slide|advance`,
      String.raw`(?:eye contact|house lights|lights (?:up|down))[^.!?]{0,40}`,
    ].join('|') +
    ')[.:!]?$',
  'i',
)

/** Is this sentence a direction to the speaker? Words spoken TO the audience ("Show of hands.") are not: only orders ABOUT delivery. */
export const isStageNote = (sentence: string): boolean => {
  const s = sentence.trim().replace(/^["“(]+|["”)]+$/g, '')
  return s.split(/\s+/).length <= 12 && STAGE_NOTE_RE.test(s)
}

/** A script or outline without its directions to the speaker. Only whole sentences are taken out. */
export function stripStageNotes(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const parts = line.split(/(?<=[.!?:]["”’)]?)\s+/)
      const kept = parts.filter((p) => !isStageNote(p))
      return kept.length === parts.length ? line : kept.join(' ')
    })
    .join('\n')
    .replace(/[ \t]{2,}/g, ' ')
}

const wordsOf = (s: string): string[] => s.toLowerCase().replace(/[‘’]/g, "'").match(/[a-z0-9']+/g) ?? []

/** The same words in the same order, whatever the punctuation and capitals. */
export function sameWords(a: string, b: string): boolean {
  const x = wordsOf(a)
  const y = wordsOf(b)
  return x.length === y.length && x.every((w, i) => w === y[i])
}

export const isUnpunctuated = (text: string): boolean => {
  const words = text.trim().split(/\s+/).length
  return words >= 40 && (text.match(/[.!?]/g) ?? []).length < words / 60
}

export function authorPassagesPrompt(author: string, title: string, transcript: string): string {
  return (
    `Below is the transcript of a conversation ("${title}") in which ${author} is the guest. It comes from automatic captions: there are no speaker names and there may be no punctuation.\n` +
    `Find passages spoken by ${author}, not by the host, in which they talk freely: explaining how they see something, joking, telling what they do in their own day.\n` +
    `Rules:\n` +
    `- Take a passage only when its content makes it certain that the guest is speaking: they talk about their own life, work and views. The host introduces, asks and reacts.\n` +
    `- Each passage is 40 to 150 words and is cut from inside ONE stretch of the guest's speech, with none of the host's words in it. Captions run both voices together: a "yeah", "right", "exactly" or "there you go" in the middle of the guest's speech is usually the host. End the passage before it or begin after it.\n` +
    `- No two passages share a sentence.\n` +
    `- Prefer passages that show how they talk: their energy, their humor, the pictures they reach for, how they turn to the listener.\n` +
    `- Leave out passages that recommend a product, a brand or a device, that name another person, that make a claim about a medicine, a hormone or a treatment, that tell people what to do with their body, or that generalize about men and women. These passages are kept for how the person sounds, not for what they advise. Good ground: how they came to what they do, a day of theirs, something that made them laugh, how they see their own work.\n` +
    `- Copy "starts" and "ends" character for character from the transcript.\n\n` +
    `TRANSCRIPT\n${transcript}\n\n` +
    `Return ONLY this JSON object, with 5 to 8 passages: {"passages": [{"starts": "<the first 8 words of the passage>", "ends": "<the last 6 words of the passage>"}, ...]}`
  )
}

/** Do two passages share a run of eight words? Then one repeats part of the other. */
function overlaps(a: string, b: string): boolean {
  const x = wordsOf(a)
  const grams = new Set<string>()
  for (let i = 0; i + 8 <= x.length; i++) grams.add(x.slice(i, i + 8).join(' '))
  const y = wordsOf(b)
  for (let i = 0; i + 8 <= y.length; i++) if (grams.has(y.slice(i, i + 8).join(' '))) return true
  return a.includes(b) || b.includes(a)
}

/** The passages the model pointed at, cut out of the transcript in the transcript's own words, up to a word budget. */
export function assembleAuthorPassages(rawJson: string, transcript: string, maxWords = 450): { passages: string[]; dropped: number } {
  let list: Array<Record<string, unknown>> = []
  try {
    const j = JSON.parse(rawJson.match(/\{[\s\S]*\}/)?.[0] ?? '{}') as { passages?: unknown }
    if (Array.isArray(j.passages)) list = j.passages as Array<Record<string, unknown>>
  } catch {
    list = []
  }
  const passages: string[] = []
  let dropped = 0
  let total = 0
  for (const p of list) {
    const text = slicePassage(transcript, String(p.starts ?? ''), String(p.ends ?? ''))
    const n = text ? text.split(/\s+/).length : 0
    if (!text || n < 30 || n > 190 || passages.some((x) => overlaps(x, text))) {
      dropped++
      continue
    }
    if (total + n > maxWords && passages.length) continue
    passages.push(text)
    total += n
  }
  return { passages, dropped }
}

export function punctuatePrompt(passage: string): string {
  return (
    `The passage below was spoken aloud and transcribed without punctuation. Add punctuation and capital letters so that it reads as the person said it. Change NO word: do not add, remove, correct or reorder a single word, and keep every "um", "like" and "you know" as it is. Use full stops, commas and question marks; use an exclamation mark only where the words themselves are an outcry.\n\n` +
    `PASSAGE\n${passage}\n\nReturn ONLY the punctuated passage.`
  )
}

/** The punctuated passage when not one word changed; otherwise null, and the passage is not used. */
export function acceptPunctuated(original: string, punctuated: string): string | null {
  const t = punctuated.trim().replace(/^["“]|["”]$/g, '')
  return sameWords(original, t) ? t : null
}

/** Any mark left that is not the author's wording: the last check before a profile is stored. */
export function leftoverMarks(text: string): string[] {
  return [...new Set([...(text.match(/\[[^\]\n]{0,60}\]|>{2,}|&gt;|\b\d{1,2}:\d{2}:\d{2}\b|\((?:laughs?|laughter|applause|music|pause)\)/gi) ?? [])])]
}
