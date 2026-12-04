/**
 * Citation fit (2026-11-30), after the Gemini read of voice bench 5: links on a listing page, on a page that
 * only mentions the claim in passing, on another country's care system, and on the wrong sentence.
 */
import { describe, it, expect } from 'vitest'
import { isCitable, isForumUrl, isListingUrl } from '../citation-policy'
import { assessSource, cardPrompt, factUse, focusPrompt, parseCard, parseFocus, sourceRejection, NOT_IN_FOCUS, type FitnessDeps, type SourceCard, type SourceMeta } from '../source-fitness'
import { anchorJudgePrompt } from '../anchor-judge'

describe('a page that lists other pages is not a source', () => {
  it('rejects the two addresses bench 5 cited or took a fact from', () => {
    expect(isListingUrl('https://www.health.harvard.edu/topics/safety-injury-prevention/all?page=23')).toBe(true)
    expect(isListingUrl('https://newsnetwork.mayoclinic.org/tag/dr-eric-olson/feed')).toBe(true)
    expect(isCitable('https://www.health.harvard.edu/topics/safety-injury-prevention/all?page=23')).toBe(false)
  })
  it('rejects category, author, search and numbered listing pages', () => {
    for (const u of ['https://health.clevelandclinic.org/category/orthopaedics/', 'https://www.health.harvard.edu/author/jane-doe', 'https://www.nhs.uk/search/results?q=back+pain', 'https://newsnetwork.mayoclinic.org/page/4/', 'https://example.org/feed/'])
      expect(isListingUrl(u)).toBe(true)
  })
  it('keeps articles, papers and documents', () => {
    for (const u of [
      'https://www.health.harvard.edu/staying-healthy/understanding-the-stress-response',
      'https://www.mayoclinic.org/healthy-lifestyle/stress-management/in-depth/relaxation-technique/art-20045368',
      'https://pmc.ncbi.nlm.nih.gov/articles/PMC7145054/',
      'https://pubmed.ncbi.nlm.nih.gov/31248456/',
      'https://medlineplus.gov/ency/patientinstructions/000414.htm',
      'https://www.ncbi.nlm.nih.gov/books/NBK482512/',
      'https://iris.who.int/server/api/core/bitstreams/b677ea7d/content',
      'https://www.health.harvard.edu/a_to_z/herniated-disk-a-to-z',
    ])
      expect(isListingUrl(u)).toBe(false)
  })
})

describe('a forum or discussion page is not a source', () => {
  it('rejects the two patient threads bench 8 cited', () => {
    for (const u of [
      'https://connect.mayoclinic.org/discussion/what-else-is-there-to-do-exercise-walking-massage-heat-cold/',
      'https://connect.mayoclinic.org/discussion/pemf-or-scrambler-therapy-for-neuropathay/',
    ]) {
      expect(isForumUrl(u)).toBe(true)
      expect(isCitable(u)).toBe(false)
    }
  })
  it('rejects community hosts and thread paths on hosts that are otherwise authorities', () => {
    for (const u of [
      'https://community.versusarthritis.org/discussion/12345/knee-pain',
      'https://supportnetwork.heart.org/s/question/0D5abc/afib',
      'https://forum.example.edu/t/back-pain/99',
      'https://connect.mayoclinic.org/comment/1234567/',
      'https://www.bmj.com/content/380/bmj.p1/rapid-responses',
      'https://patient.nhs.uk/forums/discuss/sciatica-12345',
    ])
      expect(isCitable(u)).toBe(false)
  })
  it('keeps Mayo Clinic News Network articles, which are filed under /discussion/', () => {
    const u = 'https://newsnetwork.mayoclinic.org/discussion/mayo-clinic-minute-the-importance-of-stretching-throughout-your-workday/'
    expect(isForumUrl(u)).toBe(false)
    expect(isCitable(u)).toBe(true)
  })
  it('keeps staff-written pages, papers and ordinary articles', () => {
    for (const u of [
      'https://connect.mayoclinic.org/blog/ehlers-danlos-syndrome/newsfeed-post/swimming-for-eds-and-hsd/',
      'https://my.clevelandclinic.org/health/treatments/pulsed-electromagnetic-field-pemf-therapy',
      'https://pmc.ncbi.nlm.nih.gov/articles/PMC11443222/',
      'https://www.safetyandquality.gov.au/clinical-care-standards/low-back-pain',
      'https://www.comcare.gov.au/sites/default/files/docs/06349_SPE_Beyond-the-office-LR_v8acc.pdf',
      'https://www.health.harvard.edu/staying-healthy/understanding-the-stress-response',
    ]) {
      expect(isForumUrl(u)).toBe(false)
      expect(isCitable(u)).toBe(true)
    }
  })
})

