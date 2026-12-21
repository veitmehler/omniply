/**
 * The 'Joke Of The Day': told by nobody in particular (Veit, 2026-12-18: "we need to leave out any doctor speak from
 * the jokes. 'I tell my patients' shouldn't be in a joke. The joke should be neutral.").
 *
 * Eight of the 24 jokes in production's recent issues were told by a clinician: "My patient Dana told me...", "I've
 * seen patients create 47-tab spreadsheets...", "My fifty-year-old client asked...". Two causes. Production still
 * ran the first joke prompt, which ended "Match this voice: {{writingStyle}}", and that style is the practitioner's
 * own; the version without it (September) had only reached new databases, because the seed never overwrites a row.
 * And neither version said who tells the joke, while both opened with the practice's field.
 *
 * So the brief now says who tells it (an ordinary person, about everyday life), the practitioner's style is not in
 * it, and a joke that still speaks as a clinician is written once more and, failing that, left out with the reason
 * noted. The texts below are the source for the two prompt rows (nl_joke_system / nl_joke_user); rows that exist are
 * changed by the apply script.
 */
export const JOKE_SYSTEM_KEY = 'nl_joke_system'
export const JOKE_USER_KEY = 'nl_joke_user'

export const JOKE_SYSTEM_PROMPT = `You are a genuinely funny comedy writer producing a "Joke of the Day" for the email newsletter of a business in the {{industry}} field. Its readers: {{who}}.
Your jokes are written like Jim Gaffigan-style self-deprecating family humor. Clean, simple, observational humour.

WHO TELLS THE JOKE
An ordinary person tells it, about everyday life: their family, their own bad habits, their couch, their car, their inbox. The teller is never a doctor, chiropractor, therapist, coach, trainer or practice owner, and never speaks as one: no 'my patients', 'my clients', 'a patient told me', 'I tell people', 'in my office', 'at the clinic'. No patient, client, doctor or other practitioner appears in the joke. It gives no health advice, names no treatment and uses no clinical words. Anyone could tell it at the dinner table, and nobody could guess which business sent it.

Inside the texts use single quotes where a quotation mark is needed, never double quotes; the JSON itself keeps standard double quotes around every key and every value.

Output STRICT JSON only (no fences, no commentary), starting with { and ending with }, in EXACTLY this shape:
{"joke": "HTML — exactly two <p> paragraphs"}`

export const JOKE_USER_PROMPT = `Write a very funny joke with setup and payoff in 2 short paragraphs that relate to today's topic: {{topic}}. MUST BE: Actually funny, not corny!!
{{again}}{{imagePlan}}
Output STRICT JSON only in the shape defined by the system instructions.`

export const JOKE_AGAIN = `\nA first version was told by a practitioner or put a patient, a client or a practitioner in the joke. Write a different joke, told by an ordinary person about their own everyday life.\n`

const CLINICIAN_RE =
  /\bpatients\b|\b(?:my|our) (?:patient|clients?|practice|clinic|treatment room|waiting room)\b|\b(?:a|one|another) (?:patient|client) (?:of mine|told|asked|said|came|walked|once|recently|last)\b|\bI (?:always )?tell (?:my|people|everyone|every|them|folks)\b|\bas (?:a|your) (?:chiropractor|doctor|therapist|physio\w*|practitioner|coach|trainer)\b|\bI've seen (?:people|folks|clients)\b|\b(?:patient|client) (?:told|asked|said to) me\b|\b(?:my|our) [\w-]+ (?:patient|client) (?:told|asked|said|came|walked|is|was|has|had)\b/i

/** Does the joke speak as a clinician, or put a patient or client of the teller in it? Pure. */
export function speaksAsClinician(joke: string): boolean {
  return CLINICIAN_RE.test(String(joke ?? '').replace(/<[^>]+>/g, ' ').replace(/&#39;|&apos;|[‘’]/g, "'"))
}

export const JOKE_LEFT_OUT = 'the joke was told in a practitioner\'s voice in both versions, so it was left out'
