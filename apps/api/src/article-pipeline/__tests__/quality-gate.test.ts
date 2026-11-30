import { describe, it, expect } from 'vitest'
import { EVAL_MAX_TOKENS, evaluationCutOff, parseVerdict, rewriteUsable, validateSchemaJsonLd } from '../quality-gate'

describe('parseVerdict', () => {
  it('parses a clean pass verdict', () => {
    const v = parseVerdict('{"verdict":"pass","severity":"none","reasons":[]}', 'great article')
    expect(v.verdict).toBe('pass')
    expect(v.severity).toBe('none')
    expect(v.reasons).toEqual([])
    expect(v.geminiSummary).toBe('great article')
  })

  it('parses revise/fail with reasons', () => {
    const v = parseVerdict('{"verdict":"revise","severity":"major","reasons":["thin content","off-topic"]}', 's')
    expect(v.verdict).toBe('revise')
    expect(v.reasons).toHaveLength(2)
  })

  it('coerces revise+minor to pass (judge rubric: minor must not fail)', () => {
    const v = parseVerdict('{"verdict":"revise","severity":"minor","reasons":["formatting"]}', 's')
    expect(v.verdict).toBe('pass')
    expect(v.severity).toBe('minor')
    expect(v.reasons).toEqual(['formatting'])
  })

  it('never coerces fail verdicts, even with minor severity', () => {
    const v = parseVerdict('{"verdict":"fail","severity":"minor","reasons":["x"]}', 's')
    expect(v.verdict).toBe('fail')
  })

  it('revise with missing severity stays revise (defaults to major)', () => {
    const v = parseVerdict('{"verdict":"revise","reasons":["thin content"]}', 's')
    expect(v.verdict).toBe('revise')
    expect(v.severity).toBe('major')
  })

  it('extracts JSON embedded in prose', () => {
    const v = parseVerdict('Here is my answer: {"verdict":"pass","severity":"minor","reasons":["typo"]} done', 's')
    expect(v.verdict).toBe('pass')
    expect(v.severity).toBe('minor')
  })

  it('falls back to revise on unparseable output (never silently passes)', () => {
    const v = parseVerdict('the article is fine I think', 's')
    expect(v.verdict).toBe('revise')
    expect(v.severity).toBe('major')
  })

  it('falls back to revise on empty output', () => {
    expect(parseVerdict('', 's').verdict).toBe('revise')
  })

  it('coerces an unknown verdict to revise', () => {
    expect(parseVerdict('{"verdict":"maybe"}', 's').verdict).toBe('revise')
  })

  it('defaults severity to none for a pass with no severity', () => {
    const v = parseVerdict('{"verdict":"pass"}', 's')
    expect(v.verdict).toBe('pass')
    expect(v.severity).toBe('none')
  })

  it('caps reasons at 10', () => {
    const reasons = Array.from({ length: 20 }, (_, i) => `r${i}`)
    const v = parseVerdict(JSON.stringify({ verdict: 'fail', reasons }), 's')
    expect(v.reasons.length).toBe(10)
  })
})

describe('validateSchemaJsonLd', () => {
  const valid = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: 'How posture affects sleep',
    author: { '@type': 'Person', name: 'Dr X' },
  }

  it('accepts a valid Article object', () => {
    expect(validateSchemaJsonLd(valid)).toEqual({ ok: true, errors: [] })
  })

  it('accepts a JSON string', () => {
    expect(validateSchemaJsonLd(JSON.stringify(valid)).ok).toBe(true)
  })

  it('accepts an @graph with an article node', () => {
    const g = {
      '@context': 'https://schema.org',
      '@graph': [
        { '@type': 'Organization', name: 'Brand' },
        { '@type': 'BlogPosting', headline: 'Title' },
      ],
    }
    expect(validateSchemaJsonLd(g).ok).toBe(true)
  })

  it('flags a missing headline', () => {
    const r = validateSchemaJsonLd({ '@context': 'https://schema.org', '@type': 'Article' })
    expect(r.ok).toBe(false)
    expect(r.errors.join(' ')).toMatch(/headline/i)
  })

  it('flags a missing @context', () => {
    const r = validateSchemaJsonLd({ '@type': 'Article', headline: 'x' })
    expect(r.ok).toBe(false)
    expect(r.errors.join(' ')).toMatch(/@context/)
  })

  it('rejects invalid JSON', () => {
    expect(validateSchemaJsonLd('{ not json').ok).toBe(false)
  })

  it('rejects an empty/non-object value', () => {
    expect(validateSchemaJsonLd(null).ok).toBe(false)
  })
})

