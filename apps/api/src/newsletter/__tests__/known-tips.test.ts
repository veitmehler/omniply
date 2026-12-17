import { beforeEach, describe, expect, it, vi } from 'vitest'

// The tips are written from the issue's research and go through the check (Veit, 2026-12-17). One tip had told the
// readers of a recovery center to "expect a pressure test" at a first session: nothing the practice wrote says so.
const writer = vi.fn()
const jsonPrompt = vi.fn()
const resolve = vi.fn()
vi.mock('@omniply/shared', () => ({ prisma: {} }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../lib/prompt-resolver', () => ({ resolvePromptByKey: (...a: unknown[]) => resolve(...a) }))
vi.mock('../llm', () => ({ runNewsletterWriterJson: (...a: unknown[]) => writer(...a), runNewsletterJsonPrompt: (...a: unknown[]) => jsonPrompt(...a) }))
vi.mock('../../article-pipeline/enrichment/plain-language', () => ({ loadPlainLanguageConfig: vi.fn(async () => ({ restrictions: 'No promise of a cure.' })) }))
vi.mock('../../lib/text/dash-sanitizer', () => ({ sanitizeDashesText: vi.fn(async (t: string) => t) }))

import { KNOWN_TIPS_SYSTEM_PROMPT, KNOWN_TIPS_USER_PROMPT, NO_RESEARCH, generateKnownTips, knownTipsOn } from '../known-tips'

const usage = { record: vi.fn(async () => {}) }
const voice = { writingStyle: 'Warm and direct.', targetAudience: 'busy parents', industry: 'Wellness', specialization: 'Recovery' }
const input = { topic: 'Your first quiet hour', angles: ['what to bring', '', 'how to wind down'], research: '- Slow breathing lowers the heart rate.', alreadySaid: ['<p>Put the phone in another room.</p>', '', 'A fact.'], practice: 'Whealth', spelling: 'American' }
const wrote = (tips: unknown) => ({ data: { tips }, response: { cost: 0.01 } })
const checked = (errors: unknown[]) => ({ data: { errors }, response: { cost: 0.01 } })
const TEST = { check: 'practice', quote: 'Expect a pressure test at your first session.', why: 'Your practice notes do not say this.' }

beforeEach(() => {
  writer.mockReset()
  jsonPrompt.mockReset()
  usage.record.mockClear()
  // Both tips rows and the check row exist.
  resolve.mockReset().mockResolvedValue({ isActive: true })
})

describe('the tips prompt', () => {
  it('ties every fact to the research, keeps the practice out, and promises nothing', () => {
    expect(KNOWN_TIPS_SYSTEM_PROMPT).toContain('It states no figure, finding or effect on the body that RESEARCH does not contain.')
    expect(KNOWN_TIPS_SYSTEM_PROMPT).toContain('Say nothing about the practice')
    expect(KNOWN_TIPS_SYSTEM_PROMPT).toContain('Promise no result.')
    expect(KNOWN_TIPS_SYSTEM_PROMPT).toContain('No prices.')
    for (const v of ['{{topic}}', '{{angles}}', '{{research}}', '{{restrictions}}', '{{alreadySaid}}', '{{checkNotes}}']) expect(KNOWN_TIPS_USER_PROMPT).toContain(v)
  })

  it('is on only where both of its rows exist and are active', async () => {
    expect(await knownTipsOn('u1')).toBe(true)
    resolve.mockImplementation(async (key: string) => (key === 'nl_known_tips_user' ? null : { isActive: true }))
    expect(await knownTipsOn('u1')).toBe(false)
  })
})

describe('writing the tips', () => {
  it('hands the writer the research, the angles, the rules and what the issue already says, and keeps tips that pass', async () => {
    writer.mockResolvedValue(wrote(['Breathe out slowly for a count of six.', 'Leave your phone in the car.', ' ', 7, 'Dim the lights an hour before bed.']))
    jsonPrompt.mockResolvedValue(checked([]))
    const out = await generateKnownTips(input, voice, usage)
    expect(out.tips).toEqual(['Breathe out slowly for a count of six.', 'Leave your phone in the car.', 'Dim the lights an hour before bed.'])
    expect(out.check).toMatchObject({ passed: true, attempts: 1 })
    const vars = writer.mock.calls[0][2] as Record<string, string>
    expect(vars).toMatchObject({ practice: 'Whealth', industry: 'Wellness', who: 'busy parents', writingStyle: 'Warm and direct.', topic: 'Your first quiet hour', angles: 'what to bring | how to wind down', research: '- Slow breathing lowers the heart rate.', restrictions: 'No promise of a cure.', checkNotes: '' })
    expect(vars.alreadySaid).toBe('Put the phone in another room.\n\nA fact.')
    // The check gets the research and nothing about the practice: whatever a tip says about it is an error.
    const sources = jsonPrompt.mock.calls[0][1] as Record<string, string>
    expect(sources).toMatchObject({ research: '- Slow breathing lowers the heart rate.', practiceOffers: '(none)', practiceFacts: '(none)', restrictions: 'No promise of a cure.' })
    expect(sources.body).toBe('Breathe out slowly for a count of six.\nLeave your phone in the car.\nDim the lights an hour before bed.')
  })

  it('writes common-sense tips when the research found nothing, and says so to the writer', async () => {
    writer.mockResolvedValue(wrote(['Leave your phone in the car.', 'Set a timer for ten minutes.']))
    jsonPrompt.mockResolvedValue(checked([]))
    const out = await generateKnownTips({ ...input, research: '  ' }, voice, usage)
    expect(out.tips).toHaveLength(2)
    expect((writer.mock.calls[0][2] as Record<string, string>).research).toBe(NO_RESEARCH)
  })

  it('writes the tips again once with the errors named, and uses the second version when it passes', async () => {
    writer.mockResolvedValueOnce(wrote([TEST.quote, 'Leave your phone in the car.'])).mockResolvedValueOnce(wrote(['Wear something loose.', 'Leave your phone in the car.']))
    jsonPrompt.mockResolvedValueOnce(checked([TEST])).mockResolvedValueOnce(checked([]))
    const out = await generateKnownTips(input, voice, usage)
    expect(out.tips).toEqual(['Wear something loose.', 'Leave your phone in the car.'])
    expect(out.check).toMatchObject({ passed: true, attempts: 2 })
    expect((writer.mock.calls[1][2] as Record<string, string>).checkNotes).toContain('Expect a pressure test at your first session.')
  })

  it('leaves out the tip the check still objects to and keeps the others', async () => {
    writer.mockResolvedValue(wrote([TEST.quote, 'Leave your phone in the car.', 'Set a timer for ten minutes.']))
    jsonPrompt.mockResolvedValue(checked([TEST]))
    const out = await generateKnownTips(input, voice, usage)
    expect(out.tips).toEqual(['Leave your phone in the car.', 'Set a timer for ten minutes.'])
    expect(out.check).toMatchObject({ passed: false, attempts: 2 })
  })

  it('gives no tips at all when every one is objected to, when the writer gives none, or when the check cannot run', async () => {
    writer.mockResolvedValue(wrote([TEST.quote]))
    jsonPrompt.mockResolvedValue(checked([TEST]))
    await expect(generateKnownTips(input, voice, usage)).rejects.toThrow("did not pass the check after 2 versions: 'Expect a pressure test at your first session.': Your practice notes do not say this.")
    writer.mockResolvedValue(wrote([]))
    await expect(generateKnownTips(input, voice, usage)).rejects.toThrow('the writer gave no tips')
    writer.mockResolvedValue(wrote(['Leave your phone in the car.']))
    jsonPrompt.mockRejectedValue(new Error('timeout'))
    await expect(generateKnownTips(input, voice, usage)).rejects.toThrow('the check could not be run: timeout')
  })

  it('is written without a check where the check is not switched on', async () => {
    resolve.mockImplementation(async (key: string) => (key === 'nl_piece_check' ? null : { isActive: true }))
    writer.mockResolvedValue(wrote(['Leave your phone in the car.']))
    const out = await generateKnownTips(input, voice, usage)
    expect(out).toEqual({ tips: ['Leave your phone in the car.'] })
    expect(jsonPrompt).not.toHaveBeenCalled()
  })
})
