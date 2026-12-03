/**
 * The author's spoken words from talks and interviews (2026-12-03): what is taken out before anything reads
 * them, and what a profile takes from them.
 */
import { describe, it, expect } from 'vitest'
import { acceptPunctuated, assembleAuthorPassages, captionsToText, dropBackchannels, isStageNote, isUnpunctuated, leftoverMarks, sameWords, stripCaptionMarks, stripStageNotes } from '../spoken'
import { assembleProfile, cleanSpoken, mergeProfiles, prepareMaterial, profilePrompt, type AuthorMaterial } from '../profile'
import { renderAuthorVoice, renderAuthorVoiceShort } from '../render'

const VTT = `WEBVTT
Kind: captions
Language: en

00:00:19.760 --> 00:00:22.110 align:start position:0%
[music]
&gt;&gt; How<00:00:19.920><c> many</c><00:00:20.480><c> of</c><00:00:20.720><c> you</c>

00:00:22.110 --> 00:00:22.120 align:start position:0%
&gt;&gt; How many of you
 

00:00:22.120 --> 00:00:24.630 align:start position:0%
&gt;&gt; How many of you
have a person who is a joy?

00:12:39.000 --> 00:12:41.000 align:start position:0%
You just might live a little longer. &gt;&gt; Woo! &gt;&gt; [applause] [cheering]
`

describe('a caption file becomes the words that were said', () => {
  it('reads rolling captions once and keeps the speaker marks for the next step', () => {
    expect(captionsToText(VTT)).toBe('[music] >> How many of you have a person who is a joy? You just might live a little longer. >> Woo! >> [applause] [cheering]')
  })
  it('drops what the room or the listener threw in, then every mark', () => {
    const text = stripCaptionMarks(dropBackchannels(captionsToText(VTT)))
    expect(text).toBe('How many of you have a person who is a joy? You just might live a little longer.')
    expect(leftoverMarks(text)).toEqual([])
  })
  it('takes a host\'s "Yeah." out of the middle of a sentence, and keeps a short turn that says something', () => {
    const t = 'So, my favorite bio hack is surfing >> right now because it gets me up in the morning. >> Yeah. >> With the sunrise. >> I agree. >> It gets me moving.'
    expect(stripCaptionMarks(dropBackchannels(t))).toBe('So, my favorite bio hack is surfing right now because it gets me up in the morning. With the sunrise. It gets me moving.')
  })
  it('removes sounds in round brackets, time codes and a speaker name at a line start, and leaves a time of day', () => {
    expect(stripCaptionMarks('DASHA: It was (laughs) bonkers at 00:12:31 honestly.\nHOST: Right.\nWe open at 10:00 a.m. every day.')).toBe('It was bonkers at honestly.\nRight.\nWe open at 10:00 a.m. every day.')
    expect(leftoverMarks('fine [PAUSE] here >> and 00:01:02 (laughs)')).toEqual(['[PAUSE]', '>>', '00:01:02', '(laughs)'])
  })
})

