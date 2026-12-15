import { describe, expect, it, vi, beforeEach } from 'vitest'

const create = vi.fn()
vi.mock('@omniply/shared', () => ({ prisma: { errorLog: { create: (...a: unknown[]) => create(...a) } } }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const call = vi.fn()
vi.mock('../../article-pipeline/llm/factory', () => ({ getLLMAdapter: () => ({ call: (...a: unknown[]) => call(...a) }) }))
vi.mock('../../lib/prompt-resolver', () => ({
  resolvePromptByKey: vi.fn(async (key: string) => ({ key, isActive: true, systemPrompt: null, userPrompt: `prompt ${key}`, defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-5-20250929', maxTokens: 4096 })),
}))

import { SECTION_DROPPED, dropReason, noteDropped, recordDroppedSections, type DroppedSection } from '../dropped'
import { runNewsletterWriterJson, writerFailureReason } from '../llm'

const answer = (content: string, finishReason = 'stop', output = 900) => ({ content, finishReason, tokens: { input: 100, output, total: 100 + output }, cost: 0, model: 'm', provider: 'anthropic' })

beforeEach(() => {
  create.mockReset().mockResolvedValue({})
  call.mockReset()
})

describe('why a newsletter section was dropped', () => {
  it('turns a failure into one readable line', () => {
    expect(dropReason(new Error('gemini search (402) failed:\n  Your prepayment credits are depleted.'))).toBe('gemini search (402) failed: Your prepayment credits are depleted.')
    expect(dropReason('the topic research has no recipe')).toBe('the topic research has no recipe')
    expect(dropReason(undefined)).toBe('no reason given')
    expect(dropReason(new Error('x'.repeat(900))).length).toBe(300)
  })

  it('collects sections in a list, and does nothing without one', () => {
    const dropped: DroppedSection[] = []
    noteDropped(dropped, 'secondaryArticle', new Error('boom'))
    noteDropped(undefined, 'joke', new Error('ignored'))
    expect(dropped).toEqual([{ section: 'secondaryArticle', reason: 'boom' }])
  })

  it('writes one Errors-page row per section, tied to the newsletter and not to an article job', async () => {
    await recordDroppedSections({ userId: 'u1', newsletterId: 'n1', topicId: 't1', dropped: [{ section: 'secondaryArticle', reason: 'cut off' }, { section: 'recipe', reason: 'no credit' }] })
    expect(create).toHaveBeenCalledTimes(2)
    const first = create.mock.calls[0][0].data
    expect(first).toMatchObject({ userId: 'u1', errorType: SECTION_DROPPED, errorMessage: 'secondaryArticle: cut off', context: { newsletterId: 'n1', topicId: 't1', section: 'secondaryArticle' } })
    expect(first.jobId).toBeUndefined()
  })

  it('never fails the newsletter when the row cannot be written', async () => {
    create.mockRejectedValue(new Error('db down'))
    await expect(recordDroppedSections({ userId: 'u1', newsletterId: 'n1', topicId: 't1', dropped: [{ section: 'joke', reason: 'x' }] })).resolves.toBeUndefined()
  })
})

describe('the newsletter writers', () => {
  it('run with thinking off, so thinking cannot eat the output limit', async () => {
    call.mockResolvedValue(answer('{"article_title":"T","article_body":"<p>b</p>"}'))
    const { data } = await runNewsletterWriterJson<{ article_title: string }>('nl_article_writer_system', 'nl_article_writer_user', {})
    expect(data.article_title).toBe('T')
    expect(call).toHaveBeenCalledTimes(1)
    expect(call.mock.calls[0][0]).toMatchObject({ thinking: 'off', maxTokens: 4096, jsonMode: true })
  })

  it('say that the answer was cut off at the limit when that is why it could not be read', async () => {
    vi.useFakeTimers()
    call.mockResolvedValue(answer('{"article_title":"T","article_body":"<p>half an art', 'length', 4096))
    const run = runNewsletterWriterJson('nl_article_writer_system', 'nl_article_writer_user', {})
    const caught = run.catch((e: Error) => e)
    await vi.runAllTimersAsync()
    const err = (await caught) as Error
    vi.useRealTimers()
    expect(call).toHaveBeenCalledTimes(3)
    expect(err.message).toBe('"nl_article_writer_system" gave no usable answer in 3 attempts: the last one was cut off at the output limit (4096 of 4096 tokens)')
  })

  it('say that a complete answer was not readable when that is the case', () => {
    expect(writerFailureReason('nl_trivia_system', { finishReason: 'stop', outputTokens: 212 }, 1000)).toBe('"nl_trivia_system" gave no usable answer in 3 attempts: the last one (212 tokens) could not be read as JSON')
    expect(writerFailureReason('nl_joke_system', null, undefined)).toContain('could not be read as JSON')
  })
})