const page: SourceMeta = { url: 'https://www.health.harvard.edu/heart-health/cold-plunges', family: 'page', title: 'Cold plunges: Healthy or harmful for your heart?', pubTypes: [], journal: null, year: null, pmid: null }
const review: SourceMeta = { url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC9800008/', family: 'paper', title: 'Dose-response relationship of blood flow restriction training: a systematic review and meta-analysis', pubTypes: ['Meta-Analysis'], journal: 'J', year: 2022, pmid: '1' }
const card = (rows: SourceCard['facts']): SourceCard => ({ about: '', docType: 'other', population: '', conclusion: '', stance: 'neutral', factsAbout: '', sameSubject: true, readerMatch: true, facts: rows })

describe('a fact is cited to a source that is about it', () => {
  it('drops a fact the source only mentions in passing, whatever kind of source it is', () => {
    expect(factUse(page, card([{ own: true, common: true, central: false }]), 0, 'HRV is the variation in time between heartbeats.').use).toBe('drop')
    expect(factUse(review, card([{ own: true, common: false, central: false }]), 0, 'BFR promotes greater increases in muscle size.').use).toBe('drop')
  })
  it('keeps a point the source makes inside its own subject', () => {
    expect(factUse(page, card([{ own: true, common: true, central: true }]), 0, 'Cold water raises heart rate and blood pressure.').use).toBe('cite')
    expect(factUse(review, card([{ own: true, common: false, central: true }]), 0, 'Higher cuff pressures did not add strength.').use).toBe('cite')
  })
  it('still cites common knowledge to an authority page', () => {
    expect(factUse(page, card([{ own: true, common: true, central: true }]), 0, 'A cold plunge is a short immersion in cold water.').use).toBe('cite')
  })
  it('a card without the field drops nothing on that ground', () => {
    const c = parseCard('{"about":"x","doc_type":"other","population":"adults","facts_about":"x","conclusion":"x","stance":"neutral","same_subject":true,"reader_match":true,"facts":[{"n":1,"own":true,"common":false}]}', 1)
    expect(c?.facts[0].central).toBe(true)
  })
  it('the judge is told where the practice is and that another country\'s system is not this reader\'s', () => {
    const p = cardPrompt({ practice: 'Chiropractor', location: 'Australia, Queensland', topic: 'Holiday stress', meta: review, text: null, facts: [{ fact: 'f', quote: 'q' }] })
    expect(p).toContain('Practice: Chiropractor, in Australia, Queensland.')
    expect(p).toContain("a country other than the practice's own")
    expect(p).toContain('"central": <true|false>')
  })
  it('a source whose facts do not carry over to the reader is still rejected as a whole', () => {
    expect(sourceRejection(review, { ...card([{ own: true, common: false, central: true }]), readerMatch: false, population: 'Danish chiropractors in private practice' })).toContain('different group')
  })
})

describe('a link sits on the sentence that makes the fact\'s main claim', () => {
  it('the judge is told a side part of the fact is not enough', () => {
    const p = anchorJudgePrompt([{ fact: 'Deep breathing activates the parasympathetic nervous system.', sentence: 'The parasympathetic nervous system is the brake that lets you settle.' }])
    expect(p).toContain("MAIN claim")
    expect(p).toContain('states only a side part of the fact')
  })
})

// 2026-12-01, Veit's Gemini read of the first production articles: links on papers that only state the claim in
// their opening lines, and on a page about something else. The card's own "central" answer let them through, so
// the question is asked again on its own.
describe('a fact is linked only to a source that set out to cover it', () => {
  const paper: SourceMeta = { url: 'https://pubmed.ncbi.nlm.nih.gov/32058360/', family: 'paper', title: 'Blood Flow Restricted Exercise and Discomfort: A Review.', pubTypes: ['Journal Article', 'Review'], journal: 'J', year: 2022, pmid: '32058360' }
  const facts = [
    { fact: 'Blood flow restriction exercise can improve muscle size and strength when combined with low-load exercise.', quote: 'The resultant ischemia in conjunction with low-load exercise has shown to be beneficial with increasing muscle size and strength.' },
    { fact: 'Discomfort during blood flow restriction training can be decreased by using lower pressures.', quote: 'Discomfort can be attenuated by the application of lower applied pressures and stopping short of task failure.' },
  ]
  const cardJson = JSON.stringify({ about: 'discomfort during BFR', doc_type: 'narrative review', population: 'adults', facts_about: 'BFR', conclusion: 'c', stance: 'neutral', same_subject: true, reader_match: true, facts: [{ n: 1, own: true, common: false, central: true }, { n: 2, own: true, common: false, central: true }] })
  const reply = (text: string) => ({ text, cost: 0.001, tokens: { input: 10, output: 5 } })
  const deps = (focus?: FitnessDeps['focus']): FitnessDeps => ({ paperRecord: async () => ({ pmid: '32058360', title: paper.title, pubTypes: paper.pubTypes, journal: 'J', year: 2022 }), abstract: async () => 'Blood flow restriction exercise is discussed with regard to discomfort. '.repeat(8), judge: async () => reply(cardJson), focus })

  it('asks the one question, with the paper and the page cases spelled out', () => {
    const p = focusPrompt(paper, 'abstract', facts)
    expect(p).toContain('would a reader who clicks from this fact land on a source that is about it?')
    expect(p).toContain('A review of discomfort during a training method is not the source for the statement that the method builds muscle')
    expect(p).toContain('Answer true unless you are sure of the opposite')
    expect(p).toContain('Kind: journal paper')
  })
  it('drops the background statement and keeps what the review is about', async () => {
    const a = await assessSource({ url: paper.url, title: paper.title, practice: 'Wellness & Recovery', topic: 'Introduction to KAATSU', facts }, deps(async () => reply('{"facts":[{"n":1,"focus":false},{"n":2,"focus":true}]}')))
    expect(a.rejected).toBeNull()
    expect(a.facts[0]).toEqual({ use: 'drop', reason: NOT_IN_FOCUS })
    expect(a.facts[1].use).toBe('cite')
    expect(a.cost).toBeCloseTo(0.002)
  })
  it('judges a page of a health organization by its title alone, and a paper with its abstract', async () => {
    const PAGE_TEXT = 'Heart palpitations can feel like fluttering. Your sympathetic nervous system gears your body up, and the parasympathetic nervous system is a rest-and-digest response. '.repeat(6)
    let asked = ''
    const pageDeps: FitnessDeps = { paperRecord: async () => null, abstract: async () => null, judge: async () => reply(cardJson), focus: async (prompt) => { asked = prompt; return reply('{"facts":[{"n":1,"focus":false},{"n":2,"focus":true}]}') } }
    await assessSource({ url: 'https://health.clevelandclinic.org/how-to-stop-palpitations', title: 'How To Stop Your Heart Palpitations at Home', practice: 'Wellness & Recovery', topic: 'Winter base building', facts, text: PAGE_TEXT }, pageDeps)
    expect(asked).toContain('Title: How To Stop Your Heart Palpitations at Home')
    expect(asked).not.toContain('Abstract or opening:')
    expect(asked).not.toContain('fluttering')
    await assessSource({ url: paper.url, title: paper.title, practice: 'Wellness & Recovery', topic: 'Introduction to KAATSU', facts }, deps(async (prompt) => { asked = prompt; return reply('{"facts":[]}') }))
    expect(asked).toContain('Abstract or opening:')
  })
  it('tells the focus check what kind of source it is, so a paper can go to the larger model', async () => {
    const kinds: Array<string | undefined> = []
    const tell: FitnessDeps['focus'] = async (_prompt, kind) => { kinds.push(kind); return reply('{"facts":[]}') }
    await assessSource({ url: paper.url, title: paper.title, practice: 'Wellness & Recovery', topic: 'KAATSU', facts }, deps(tell))
    await assessSource({ url: 'https://health.clevelandclinic.org/how-to-stop-palpitations', title: 'How To Stop Your Heart Palpitations at Home', practice: 'Wellness & Recovery', topic: 'x', facts }, { paperRecord: async () => null, abstract: async () => null, judge: async () => reply(cardJson), focus: tell })
    expect(kinds[0]).toBe('paper')
    expect(kinds[1]).not.toBe('paper')
  })
  it('drops nothing when the question fails, is unanswered or is not asked', async () => {
    const input = { url: paper.url, title: paper.title, practice: 'Wellness & Recovery', topic: 'Introduction to KAATSU', facts }
    const failed = await assessSource(input, deps(async () => { throw new Error('down') }))
    const garbled = await assessSource(input, deps(async () => reply('not json')))
    const absent = await assessSource(input, deps())
    for (const a of [failed, garbled, absent]) expect(a.facts.map((f) => f.use)).toEqual(['cite', 'cite'])
    expect(parseFocus('{"facts":[{"n":2,"focus":false}]}', 3)).toEqual([true, false, true])
  })
})