describe('directions to the speaker in a script', () => {
  const OUTLINE =
    'Warm, intimate. Get them feeling before they think. Take your time.\n' +
    'Ask the room: "How many of you had a person in your life who was just... a light?" Pause. Really let them find the face.\n' +
    '"For me, that was my grandmother."\n' +
    'My grandmother was one of those ladies who looked like she had everything figured out. Show of hands.'
  it('recognizes an order about delivery and not a line said to the room', () => {
    for (const s of ['Warm, intimate.', 'Take your time.', 'Pause.', 'Get them feeling before they think.', 'Ask the room:', 'Slow down.', 'Long pause here.', 'Next slide.', 'Look up at the balcony.', 'Really let them find the face.', "Don't rush it."])
      expect(isStageNote(s), s).toBe(true)
    for (const s of ['Show of hands.', 'My grandmother was a maverick.', 'Take your time with breakfast, and the rest of the morning follows.', 'Ask your doctor before you change a medication.', 'Warm water helps.', 'Slow mornings changed my life.', 'Light.', 'Breathe.', 'Walk every morning.', 'Let them go.'])
      expect(isStageNote(s), s).toBe(false)
  })
  it('takes them out of the piece before the profile is built, bracketed or not', () => {
    const m = prepareMaterial({ author: { name: 'A', practice: 'Whealth Recovery Center', industry: 'x', location: 'y' }, brand: {}, answers: {}, sample: { text: OUTLINE + '\n[PAUSE. Move to the easel] The apartment. The salary.' } })
    const t = m.sample!.text
    expect(t).not.toMatch(/Warm, intimate|Take your time|Get them feeling|Ask the room|Pause|PAUSE|easel|find the face/)
    expect(t).toContain('"How many of you had a person in your life who was just... a light?"')
    expect(t).toContain('My grandmother was one of those ladies')
    expect(t).toContain('Show of hands.')
    expect(t).toContain('The apartment. The salary.')
    expect(stripStageNotes('One line.\nAnother line.')).toBe('One line.\nAnother line.')
  })
})

describe('passages from an interview are the author\'s, word for word', () => {
  const T = 'welcome back to the show my guest is here again thank you i like that so i moved down to the dominican republic to go kite surfing and i fell in love with the place and the people and the pace of life and how stress really does not exist down there in the same way and so i started inviting my friends to come down and that is amazing tell us more'
  it('cuts what the model points at out of the transcript and refuses what is not there', () => {
    const raw = JSON.stringify({ passages: [{ starts: 'so i moved down to the dominican republic', ends: 'my friends to come down' }, { starts: 'i never said these eight words at all', ends: 'not in the transcript anywhere' }, { starts: 'i fell in love with the place and', ends: 'in the same way' }] })
    const r = assembleAuthorPassages(raw, T)
    expect(r.passages).toHaveLength(1)
    expect(r.passages[0].startsWith('so i moved down')).toBe(true)
    // One was invented, one repeats part of the first.
    expect(r.dropped).toBe(2)
  })
  it('accepts punctuation only when not one word changed', () => {
    const p = 'so i moved down to the dominican republic and i fell in love'
    expect(acceptPunctuated(p, 'So I moved down to the Dominican Republic, and I fell in love.')).toBe('So I moved down to the Dominican Republic, and I fell in love.')
    expect(acceptPunctuated(p, 'So I moved to the Dominican Republic, and I fell in love.')).toBeNull()
    expect(acceptPunctuated(p, 'So I moved down to the Dominican Republic and fell in love.')).toBeNull()
    expect(sameWords("it's the pace", 'It’s the pace!')).toBe(true)
    expect(isUnpunctuated(T)).toBe(true)
    expect(isUnpunctuated('How many of you have a person in your life who is a joy? Who is a light? Show of hands. For me, that was my grandma. My babushka. My grandma was a maverick. She was a trickster. She would hold court in the apartment complex and ask who was dating whom.')).toBe(false)
  })
  it('cleans a restart of two or three words like a stammer', () => {
    expect(cleanSpoken('the stress that we experience in the, in the, in the States, um, is different')).toBe('the stress that we experience in the States, is different')
    expect(cleanSpoken('she had had two hip replacements and more and more and more work')).toBe('she had had two hip replacements and more and more and more work')
  })
})

