import { describe, it, expect, vi } from 'vitest'

vi.mock('../../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { joinOpenerAndRest, stripUnsupportedFigureSentences } from '../beat-figure-gate'

describe('a story post put back together after the figure gate', () => {
  const allowAll = { allows: () => true } as never
  const logCtx = { runId: 'r', userId: 'u' }

  it('keeps the space between the first sentence and the second when the rest holds a figure', () => {
    const opener = 'I keep seeing the same pattern every November.'
    const rest = ' Someone spends Saturday raking. The article explained it with one number: 200 times.'
    // The gate trims what it returns: this is what glued the two sentences together.
    const gated = stripUnsupportedFigureSentences(rest, allowAll, logCtx, 'story_post')
    expect(gated.startsWith('Someone')).toBe(true)
    expect(joinOpenerAndRest(opener, rest, gated)).toBe('I keep seeing the same pattern every November. Someone spends Saturday raking. The article explained it with one number: 200 times.')
  })

  it('keeps a line break where the rest began on a new line', () => {
    expect(joinOpenerAndRest('One number explains it', '\n\nThat number is 200.', 'That number is 200.')).toBe('One number explains it\n\nThat number is 200.')
  })

  it('changes nothing where the gap was still there', () => {
    expect(joinOpenerAndRest('First.', ' Second, without a figure.', ' Second, without a figure.')).toBe('First. Second, without a figure.')
  })

  it('is the opener alone when the gate dropped everything else', () => {
    expect(joinOpenerAndRest('First.', ' It rose 400%.', '')).toBe('First.')
  })
})
