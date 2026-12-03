/**
 * Prepare an author's spoken material (talks, interviews) for the voice profile.
 *
 * Reads a manifest of caption or transcript files and writes one JSON file that scripts/voice-profiles.ts
 * picks up. A talk the author gave alone is taken whole. From a conversation, a model points at passages the
 * author spoke; code cuts them out of the transcript word for word (src/lib/voice/spoken.ts). Captions without
 * punctuation are punctuated by a model, and a passage in which a single word changed is dropped.
 *
 * It changes no data and writes nothing but the output file. The material and the output hold a person's own
 * words and live outside the repository's tracked files.
 *
 *   npx tsx --env-file=../../.env scripts/voice-spoken.ts <manifest.json> <out.json>
 *
 * Manifest: [{ "title": "...", "year": 2026, "current": true, "file": "talk.vtt", "take": "whole" | "passages", "maxWords": 450 }]
 */
import { readFileSync, writeFileSync } from 'fs'
import { dirname, resolve } from 'path'
import { acceptPunctuated, assembleAuthorPassages, authorPassagesPrompt, captionsToText, dropBackchannels, isUnpunctuated, leftoverMarks, punctuatePrompt, stripCaptionMarks } from '../src/lib/voice/spoken'
import { cleanSpoken, type SpokenMaterial } from '../src/lib/voice/profile'
import { GeminiAdapter } from '../src/article-pipeline/llm/gemini'
import { flushCallStats } from '../src/lib/net/call-stats'

const [MANIFEST, OUT] = process.argv.slice(2)
const AUTHOR = process.env.VOICE_AUTHOR || ''
const MODEL = process.env.VOICE_PROFILE_MODEL || 'gemini-3.1-pro-preview'
const gemini = new GeminiAdapter()
let cost = 0
async function call(prompt: string, json: boolean): Promise<string> {
  const r = await gemini.call({ userPrompt: prompt, model: MODEL, temperature: 0, maxTokens: 6000, jsonMode: json, thinkingLevel: 'low' })
  cost += r.cost ?? 0
  return r.content
}

interface Entry { title: string; year?: number; current?: boolean; file: string; take: 'whole' | 'passages'; maxWords?: number }

async function punctuated(passage: string): Promise<string | null> {
  if (!isUnpunctuated(passage)) return passage
  return acceptPunctuated(passage, await call(punctuatePrompt(passage), false))
}

async function main() {
  if (!MANIFEST || !OUT || !AUTHOR) throw new Error('usage: VOICE_AUTHOR="<name>" voice-spoken.ts <manifest.json> <out.json>')
  const entries = JSON.parse(readFileSync(MANIFEST, 'utf8')) as Entry[]
  const out: SpokenMaterial[] = []
  for (const e of entries) {
    const raw = readFileSync(resolve(dirname(MANIFEST), e.file), 'utf8')
    const text = cleanSpoken(stripCaptionMarks(dropBackchannels(/\.vtt$/i.test(e.file) ? captionsToText(raw) : raw)))
    let kept: string[]
    let dropped = 0
    if (e.take === 'whole') {
      const p = await punctuated(text)
      kept = p ? [p] : []
      if (!p) dropped = 1
    } else {
      const picked = assembleAuthorPassages(await call(authorPassagesPrompt(AUTHOR, e.title, text), true), text, e.maxWords ?? 450)
      dropped = picked.dropped
      kept = []
      for (const passage of picked.passages) {
        const p = await punctuated(passage)
        // Punctuation can put a comma inside a restart ("in the, in the States"); cleaned once more.
        if (p) kept.push(cleanSpoken(p))
        else dropped++
      }
    }
    const joined = kept.join('\n\n')
    const marks = leftoverMarks(joined)
    if (marks.length) throw new Error(`"${e.title}": marks left in the text: ${marks.join(' ')}`)
    console.log(`${e.title}: transcript ${text.split(/\s+/).length}w → ${kept.length} passage(s), ${joined.split(/\s+/).filter(Boolean).length}w kept, ${dropped} dropped${e.current ? ' | current' : ' | earlier (manner only)'}`)
    if (joined.trim()) out.push({ title: e.title, year: e.year, current: !!e.current, text: joined })
  }
  writeFileSync(OUT, JSON.stringify(out, null, 1))
  console.log(`written ${OUT} | cost $${cost.toFixed(3)} (${MODEL})`)
  await flushCallStats().catch(() => undefined)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
