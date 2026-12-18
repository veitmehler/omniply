import { beforeEach, describe, expect, it, vi } from 'vitest'

// The tips are written from research and go through the check (Veit, 2026-12-17). One tip had told the readers of
// a recovery center to "expect a pressure test" at a first session: nothing the practice wrote says so. They are on
// the newsletter's own topic, so they get the letter's research and the practice's own notes.
const writer = vi.fn()
const jsonPrompt = vi.fn()
const resolve = vi.fn()
vi.mock('@omniply/shared', () => ({ prisma: {} }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../../lib/prompt-resolver', () => ({ resolvePromptByKey: (...a: unknown[]) => resolve(...a) }))
vi.mock('../llm', () => ({ runNewsletterWriterJson: (...a: unknown[]) => writer(...a), runNewsletterJsonPrompt: (...a: unknown[]) => jsonPrompt(...a) }))
vi.mock('../../article-pipeline/enrichment/plain-language', () => ({ loadPlainLanguageConfig: vi.fn(async () => ({ restrictions: 'No promise of a cure.' })) }))
vi.mock('../../lib/text/dash-sanitizer', () => ({ sanitizeDashesText: vi.fn(async (t: string) => t) }))

import { KNOWN_TIPS_SYSTEM_PROMPT, KNOWN_TIPS_USER_PROMPT, NO_NOTES, NO_RESEARCH, generateKnownTips, knownTipsOn } from '../known-tips'
import { carriesContact, withoutContact } from '../letter-inputs'

const usage = { record: vi.fn(async () => {}) }
const voice = { writingStyle: 'Warm and direct.', targetAudience: 'busy parents', industry: 'Wellness', specialization: 'Recovery' }
const input = { topic: 'Your first quiet hour', angles: ['what to bring', '', 'how to wind down'], research: '- Slow breathing lowers the heart rate.', practiceOffers: 'Hyperbaric sessions take 60 minutes. Guests rest in a chair.', alreadySaid: ['<p>Put the phone in another room.</p>', '', 'A fact.'], practice: 'Whealth', spelling: 'American' }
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

// A tip never sells (Veit, 2026-12-18: "no selling in tips"). The fourth tip of a production test issue read "Call
// 507-483-5331 or book online if stiffness lingers... Ask for the free 10-minute posture screen".
describe('a tip never sells', () => {
  const NOTES = ['- First visit: about 45 minutes, with a 10-minute posture screen. Call 507-483-5331 or book online at simonchiro.com.', '- Wear clothes you can move in.', 'Questions? Write to hello@simonchiro.com', '- How can I schedule an appointment? You can book an appointment by calling the office at 507-483-5331 or online.', '- Open Saturdays 10:00 to 15:00, closed 2026-12-25.'].join('\n')

  it('says so in the brief', () => {
    expect(KNOWN_TIPS_SYSTEM_PROMPT).toContain('A tip never sells.')
    expect(KNOWN_TIPS_SYSTEM_PROMPT).toContain('It does not tell the reader to call, book, schedule, come in, or ask the practice for a service, a screening or an offer')
    expect(KNOWN_TIPS_SYSTEM_PROMPT).toContain('it names no phone number, no web address and no offer')
  })
  it('knows a phone number, a web address and an e-mail address, and takes a time or a date for neither', () => {
    for (const yes of ['Call 507-483-5331 today.', 'Ring +1 (507) 483 5331', 'See www.example.org', 'Book at simonchiro.com', 'Mail hello@simonchiro.com', 'https://x.io/book']) expect(carriesContact(yes)).toBe(true)
    for (const no of ['Open Saturdays 10:00 to 15:00.', 'Closed on 2026-12-25.', 'Hold for 20 to 30 seconds, 3 times a day.', 'Walk 2,000 steps after dinner.']) expect(carriesContact(no)).toBe(false)
  })
  it('hands the writer the notes without the sentences that say how to reach the practice', () => {
    const out = withoutContact(NOTES)
    expect(out).toBe(['- First visit: about 45 minutes, with a 10-minute posture screen.', '- Wear clothes you can move in.', '- Open Saturdays 10:00 to 15:00, closed 2026-12-25.'].join('\n'))
  })
  it('gives the writer and the check those notes, and leaves out a tip that names a number anyway', async () => {
    writer.mockResolvedValueOnce(wrote(['Stand up every half hour on the drive home.', 'Call 507-483-5331 or book online if stiffness lingers.', 'Pack the heavy bag last and lift it with both hands.']))
    jsonPrompt.mockResolvedValueOnce(checked([]))
    const out = await generateKnownTips({ ...input, practiceOffers: NOTES }, voice, usage)
    expect(out.tips).toEqual(['Stand up every half hour on the drive home.', 'Pack the heavy bag last and lift it with both hands.'])
    const brief = writer.mock.calls[0][2] as Record<string, string>
    expect(brief.practiceOffers).not.toContain('507')
    expect(brief.practiceOffers).not.toContain('simonchiro')
    expect(brief.practiceOffers).toContain('Wear clothes you can move in.')
    const checkedAgainst = jsonPrompt.mock.calls[0][1] as Record<string, string>
    // The check is told the week's topic, so a tip that speaks from inside it is not taken for a loose end.
    expect(checkedAgainst.pieceKind).toContain("The reader knows that topic from the rest of the issue: 'Your first quiet hour'")
    expect(checkedAgainst.practiceOffers).not.toContain('507')
    expect(checkedAgainst.body).not.toContain('507')
  })
})

describe('the tips prompt', () => {
  it('keeps the tips on the topic of the newsletter, ties every fact to the research and every word about a visit to the practice notes, and promises nothing', () => {
    expect(KNOWN_TIPS_SYSTEM_PROMPT).toContain("all of them on THIS WEEK'S TOPIC in the brief")
    expect(KNOWN_TIPS_SYSTEM_PROMPT).toContain('A tip on general health that would fit any week does not belong here.')
    expect(KNOWN_TIPS_SYSTEM_PROMPT).toContain('A tip states no figure, finding or effect on the body that RESEARCH does not contain.')
    expect(KNOWN_TIPS_SYSTEM_PROMPT).toContain('come only from WHAT THE PRACTICE OFFERS in the brief')
    expect(KNOWN_TIPS_SYSTEM_PROMPT).toContain('Promise no result.')
    expect(KNOWN_TIPS_SYSTEM_PROMPT).toContain('No prices.')
    for (const v of ['{{topic}}', '{{angles}}', '{{research}}', '{{practiceOffers}}', '{{restrictions}}', '{{alreadySaid}}', '{{checkNotes}}']) expect(KNOWN_TIPS_USER_PROMPT).toContain(v)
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
    expect(vars).toMatchObject({ practice: 'Whealth', industry: 'Wellness', who: 'busy parents', writingStyle: 'Warm and direct.', topic: 'Your first quiet hour', angles: 'what to bring | how to wind down', research: '- Slow breathing lowers the heart rate.', practiceOffers: 'Hyperbaric sessions take 60 minutes. Guests rest in a chair.', restrictions: 'No promise of a cure.', checkNotes: '' })
    expect(vars.alreadySaid).toBe('Put the phone in another room.\n\nA fact.')
    // The check gets the same research and the same practice notes: what a tip says about a visit beyond them is an error.
    const sources = jsonPrompt.mock.calls[0][1] as Record<string, string>
    expect(sources).toMatchObject({ research: '- Slow breathing lowers the heart rate.', practiceOffers: 'Hyperbaric sessions take 60 minutes. Guests rest in a chair.', practiceFacts: '(none)', restrictions: 'No promise of a cure.' })
    expect(sources.body).toBe('Breathe out slowly for a count of six.\nLeave your phone in the car.\nDim the lights an hour before bed.')
  })

  it('writes common-sense tips when the research found nothing, and says so to the writer', async () => {
    writer.mockResolvedValue(wrote(['Leave your phone in the car.', 'Set a timer for ten minutes.']))
    jsonPrompt.mockResolvedValue(checked([]))
    const out = await generateKnownTips({ ...input, research: '  ', practiceOffers: '' }, voice, usage)
    expect(out.tips).toHaveLength(2)
    expect((writer.mock.calls[0][2] as Record<string, string>).research).toBe(NO_RESEARCH)
    // A practice without notes: the writer is told to say nothing about a visit, and the check gets none either.
    expect((writer.mock.calls[0][2] as Record<string, string>).practiceOffers).toBe(NO_NOTES)
    expect((jsonPrompt.mock.calls[0][1] as Record<string, string>).practiceOffers).toBe('(none)')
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