describe('prepareEvalText (truncation bug, live test 2026-10-09)', () => {
  it('passes a normal-length article through untouched', async () => {
    const { prepareEvalText } = await import('../quality-gate')
    const html = '<p>' + 'Strong spine content. '.repeat(1500) + 'The end.</p>'
    const out = prepareEvalText(html)
    expect(out.endsWith('The end.')).toBe(true)
    expect(out).not.toContain('omitted for length')
  })

  it('a 34k-char article (the osteoporosis case) is NOT truncated', async () => {
    const { prepareEvalText } = await import('../quality-gate')
    const html = '<p>' + 'x'.repeat(34_000) + ' FINAL SENTENCE.</p>'
    const out = prepareEvalText(html)
    expect(out.endsWith('FINAL SENTENCE.')).toBe(true)
    expect(out).not.toContain('omitted for length')
  })

  it('an over-cap article keeps its true ending and declares the cut', async () => {
    const { prepareEvalText, EVAL_INPUT_CAP } = await import('../quality-gate')
    const html = '<p>' + 'y'.repeat(EVAL_INPUT_CAP + 50_000) + ' THE REAL ENDING.</p>'
    const out = prepareEvalText(html)
    expect(out.endsWith('THE REAL ENDING.')).toBe(true)
    expect(out).toContain('omitted for length')
    expect(out.length).toBeLessThan(EVAL_INPUT_CAP + 500)
  })
})

import { truncationIssue, truncationVerdict } from '../quality-gate'

describe('truncationIssue (deterministic completeness, 2026-11-12)', () => {
  const full = '<h2>What does it cost?</h2><p>' + 'A full sentence about cost. '.repeat(20) + '</p><h2>What is one routine?</h2><p>' + 'Run it every Monday with the CA and the doctor. '.repeat(12) + '</p>'
  it('passes a complete article', () => {
    expect(truncationIssue(full)).toBeNull()
  })
  it('flags the Azavea retainer ending: four words, no full stop', () => {
    const cut = '<h2>What does it cost?</h2><p>' + 'A full sentence about cost. '.repeat(20) + '</p><h2>What\'s one routine you can run yourself on Monday?</h2>\n\n<p>Run a weekly reactivation routine</p>'
    expect(truncationIssue(cut)).toMatch(/mid-sentence/)
  })
  it('flags a stub last section even when it ends with a full stop', () => {
    const stub = '<h2>What does it cost?</h2><p>' + 'A full sentence about cost. '.repeat(20) + '</p><h2>Monday routine</h2><p>Run it weekly.</p>'
    expect(truncationIssue(stub)).toMatch(/only 3 words/)
  })
  it('accepts endings on a quote, a bracket or an ellipsis', () => {
    for (const end of ['"done."', 'done.)', 'done…', 'done!', 'done?']) {
      expect(truncationIssue('<h2>A</h2><p>' + 'Sentence. '.repeat(50) + end + '</p>')).toBeNull()
    }
  })
  it('builds a major revise verdict', () => {
    const v = truncationVerdict('Article ends mid-sentence.')
    expect(v).toMatchObject({ verdict: 'revise', severity: 'major', reasons: ['Article ends mid-sentence.'] })
  })
})

describe('rewriteUsable', () => {
  const para = (n: number) => `<p>${Array.from({ length: n }, (_, i) => `Sentence number ${i} says something useful.`).join(' ')}</p>`
  const article = `<p>Opening.</p><h2>One</h2>${para(40)}<h2>Two</h2>${para(40)}<h2>Three</h2>${para(20)}`
  it('accepts a complete rewrite of about the same size', () => {
    expect(rewriteUsable(article, article.replace('Opening.', 'A different opening.'), 'stop')).toEqual({ ok: true })
  })
  it('refuses a rewrite the model could not finish', () => {
    expect(rewriteUsable(article, article, 'length').ok).toBe(false)
  })
  it('refuses a rewrite that ends mid-sentence or lost most of the article', () => {
    expect(rewriteUsable(article, '<p>Opening.</p><h2>One</h2><p>Chiropractic care for a sore lower back uses manual therapy on</p>', 'stop').ok).toBe(false)
    expect(rewriteUsable(article, `<p>Opening.</p><h2>One</h2>${para(40)}<h2>Two</h2>${para(10)}`, 'stop').ok).toBe(false)
  })
})