describe('a profile built with spoken material', () => {
  const m: AuthorMaterial = prepareMaterial({
    author: { name: 'Dana Example', practice: 'Whealth Recovery Center', industry: 'Wellness', location: 'Cabarete' },
    brand: {},
    answers: { q_line: 'I refuse to compromise on integrity. If I know that something works, I will suggest it.' },
    sample: null,
    spoken: [
      { title: 'A talk', year: 2026, current: true, text: '[music] >> The offset to fear is joy. The offset to fear is love. Seven microjoys. Seven little moments. My grandma was a maverick. She was a trickster. She would hold court in the apartment complex and ask who was dating whom, every single day of her life. >> Woo! >> [applause]' },
      { title: 'An older interview', year: 2021, current: false, text: 'I used to think that every woman should fast for three days a month, right? It gets me moving, gets me grooving, and that is honestly the whole secret of my mornings out on the water with my friends.' },
    ],
    spellings: { microjoys: 'micro-joys' },
  })
  const raw = JSON.stringify({
    role: 'guide',
    beliefs: [
      { kind: 'stands_for', quote: 'The offset to fear is joy. The offset to fear is love.', topics: ['fear'] },
      { kind: 'stands_for', quote: 'every woman should fast for three days a month', topics: ['fasting'] },
    ],
    stories: [{ kind: 'own', starts: 'My grandma was a maverick. She was a trickster.', ends: 'every single day of her life', topics: ['family'] }],
    habits: [{ habit: 'Ends a statement with "right?"', example: 'every woman should fast for three days a month, right?', where: 'anywhere', seen: 2 }],
    phrases: ['gets me moving, gets me grooving', 'micro-joys'],
    opening: null,
    closing: null,
    reader: 'as you',
  })
  const p = assembleProfile(m, raw)

  it('cleans the transcripts and writes the author\'s own spelling', () => {
    expect(m.spoken![0].text.startsWith('The offset to fear is joy.')).toBe(true)
    expect(m.spoken![0].text).toContain('Seven micro-joys.')
    expect(m.spoken![0].text).not.toMatch(/Woo|music|applause|>>/)
  })
  it('takes beliefs and stories only from what still stands, and manner from everything', () => {
    expect(p.beliefs.map((b) => b.statement)).toEqual(['The offset to fear is joy. The offset to fear is love.'])
    expect(p.basis.dropped.some((d) => d.startsWith('belief from earlier material'))).toBe(true)
    expect(p.stories).toHaveLength(1)
    expect(p.manner.habits).toHaveLength(1)
    expect(p.manner.phrases).toEqual(['gets me moving, gets me grooving', 'micro-joys'])
    expect(p.manner.ownWords.filter((w) => w.source === 'spoken').map((w) => w.title)).toEqual(['A talk, 2026', 'An older interview, 2021'])
  })
  it('merges two readings of the same material into one portrait without saying a thing twice', () => {
    const second = assembleProfile(
      m,
      JSON.stringify({
        role: 'guide',
        beliefs: [{ kind: 'stands_for', quote: 'The offset to fear is joy.', topics: ['fear'] }, { kind: 'line', quote: 'I refuse to compromise on integrity.', topics: ['integrity'] }],
        stories: [{ kind: 'own', starts: 'My grandma was a maverick. She was a trickster.', ends: 'every single day of her life', topics: ['family'] }],
        habits: [],
        phrases: ['micro-joys', 'hold court'],
        reader: 'as you',
      }),
    )
    const merged = mergeProfiles([p, second])
    expect(merged.beliefs.map((b) => b.statement)).toEqual(['The offset to fear is joy. The offset to fear is love.', 'I refuse to compromise on integrity.'])
    expect(merged.stories).toHaveLength(1)
    expect(merged.manner.phrases).toEqual(['gets me moving, gets me grooving', 'micro-joys', 'hold court'])
    expect(mergeProfiles([p])).toBe(p)
  })
  it('tells the builder which material is current', () => {
    const prompt = profilePrompt(m)
    expect(prompt).toContain('[CURRENT] "A talk" (2026)')
    expect(prompt).toContain('[EARLIER, for how they talk only] "An older interview" (2021)')
    expect(prompt).toContain('never a belief or a story')
  })
  it('shows the writer the spoken words as the author at ease, and the sentence fixer the conversation first', () => {
    const full = renderAuthorVoice(p)
    expect(full).toContain('You, speaking in a talk and in conversation.')
    expect(full).toContain('A talk, 2026:')
    expect(full).toContain('It gets me moving, gets me grooving')
    expect(full).not.toContain('Asked: undefined')
    expect(renderAuthorVoiceShort(p)).toContain('gets me grooving')
  })
})
