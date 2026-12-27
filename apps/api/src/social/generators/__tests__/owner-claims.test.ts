import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const call = vi.hoisted(() => vi.fn())
vi.mock('../../../article-pipeline/llm/factory', () => ({ getLLMAdapter: () => ({ call }) }))
vi.mock('../../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { checkOwnerClaims, keepOwnerClaimFaults, ownerClaimBlock, ownerClaimCheckOn, ownerClaimFaultsInWords, readOwnerClaimFaults, removeOwnerClaims, withoutClaimSentences, type ClaimBeat, type OwnerClaimFault } from '../owner-claims'

// The staging test post of 2026-12-27: the owner's account says revenue dipped for two months and came back double.
const beat = (): ClaimBeat => ({
  postText:
    'Still on the boots: I made a quieter mistake in my first year.\n\nI let the schedule get overbooked because saying no felt like failing.\n\nRevenue dipped for a while, and then it came back double through referrals. It nearly cost me my practice.\n\nTonight: the boot check.',
  slides: ['Saying no felt like failing. It nearly cost me my practice.', 'In my first year I let the schedule get overbooked. Visits got shorter.', 'Tonight: the boot check.'],
})
const fault = (quote: string, kind: OwnerClaimFault['kind'] = 'stretched'): OwnerClaimFault => ({ kind, quote, why: 'The owner said revenue dipped for two months.' })

beforeEach(() => call.mockReset())
afterEach(() => { delete process.env.STORY_OWNER_CHECK })

describe('reading what the check answered', () => {
  it('takes faults of the known kinds, by the post number given', () => {
    const read = readOwnerClaimFaults({ posts: [{ n: 2, faults: [{ kind: 'stretched', quote: 'It nearly cost me my practice.', why: 'bigger than told' }] }, { n: 1, faults: [] }] }, 2)
    expect(read).toEqual([[], [{ kind: 'stretched', quote: 'It nearly cost me my practice.', why: 'bigger than told' }]])
  })

  it('leaves out a fault of an unknown kind or without words, and cannot read anything else', () => {
    expect(readOwnerClaimFaults({ posts: [{ n: 1, faults: [{ kind: 'style', quote: 'x' }, { kind: 'event', quote: '  ' }] }] }, 1)).toEqual([[]])
    expect(readOwnerClaimFaults({ error: 'no' }, 1)).toBeNull()
    expect(readOwnerClaimFaults(null, 1)).toBeNull()
  })

  it('keeps only a fault whose words really stand in the post or on a slide', () => {
    const kept = keepOwnerClaimFaults([fault('It nearly cost me my practice.'), fault('I sold the clinic in 2019.'), fault('it nearly cost me my practice')], beat())
    expect(kept.map((f) => f.quote)).toEqual(['It nearly cost me my practice.', 'it nearly cost me my practice'])
  })
})

describe('saying the faults to the writer', () => {
  it('names the post, the words and what is wrong with them', () => {
    const words = ownerClaimFaultsInWords([[], [fault('It nearly cost me my practice.')]])
    expect(words).toBe('- Post 2: you wrote "It nearly cost me my practice.". This tells a real moment bigger or more exactly than the owner told it. (The owner said revenue dipped for two months.)')
  })
})

describe('taking a flagged sentence out', () => {
  it('removes the sentence and nothing else, and keeps the blank lines between thoughts', () => {
    const out = withoutClaimSentences(beat().postText, ['It nearly cost me my practice.'])
    expect(out).not.toContain('nearly cost me')
    expect(out).toContain('Revenue dipped for a while, and then it came back double through referrals.')
    expect(out.split('\n\n')).toHaveLength(4)
  })

  it('changes nothing for words that are not there', () => {
    expect(withoutClaimSentences('One. Two.', ['Three is not here at all.'])).toBe('One. Two.')
  })

  it('cleans post and slides, and counts what went', () => {
    const beats = [beat()]
    const removed = removeOwnerClaims(beats, [[fault('It nearly cost me my practice.')]])
    expect(removed).toBe(2)
    expect(beats[0].postText).not.toContain('nearly cost me')
    expect(beats[0].slides[0]).toBe('Saying no felt like failing.')
    expect(beats[0].slides).toHaveLength(3)
  })

  it('gives the hook slide the post\'s first sentence when the whole hook was the flagged claim', () => {
    const beats = [{ ...beat(), slides: ['It nearly cost me my practice.', 'Visits got shorter.', 'Tonight: the boot check.'] }]
    removeOwnerClaims(beats, [[fault('It nearly cost me my practice.')]])
    expect(beats[0].slides[0]).toBe('Still on the boots: I made a quieter mistake in my first year.')
    expect(beats[0].slides).toHaveLength(3)
  })

  it('drops a later slide that is left empty, and never empties a post', () => {
    const beats = [{ postText: 'It nearly cost me my practice.', slides: ['Hook line here.', 'It nearly cost me my practice.', 'Tonight: more.'] }]
    removeOwnerClaims(beats, [[fault('It nearly cost me my practice.')]])
    expect(beats[0].slides).toEqual(['Hook line here.', 'Tonight: more.'])
    // The post would be left with nothing, so it stays: an arc must not lose a post to this.
    expect(beats[0].postText).toBe('It nearly cost me my practice.')
  })
})

describe('one reading of an arc', () => {
  const input = () => ({ beats: [beat()], ownerMaterial: 'Revenue dipped for two months and then came back double through referrals.', articleTitle: 'Pack the Right Boots', articleMaterial: 'Sheepskin boots have no arch support.', industry: 'Chiropractic' })

  it('shows the checker the owner\'s moments, the article and every post with its slides', async () => {
    call.mockResolvedValue({ content: '{"posts":[{"n":1,"faults":[]}]}', tokens: { input: 1, output: 1, total: 2 }, cost: 0.001, model: 'm', provider: 'gemini', finishReason: 'stop' })
    const seen = vi.fn()
    expect(await checkOwnerClaims({ ...input(), onResponse: seen })).toEqual([[]])
    const prompt = call.mock.calls[0][0].userPrompt as string
    expect(prompt).toContain('Revenue dipped for two months')
    expect(prompt).toContain('Sheepskin boots have no arch support.')
    expect(prompt).toContain(ownerClaimBlock([beat()]))
    expect(call.mock.calls[0][0].jsonMode).toBe(true)
    expect(seen).toHaveBeenCalledTimes(1)
  })

  it('tells the checker when nothing is known about the owner', async () => {
    call.mockResolvedValue({ content: '{"posts":[{"n":1,"faults":[]}]}', tokens: { input: 1, output: 1, total: 2 }, cost: 0, model: 'm', provider: 'gemini', finishReason: 'stop' })
    await checkOwnerClaims({ ...input(), ownerMaterial: '  ' })
    expect(call.mock.calls[0][0].userPrompt).toContain("we know nothing about the owner's life or business")
  })

  it('returns the faults it can point at', async () => {
    call.mockResolvedValue({ content: JSON.stringify({ posts: [{ n: 1, faults: [{ kind: 'stretched', quote: 'It nearly cost me my practice.', why: 'Revenue only dipped.' }, { kind: 'event', quote: 'I flew to Denver that week.', why: 'Not told.' }] }] }), tokens: { input: 1, output: 1, total: 2 }, cost: 0, model: 'm', provider: 'gemini', finishReason: 'stop' })
    const found = await checkOwnerClaims(input())
    expect(found).toEqual([[{ kind: 'stretched', quote: 'It nearly cost me my practice.', why: 'Revenue only dipped.' }]])
  })

  it('has found nothing when it could not be run or read, and does not throw', async () => {
    call.mockRejectedValue(new Error('provider away'))
    expect(await checkOwnerClaims(input())).toBeNull()
    call.mockResolvedValue({ content: 'not json at all', tokens: { input: 1, output: 1, total: 2 }, cost: 0, model: 'm', provider: 'gemini', finishReason: 'stop' })
    expect(await checkOwnerClaims(input())).toBeNull()
  })

  it('can be switched off', () => {
    expect(ownerClaimCheckOn()).toBe(true)
    process.env.STORY_OWNER_CHECK = 'off'
    expect(ownerClaimCheckOn()).toBe(false)
  })
})