describe('evaluationCutOff', () => {
  const whole = Array.from({ length: 160 }, (_, i) => `word${i}`).join(' ') + '.'

  it('accepts a whole evaluation', () => {
    expect(evaluationCutOff(whole, 'stop')).toBeNull()
  })

  it('refuses an evaluation the model could not finish, however long it is', () => {
    expect(evaluationCutOff(whole, 'length')).toMatch(/ran out of room/)
  })

  it('refuses the 29 words that held a complete article back (bench 5)', () => {
    const cut = 'This is a helpful, practical article that requires significant structural formatting and minor editorial polish to fully meet high-quality E-E-A-T standards. **Strengths:** The piece offers excellent, actionable advice on'
    expect(evaluationCutOff(cut, 'stop')).toMatch(/words/)
  })

  it('refuses an empty evaluation', () => {
    expect(evaluationCutOff('', 'stop')).toMatch(/0 words/)
  })

  it('gives the evaluator room for its thinking as well as its answer', () => {
    expect(EVAL_MAX_TOKENS).toBeGreaterThanOrEqual(32768)
  })
})

describe('htmlToText: the evaluator reads the article with its structure', () => {
  it('keeps headings, paragraphs and lists apart (bench 5: "a wall of text that needs headings")', async () => {
    const { htmlToText } = await import('../quality-gate')
    const out = htmlToText('<h2 id="a">How do you lift a suitcase?</h2><p>Stand close.</p><p>Then lift.</p><ul><li>Feet apart</li><li>Bend the knees</li></ul><h3>On the stairs</h3><p>One step at a time.</p>')
    expect(out).toBe('## How do you lift a suitcase?\n\nStand close.\n\nThen lift.\n\n- Feet apart\n- Bend the knees\n\n### On the stairs\n\nOne step at a time.')
  })

  it('numbers an ordered list and restarts the count for the next one', async () => {
    const { htmlToText } = await import('../quality-gate')
    const out = htmlToText('<ol><li>Pack light</li><li>Use wheels</li></ol><p>Later:</p><ol><li>Rest</li></ol>')
    expect(out).toBe('1. Pack light\n2. Use wheels\n\nLater:\n\n1. Rest')
  })

  it('keeps emphasis and source links, which the evaluator weighs for trust', async () => {
    const { htmlToText } = await import('../quality-gate')
    const out = htmlToText('<p>A <strong>red flag</strong> needs a doctor, says <a href="https://www.mayoclinic.org/back" rel="nofollow">Mayo Clinic</a>.</p>')
    expect(out).toBe('A **red flag** needs a doctor, says [Mayo Clinic](https://www.mayoclinic.org/back) .'.replace(' .', '.'))
  })

  it('shows a table row by row and a diagram as what it shows', async () => {
    const { htmlToText } = await import('../quality-gate')
    const out = htmlToText('<table><thead><tr><th>Bag</th><th>Limit</th></tr></thead><tbody><tr><td>Cabin</td><td>7 kg</td></tr></tbody></table><figure class="article-diagram"><img src="x.svg" alt="alt text" /><figcaption>How load travels through the spine</figcaption></figure>')
    expect(out).toContain('| Bag | Limit |\n| Cabin | 7 kg |')
    // An image in Markdown, not a bracketed note: the evaluator read "[Diagram: …]" as a placeholder to replace.
    expect(out).toContain('![How load travels through the spine](diagram-1.svg)')
    expect(out).not.toContain('x.svg')
  })

  it('drops scripts and styles, and reads entities as characters', async () => {
    const { htmlToText } = await import('../quality-gate')
    const out = htmlToText('<script type="application/ld+json">{"a":1}</script><style>p{}</style><p>Don&#39;t rush &amp; don&rsquo;t twist.</p>')
    expect(out).toBe("Don't rush & don’t twist.")
  })
})

describe('opinionPieceNote: what the evaluator is told about an author-voice article', () => {
  it('says the philosophy is not a defect and names the four things that still are', async () => {
    const { opinionPieceNote } = await import('../quality-gate')
    const note = opinionPieceNote('Chiropractor')
    expect(note).toContain('first-person opinion piece')
    expect(note).toContain('industry: Chiropractor')
    expect(note).toContain('not a defect in themselves')
    for (const limit of ['proven by research', 'promises the reader a health outcome', 'stop, delay or avoid medical care', 'runs down another profession']) expect(note).toContain(limit)
  })
  it('still asks for facts, sources and safety advice to be judged as for any article', async () => {
    const { opinionPieceNote } = await import('../quality-gate')
    expect(opinionPieceNote(null)).toContain('the accuracy of the factual claims and their sources, the safety advice')
  })
})
