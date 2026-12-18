import { beforeEach, describe, expect, it, vi } from 'vitest'

// The repair (Veit, 2026-12-18: "can't we devise an error fixing mechanism, instead of rewriting the whole letter
// and risking to break everything else?"): the sentence the check quoted is replaced or cut in code, everything
// else stays, and the piece is checked again.
const jsonPrompt = vi.fn()
const resolve = vi.fn()
vi.mock('@omniply/shared', () => ({ prisma: {} }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../lib/prompt-resolver', () => ({ resolvePromptByKey: (...a: unknown[]) => resolve(...a) }))
vi.mock('../llm', () => ({ runNewsletterJsonPrompt: (...a: unknown[]) => jsonPrompt(...a) }))
vi.mock('../../article-pipeline/enrichment/plain-language', () => ({ loadPlainLanguageConfig: vi.fn() }))

import { REPAIR_KEY, REPAIR_SYSTEM_PROMPT, REPAIR_USER_PROMPT, applyFixes, readFixes, repairChecked, repairable, writeChecked, type CheckError, type CheckSources } from '../piece-check'

const usage = { record: vi.fn(async () => {}) }
const sources: CheckSources = { pieceKind: 'a letter', author: 'Dr. Andrew Simon', practice: 'Simon Chiropractic Center', practiceFacts: 'A clinic in Mesa.', practiceOffers: 'A first visit takes about 45 minutes.', material: '', voiceCard: '', signatureLine: '', research: '- Looking up for long strains the neck.' }
const BODY = '<p>Every December we drive around to look at the lights.</p><p>Every first visit at our clinic includes a 90-minute full-body posture scan.</p><p>Most people last about four minutes before they look down. That itch is worth knowing about.</p><p>See you soon.</p>'
const piece = (body = BODY) => ({ title: 'Look Up, Carefully', teaser: 'Lights and necks.', body, tldr: 'kept' })
const SCAN: CheckError = { check: 'practice', quote: 'Every first visit at our clinic includes a 90-minute full-body posture scan.', why: 'Your practice notes say a first visit takes about 45 minutes.' }
const FOUR: CheckError = { check: 'number', quote: 'Most people last about four minutes', why: 'Nothing in the research for this issue supports this.' }
const checked = (errors: unknown[]) => ({ data: { errors }, response: { cost: 0.02 } })
const fixed = (fixes: unknown[]) => ({ data: { fixes }, response: { cost: 0.01 } })
const CUT_SCAN = { find: '<p>Every first visit at our clinic includes a 90-minute full-body posture scan.</p>', replace: '' }

beforeEach(() => {
  jsonPrompt.mockReset()
  usage.record.mockClear()
  resolve.mockReset().mockResolvedValue({ isActive: true })
})

describe('what can be repaired in place', () => {
  it('one or two errors that quote the body', () => {
    expect(repairable([SCAN], piece())).toBe(true)
    expect(repairable([SCAN, FOUR], piece())).toBe(true)
  })
  it('not three errors, not a loose end, not an error in the title, and not nothing', () => {
    expect(repairable([SCAN, FOUR, { check: 'language', quote: 'See you soon.', why: 'w' }], piece())).toBe(false)
    expect(repairable([{ check: 'thread', quote: 'That itch is worth knowing about.', why: 'No itch was introduced.' }], piece())).toBe(false)
    expect(repairable([{ check: 'claim', quote: 'Look Up, Carefully', why: 'w' }], piece())).toBe(false)
    expect(repairable([], piece())).toBe(false)
  })
})

describe('making the fix in code', () => {
  it('cuts the passage and leaves every other character as it was', () => {
    expect(applyFixes(BODY, [CUT_SCAN], [SCAN])).toBe(BODY.replace(CUT_SCAN.find, ''))
  })
  it('replaces a sentence together with the one that leaned on it', () => {
    const out = applyFixes(BODY, [{ find: 'Most people last about four minutes before they look down. That itch is worth knowing about.', replace: 'The itch to look down is worth knowing about.' }], [FOUR])
    expect(out).toBe(BODY.replace('Most people last about four minutes before they look down. That itch is worth knowing about.', 'The itch to look down is worth knowing about.'))
  })
  it('refuses a passage that is not in the body word for word, or stands there twice', () => {
    expect(applyFixes(BODY, [{ find: 'Every first visit at our clinic includes a ninety-minute scan.', replace: '' }], [SCAN])).toBeNull()
    expect(applyFixes(`${BODY}<p>See you soon.</p>`, [{ find: '<p>See you soon.</p>', replace: '' }], [{ check: 'language', quote: 'See you soon.', why: 'w' }])).toBeNull()
  })
  it('refuses a rewrite in disguise: a long passage, a replacement that grows, or more fixes than errors', () => {
    const long = `<p>${'The lights are lovely this year. '.repeat(30)}</p>${BODY}`
    expect(applyFixes(long, [{ find: long, replace: '<p>A new letter.</p>' }], [SCAN])).toBeNull()
    expect(applyFixes(BODY, [{ find: CUT_SCAN.find, replace: `<p>${'A first visit is long and thorough and careful. '.repeat(6)}</p>` }], [SCAN])).toBeNull()
    expect(applyFixes(BODY, [CUT_SCAN, { find: '<p>See you soon.</p>', replace: '<p>Bye.</p>' }], [SCAN])).toBeNull()
  })
  it('refuses a fix that leaves the quoted words standing, or leaves nothing', () => {
    expect(applyFixes(BODY, [{ find: '<p>See you soon.</p>', replace: '<p>Bye for now.</p>' }], [SCAN])).toBeNull()
    expect(applyFixes('<p>Only this.</p>', [{ find: '<p>Only this.</p>', replace: '' }], [{ check: 'language', quote: 'Only this.', why: 'w' }])).toBeNull()
  })
  it('reads only fixes that name a passage', () => {
    expect(readFixes({ fixes: [{ find: 'a', replace: 'b' }, { find: '', replace: 'x' }, { replace: 'y' }, { find: 'c' }] })).toEqual([{ find: 'a', replace: 'b' }, { find: 'c', replace: '' }])
    expect(readFixes(null)).toEqual([])
  })
})

describe('the repair prompt', () => {
  it('asks for the flagged sentence only, prefers a cut to an invention, and adds nothing', () => {
    expect(REPAIR_SYSTEM_PROMPT).toContain('Fix exactly these and change nothing else in the piece.')
    expect(REPAIR_SYSTEM_PROMPT).toContain('Cutting is better than inventing.')
    expect(REPAIR_SYSTEM_PROMPT).toContain('Touch nothing the ERRORS do not name.')
    expect(REPAIR_SYSTEM_PROMPT).toContain('never a price')
    for (const v of ['{{body}}', '{{errors}}', '{{practiceOffers}}', '{{research}}', '{{restrictions}}']) expect(REPAIR_USER_PROMPT).toContain(v)
  })
})

describe('repair, then check again', () => {
  it('keeps the repaired piece when the check passes it, with every other field untouched', async () => {
    jsonPrompt.mockResolvedValueOnce(fixed([CUT_SCAN])).mockResolvedValueOnce(checked([]))
    const out = await repairChecked(piece(), [SCAN], sources, usage)
    expect(out).toEqual({ ...piece(), body: BODY.replace(CUT_SCAN.find, '') })
    expect(jsonPrompt.mock.calls[0][0]).toBe(REPAIR_KEY)
    const brief = jsonPrompt.mock.calls[0][1] as Record<string, string>
    expect(brief.body).toBe(BODY)
    expect(brief.errors).toContain('90-minute full-body posture scan')
    expect(brief.practiceOffers).toBe('A first visit takes about 45 minutes.')
    expect(usage.record).toHaveBeenCalledTimes(2)
  })
  it('gives nothing back when the repaired piece fails the check, when the fix cannot be applied, or when the call fails', async () => {
    jsonPrompt.mockResolvedValueOnce(fixed([CUT_SCAN])).mockResolvedValueOnce(checked([{ check: 'thread', quote: 'See you soon.', why: 'w' }]))
    expect(await repairChecked(piece(), [SCAN], sources, usage)).toBeNull()
    jsonPrompt.mockReset().mockResolvedValueOnce(fixed([{ find: 'not in the body', replace: '' }]))
    expect(await repairChecked(piece(), [SCAN], sources, usage)).toBeNull()
    expect(jsonPrompt).toHaveBeenCalledTimes(1)
    jsonPrompt.mockReset().mockRejectedValueOnce(new Error('down'))
    expect(await repairChecked(piece(), [SCAN], sources, usage)).toBeNull()
  })
  it('does not even ask for errors it cannot repair', async () => {
    expect(await repairChecked(piece(), [{ check: 'thread', quote: 'That itch is worth knowing about.', why: 'w' }], sources, usage)).toBeNull()
    expect(jsonPrompt).not.toHaveBeenCalled()
  })
})

describe('write, check, repair, and only then write again', () => {
  it('repairs a first version instead of writing the piece again', async () => {
    const write = vi.fn(async () => piece())
    jsonPrompt.mockResolvedValueOnce(checked([SCAN])).mockResolvedValueOnce(fixed([CUT_SCAN])).mockResolvedValueOnce(checked([]))
    const out = await writeChecked(write, sources, usage, { repair: true })
    expect(write).toHaveBeenCalledTimes(1)
    expect(out.piece.body).toBe(BODY.replace(CUT_SCAN.find, ''))
    expect(out.check).toEqual({ passed: true, errors: [], attempts: 1, repaired: [SCAN] })
  })
  it('writes the piece again when the repair does not hold, and repairs the second version when that fails on one point', async () => {
    const second = '<p>We drive around to look at the lights.</p><p>Most people last about four minutes before they look down. That itch is worth knowing about.</p>'
    const write = vi.fn().mockResolvedValueOnce(piece()).mockResolvedValueOnce(piece(second))
    jsonPrompt
      .mockResolvedValueOnce(checked([SCAN])) // first version
      .mockResolvedValueOnce(fixed([{ find: 'nowhere', replace: '' }])) // repair cannot be applied
      .mockResolvedValueOnce(checked([FOUR])) // second version
      .mockResolvedValueOnce(fixed([{ find: 'Most people last about four minutes before they look down. That itch is worth knowing about.', replace: 'The itch to look down is worth knowing about.' }]))
      .mockResolvedValueOnce(checked([]))
    const out = await writeChecked(write, sources, usage, { repair: true })
    expect(write).toHaveBeenCalledTimes(2)
    expect(String(write.mock.calls[1][0])).toContain('90-minute full-body posture scan')
    expect(out.piece.body).toContain('The itch to look down is worth knowing about.')
    expect(out.check).toEqual({ passed: true, errors: [], attempts: 2, turnedDown: [SCAN], repaired: [FOUR] })
  })
  it('is not tried for the lists, nor where its prompt row does not exist', async () => {
    const write = vi.fn(async () => piece())
    jsonPrompt.mockResolvedValueOnce(checked([SCAN])).mockResolvedValueOnce(checked([SCAN]))
    const lists = await writeChecked(write, sources, usage)
    expect(write).toHaveBeenCalledTimes(2)
    expect(lists.check.passed).toBe(false)
    expect(jsonPrompt.mock.calls.every((c) => c[0] !== REPAIR_KEY)).toBe(true)

    resolve.mockResolvedValue(null)
    write.mockClear()
    jsonPrompt.mockReset().mockResolvedValueOnce(checked([SCAN])).mockResolvedValueOnce(checked([SCAN]))
    const off = await writeChecked(write, sources, usage, { repair: true })
    expect(write).toHaveBeenCalledTimes(2)
    expect(off.check.passed).toBe(false)
  })
})
