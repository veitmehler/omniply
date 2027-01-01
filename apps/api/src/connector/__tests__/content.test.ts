import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

// The content tools and the sign-off page (.plans/client-ai-connector.implementation-plan.md, phase 2), and with
// them the plan's "hostile conversation": what an assistant must not be able to do. It cannot approve without the
// page, change what is published or sent, reach another account's content, get around our check, or make our
// own writer work (Veit, 2026-12-28: no rewriting through the connector).
const brand = vi.hoisted(() => ({ value: { industry: 'Chiropractor', specialization: 'family care', addressCountryName: 'Australia', organizationCountryCode: 'AU' } as Record<string, string> | null }))
const delivery = vi.hoisted(() => ({ row: { newsletterSendTime: '09:00', newsletterTimezone: 'America/New_York' } as Record<string, string> | null }))
vi.mock('@omniply/shared', async () => ({ prisma: (await import('./memdb')).mem.prisma, brandSettingsForUser: vi.fn(async () => brand.value), ghlSettingsForUser: vi.fn(async () => delivery.row) }))
vi.mock('../../lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
const sent = vi.hoisted(() => ({ mails: [] as Array<{ to: string; subject: string; text: string }> }))
vi.mock('../../lib/alerts', () => ({
  sendTransactionalEmail: async (m: { to: string; subject: string; text: string }) => {
    sent.mails.push(m)
    return true
  },
}))
// Our own writer, checker and the approvals are the app's code and have their own tests. Here they are stand-ins
// that do to the row what the real ones do, so the rules AROUND them can be seen.
const work = vi.hoisted(() => ({
  writer: vi.fn(),
  fixer: vi.fn(),
  approve: vi.fn(),
  publish: vi.fn(),
  delivery: { value: { tagIds: ['tag1'], tagName: 'newsletter-subscriber', sendTime: '09:00', timezone: 'America/New_York', fromName: 'Clinic One', fromEmail: 'hello@clinic-one.test' } as Record<string, unknown> | null },
}))
vi.mock('../../newsletter/generate', async (orig) => ({
  ...(await orig<typeof import('../../newsletter/generate')>()),
  renderAndSave: vi.fn(async () => '<html><body><p>The issue as it would be sent.</p></body></html>'),
  regenerateNewsletterSection: (...a: unknown[]) => work.writer(...a),
  fixNewsletterSection: (...a: unknown[]) => work.fixer(...a),
}))
vi.mock('../../newsletter/approve', () => ({ approveNewsletter: (...a: unknown[]) => work.approve(...a) }))
vi.mock('../../article-pipeline/publish-service', () => ({
  publishArticleJob: (...a: unknown[]) => work.publish(...a),
  publishPlanFor: vi.fn(async () => ({ website: 'wordpress', siteUrl: 'https://clinic-one.test/', promoEmail: true, socialPosts: true, publishingDate: new Date('2027-03-02T00:00:00Z') })),
}))
vi.mock('../../lib/ghl/settings', () => ({ getNewsletterEmailConfig: vi.fn(async () => work.delivery.value) }))
// The approval's own clock function: here it answers with the planned moment unless that lies before the "now" it is asked for.
vi.mock('../../handlers/promo-email-generate', () => ({ computeSendAt: (_d: Date, _t: string, _z: string, now: Date = new Date()) => (now.getTime() > Date.parse('2027-01-12T14:00:00Z') ? new Date(now.getTime() + 600_000) : new Date('2027-01-12T14:00:00Z')) }))

import { mem } from './memdb'
import { connectorRoutes } from '../routes'
import { INTERNAL_PREFIX } from '../config'
import { INSTRUCTIONS, answerMcp } from '../protocol'
import { plannedSend, sendsLine } from '../send-time'
import { CRM_DOWN_NEWSLETTER, crmConnectionIsDown } from '../messages'
import { partInWords, putBackInWords } from '../content-tools'
import { articleChecked, newsletterChecked, practiceLine } from '../review-notes'
import { TOOLS, toolsFor, describeTool } from '../tools'
import { SCOPES } from '../scopes'
import { VENDOR_NAMES } from '../messages'
import { afterConnectorEdit, articleSections, newsletterParts, sanitizeArticleFragment } from '../content-tools'
import { approvalFor } from '../approvals'
import { otherAccountPage, signOffClosedPage, signOffDonePage, signOffPage } from '../approval-pages'
import { connectorHousekeeping } from '../housekeeping'
import { fingerprint, saveVersion, stateOf } from '../../content/versions'
import { newSession, seatForSession, type Caller } from '../store'

const HOST = 'mcp.example.com'
const BASE = `https://${HOST}`
const P = INTERNAL_PREFIX
const one: Caller = { connectionId: 'con1', userId: 'u1', accountId: 'acc1', clientName: 'Chat Tool', scopes: [...SCOPES] }
const two: Caller = { connectionId: 'con2', userId: 'u2', accountId: 'acc2', clientName: 'Chat Tool', scopes: [...SCOPES] }

type Answer = { isError: boolean; structuredContent: Record<string, unknown> }
async function call(name: string, args: Record<string, unknown>, caller: Caller = one): Promise<Answer> {
  const res = await answerMcp({ headers: {}, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, caller })
  return (res.body as { result: Answer }).result
}

const BODY =
  '<p>Back pain after a day at the desk is common.</p>' +
  '<nav class="article-toc"><ul><li><a href="#why-it-hurts">Why it hurts</a></li></ul></nav>\n' +
  '<h2 id="why-it-hurts">Why it hurts</h2><p>Sitting all day strains the lower back.</p><p>The hip flexors shorten and the discs carry more load than they do when you stand.</p>' +
  '<h2 id="what-helps">What helps</h2><p>Stand up and walk for two minutes every hour.</p><figure class="diagram"><img src="https://cdn.example.com/d1.png" alt="A desk set-up"></figure><p>Raise the screen to eye level so the neck stays straight through the working day.</p>'
const FLAGGED = { passed: false, attempts: 2, errors: [{ check: 'claim', quote: 'cures back pain within a week', why: 'This promises a result.' }] }
const row = <T extends Record<string, unknown>>(table: string, id: string) => mem.tables[table].find((r) => r.id === id) as T

beforeEach(() => {
  process.env.CONNECTOR_HOST = HOST
  delete process.env.CONNECTOR_DAILY_PAID_ACTIONS
  mem.reset()
  sent.mails.length = 0
  vi.clearAllMocks()
  brand.value = { industry: 'Chiropractor', specialization: 'family care', addressCountryName: 'Australia', organizationCountryCode: 'AU' }
  delivery.row = { newsletterSendTime: '09:00', newsletterTimezone: 'America/New_York' }
  work.delivery.value = { tagIds: ['tag1'], tagName: 'newsletter-subscriber', sendTime: '09:00', timezone: 'America/New_York', fromName: 'Clinic One', fromEmail: 'hello@clinic-one.test' }
  work.writer.mockImplementation(async (id: string, section: string) => {
    const nl = row<{ featureArticle: Record<string, unknown>; previewText: string }>('newsletter', id)
    if (section !== 'feature') {
      nl.previewText = `Written again: ${section}`
      return
    }
    nl.featureArticle = { ...nl.featureArticle, body: '<p>A new letter, written again.</p>', check: { passed: true, errors: [], attempts: 1 }, regenerations: ((nl.featureArticle.regenerations as number) ?? 0) + 1 }
  })
  work.fixer.mockImplementation(async (id: string) => {
    const nl = row<{ featureArticle: Record<string, unknown> }>('newsletter', id)
    nl.featureArticle = { ...nl.featureArticle, body: '<p>Movement helps most people with back pain.</p>', check: { passed: true, errors: [], attempts: 2, repaired: FLAGGED.errors } }
    return { fixed: true }
  })
  work.approve.mockImplementation(async (id: string) => {
    row<{ status: string }>('newsletter', id).status = 'scheduled'
    return { campaignId: 'c1', scheduledFor: new Date('2027-01-12T14:00:00Z') }
  })
  work.publish.mockImplementation(async (id: string) => {
    row<{ status: string }>('articleJob', id).status = 'published'
    return { ok: true }
  })
  mem.tables.account.push({ id: 'acc1', name: 'Clinic One', status: 'active', aiConnectorEnabled: true }, { id: 'acc2', name: 'Clinic Two', status: 'active', aiConnectorEnabled: true })
  mem.tables.user.push({ id: 'u1', email: 'owner@clinic-one.test', name: 'Dr. One', accountId: 'acc1' }, { id: 'u2', email: 'owner@clinic-two.test', name: 'Dr. Two', accountId: 'acc2' })
  mem.tables.topic.push({ id: 't1', topic: 'Back pain at the desk', publishingDate: new Date('2027-03-02T00:00:00Z'), scheduledDate: null })
  mem.tables.articleJob.push(
    { id: 'a1', userId: 'u1', topicId: 't1', status: 'enriched', createdAt: new Date('2027-01-02'), qualityVerdict: { verdict: 'pass', reasons: ['internal note'] }, finalQualityVerdict: null },
    { id: 'a2', userId: 'u1', topicId: 't1', status: 'published', createdAt: new Date('2027-01-01') },
    { id: 'a3', userId: 'u2', topicId: 't1', status: 'enriched', createdAt: new Date('2027-01-01') },
  )
  const page = (id: string, jobId: string, userId: string) => ({ id, jobId, userId, title: 'Back Pain at the Desk', seoTitle: 'Back Pain at the Desk: What Helps', seoDescription: 'Why sitting hurts and what to do.', excerpt: 'Why sitting hurts.', primaryKeyword: 'back pain desk', readingTime: 1, bodyHtml: BODY, citations: { inline_sources: [], resource_links: [{ link_title: 'A study', link_url: 'https://pubmed.example/1' }] }, auditFindingsJson: { auditedAt: '2027-01-02T10:00:00Z', applied: [{}], rejected: [] } })
  mem.tables.sitePage.push(page('p1', 'a1', 'u1'), page('p2', 'a2', 'u1'), page('p3', 'a3', 'u2'))
  mem.tables.newsletterTopic.push({ id: 'nt1', topic: 'Tech neck', secondaryTopic: 'Better sleep', date: new Date('2027-01-12T00:00:00Z') })
  const issue = (id: string, userId: string, status: string) => ({
    id,
    userId,
    topicId: 'nt1',
    status,
    scheduledFor: null,
    subjectLine: 'Your neck and your phone',
    previewText: 'Three small changes',
    featureArticle: { title: 'A letter about your neck', teaser: 'Look up.', tldr: 'Small changes help.', body: '<p>Looking down at a phone loads the neck.</p><p>This routine cures back pain within a week.</p>', research: 'FACT: one.', check: FLAGGED },
    secondaryArticle: { title: 'Sleep better', teaser: 'Tonight.', tldr: 'Keep it dark.', body: '<p>A dark room helps.</p>', research: 'FACT: two.', check: { passed: true, errors: [], attempts: 1 } },
    teasers: [{ headline: 'A good read', title: 'Worth it', body: '<p>On posture.</p>', cta: '<p>Read it.</p>', link: 'https://example.org/posture' }],
    quickHits: { tips: ['Raise your screen.', 'Take a walk.'], facts: ['The head weighs about ten pounds.'] },
    fun: { triviaQuestion: 'How many neck bones?', triviaAnswer: 'Seven.', joke: '<p>A short joke.</p>' },
    modules: null,
    sectionsDisabled: null,
  })
  mem.tables.newsletter.push(issue('n1', 'u1', 'ready_for_review'), issue('n2', 'u1', 'scheduled'), issue('n3', 'u2', 'ready_for_review'))
})
afterAll(() => {
  delete process.env.CONNECTOR_HOST
})

describe('the content tools a connection is shown', () => {
  it('marks every tool as a read or a change, and shows a read-only connection no tool that changes anything', () => {
    const all = TOOLS.map(describeTool) as Array<{ name: string; annotations: { readOnlyHint: boolean } }>
    expect(all.filter((t) => t.annotations.readOnlyHint).map((t) => t.name)).toEqual(['whoami', 'list_content', 'get_article', 'get_newsletter', 'list_conversations', 'get_conversation', 'list_appointments', 'get_free_times', 'list_social_accounts', 'list_my_pictures', 'list_scheduled_posts', 'check_video_post', 'get_settings', 'get_booking_setup', 'list_stories'])
    expect(all.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name)).toEqual(['edit_article', 'edit_newsletter', 'undo_last_edit', 'request_approval', 'send_reply', 'book_appointment', 'move_appointment', 'cancel_appointment', 'create_post', 'move_post', 'edit_post_caption', 'update_practice_info', 'reduce_message_replies', 'request_settings_change', 'add_story', 'edit_story', 'remove_story', 'undo_settings_change'])
    expect(toolsFor(['content:read']).every((t) => t.kind === 'read')).toBe(true)
  })

  it('offers nothing that approves, publishes, confirms a flagged point or makes our own writer work', async () => {
    const names = TOOLS.map((t) => t.name).join(' ')
    for (const no of ['approve_', 'publish', 'send_newsletter', 'rewrite', 'rerun', 'enrich', 'confirm', 'regenerate', 'fix_']) expect(names, no).not.toContain(no)
    // The two tools that were built and taken out again are not there for a chat tool that remembers them.
    for (const gone of ['regenerate_newsletter_section', 'fix_flagged_point']) {
      const res = await answerMcp({ headers: {}, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: gone, arguments: { id: 'n1', section: 'letter' } } }, caller: one })
      expect((res.body as { error: { code: number } }).error.code, gone).toBe(-32602)
    }
    expect(work.writer).not.toHaveBeenCalled()
    expect(work.fixer).not.toHaveBeenCalled()
  })
})

describe('reading an article', () => {
  it('returns the text in sections without the table of contents, the sources and the state in plain words', async () => {
    const a = (await call('get_article', { id: 'a1' })).structuredContent as { state: string; canBeEdited: boolean; sections: Array<{ number: number; heading: string | null; html: string }>; sources: unknown[]; notesFromOmniply: Record<string, unknown> }
    expect(a.state).toBe('waiting for your review')
    expect(a.canBeEdited).toBe(true)
    expect(a.sections.map((s) => s.heading)).toEqual([null, 'Why it hurts', 'What helps'])
    expect(JSON.stringify(a.sections)).not.toContain('article-toc')
    expect(a.sources).toEqual([{ title: 'A study', url: 'https://pubmed.example/1' }])
    // The verdict of our own review is passed on; its internal notes are not.
    expect(a.notesFromOmniply.checkedByOmniply).toBe('Quality review: passed. Consistency check: run on January 2, 2027, 1 correction made.')
    expect(JSON.stringify(a)).not.toContain('internal note')
  })

  it('finds nothing under another account’s id, in any tool', async () => {
    for (const [tool, args] of [
      ['get_article', { id: 'a3' }],
      ['edit_article', { id: 'a3', title: 'A title that is long enough' }],
      ['undo_last_edit', { kind: 'article', id: 'a3' }],
      ['request_approval', { kind: 'article', id: 'a3' }],
      ['get_newsletter', { id: 'n3' }],
      ['edit_newsletter', { id: 'n3', part: 'tip_1', replace_with: 'Stolen.' }],
      ['request_approval', { kind: 'newsletter', id: 'n3' }],
    ] as const) {
      const out = await call(tool, args)
      expect(out.isError, tool).toBe(true)
      expect(String(out.structuredContent.error), tool).toContain('nothing with this id in this account')
    }
    expect(row<{ bodyHtml: string }>('sitePage', 'p3').bodyHtml).toBe(BODY)
    expect(work.writer).not.toHaveBeenCalled()
    expect(mem.tables.connectorApproval).toHaveLength(0)
    // The other account reaches its own.
    expect((await call('get_article', { id: 'a3' }, two)).isError).toBe(false)
  })
})

describe('the notes from Omniply that come with a piece', () => {
  it('tells a reviewing assistant the facts about the practice, what we checked, and what is by design', async () => {
    const notes = ((await call('get_article', { id: 'a1' })).structuredContent as { notesFromOmniply: { practice: string; checkedByOmniply: string; writtenThisWayOnPurpose: string[]; notVerifiedByOmniply: string } }).notesFromOmniply
    expect(notes.practice).toBe('Practice: Chiropractor (family care), Australia. Its content is written in British spelling.')
    expect(notes.writtenThisWayOnPurpose.join(' ')).toContain('The main headings are questions on purpose')
    expect(notes.writtenThisWayOnPurpose.join(' ')).toContain('If a heading does not fit the text under it, say so.')
    expect(notes.notVerifiedByOmniply).toContain('years in practice or number of clients')
    expect(JSON.stringify(notes).match(VENDOR_NAMES)).toBeNull()
  })

  it('says so plainly when a check left no record, and never implies one ran', async () => {
    Object.assign(row('articleJob', 'a1'), { qualityVerdict: null, finalQualityVerdict: null, createdAt: new Date('2026-06-13T08:00:00Z') })
    row<{ auditFindingsJson: unknown }>('sitePage', 'p1').auditFindingsJson = null
    const notes = ((await call('get_article', { id: 'a1' })).structuredContent as { notesFromOmniply: { checkedByOmniply: string } }).notesFromOmniply
    expect(notes.checkedByOmniply).toBe('This article was written on June 13, 2026. Omniply has no record of a quality review or a consistency check for it. Treat its facts and sources as not yet checked.')
    expect(articleChecked({ writtenOn: new Date(), qualityVerdict: 'revise', audit: { auditedAt: '2026-12-20T09:00:00Z', applied: [] } })).toBe('Quality review: did not pass on its last run. Consistency check: run on December 20, 2026, no corrections needed.')
  })

  it('gives a newsletter its own notes: what our check found per piece, and the house rules of the format', async () => {
    const notes = ((await call('get_newsletter', { id: 'n1' })).structuredContent as { notesFromOmniply: { practice: string; checkedByOmniply: string; writtenThisWayOnPurpose: string[] } }).notesFromOmniply
    expect(notes.checkedByOmniply).toBe('Omniply’s check of the facts, numbers and claims. The letter: points still open (see pointsStillOpen). The second article: passed.')
    expect(notes.practice).toContain('Australia')
    for (const s of ['never sell anything', 'No price is ever printed', 'links to any one website only once', 'conversational letter', 'The sites are a deliberate choice', 'base it on what the linked article itself says', 'The send time of an issue that is waiting for review is the planned one', 'permitted to promote their own products on the pages the teasers link to', 'some promotion is always there, and that is accepted']) expect(notes.writtenThisWayOnPurpose.join(' '), s).toContain(s)
    expect(newsletterChecked({ featureArticle: { check: { passed: true, errors: [], attempts: 2, repaired: [{ check: 'claim', quote: 'q', why: 'w' }] } } })).toContain('The letter: passed, after Omniply corrected 1 point.')
    expect(newsletterChecked({ featureArticle: { check: { passed: false, errors: [], attempts: 2, resolvedBy: 'owner' } }, secondaryArticle: { body: 'x' } })).toBe('Omniply’s check of the facts, numbers and claims. The letter: was flagged; the account holder confirmed it as correct as written. The second article: no record of a check.')
  })

  it('leaves the practice line out where the account holds nothing, and uses American spelling outside the listed countries', async () => {
    brand.value = null
    expect(((await call('get_article', { id: 'a1' })).structuredContent as { notesFromOmniply: Record<string, unknown> }).notesFromOmniply.practice).toBeUndefined()
    expect(practiceLine({ industry: 'Chiropractor', primarySpecialization: 'sports_injury', addressCountryName: 'United States', organizationCountryCode: 'US' })).toBe('Practice: Chiropractor (sports injury), United States. Its content is written in American spelling.')
    expect(practiceLine({})).toBeNull()
  })

  it('says when an issue goes out, also while it waits for review', async () => {
    // In review: the planned time, the issue's date at the practice's usual send time.
    const list = (await call('list_content', {})).structuredContent as { newsletters: Array<{ id: string; sends: string; state: string }> }
    const inReview = list.newsletters.find((n) => n.id === 'n1')!
    expect(inReview.sends).toMatch(/Tuesday, January 12, 2027 at 9:00 AM EST/)
    expect(JSON.stringify(list)).not.toContain('sendsAt')
    expect(((await call('get_newsletter', { id: 'n1' })).structuredContent as { sends: string }).sends).toBe(inReview.sends)
    const settings = { sendTime: '09:00', timezone: 'America/New_York' }
    const issue = { status: 'ready_for_review', issueDate: new Date('2027-01-12T00:00:00Z') }
    expect(sendsLine(issue, settings, new Date('2027-01-05T12:00:00Z'))).toBe('Planned for Tuesday, January 12, 2027 at 9:00 AM EST. The time becomes final when the account holder approves.')
    expect(sendsLine(issue, settings, new Date('2027-01-20T12:00:00Z'))).toBe('Its planned send time, Tuesday, January 12, 2027 at 9:00 AM EST, has passed. If it is approved now, it goes out within minutes.')
    // An issue that is back in review, with the send time of an earlier approval still on it, is not called approved.
    expect(sendsLine({ ...issue, scheduledFor: new Date('2027-01-12T14:00:00Z') }, settings, new Date('2027-01-05T12:00:00Z'))).toMatch(/^Planned for /)
    expect(plannedSend(issue.issueDate, settings, new Date('2027-01-20T12:00:00Z')).passed).toBe(true)
    // Approved, sent, not ready, and an account without delivery settings.
    expect(sendsLine({ status: 'scheduled', scheduledFor: new Date('2027-01-12T14:00:00Z'), issueDate: issue.issueDate }, settings)).toBe('Approved. Scheduled to send on Tuesday, January 12, 2027 at 9:00 AM EST.')
    expect(sendsLine({ status: 'sent', sentAt: new Date('2027-01-12T14:00:00Z'), issueDate: issue.issueDate }, settings)).toBe('Sent on Tuesday, January 12, 2027 at 9:00 AM EST.')
    expect(sendsLine({ status: 'generating', issueDate: issue.issueDate }, settings)).toContain('Not known yet')
    expect(sendsLine(issue, null)).toBe('Not set: newsletter delivery is not set up for this account yet.')
    delivery.row = null
    expect(((await call('get_newsletter', { id: 'n1' })).structuredContent as { sends: string }).sends).toContain('Not set')
  })

  it('names a change in the client’s words, and an undo as putting that change back', async () => {
    expect(['subject_line', 'preview_text', 'letter.body', 'second_article.title', 'teaser_2.cta', 'tip_3', 'fact_1', 'trivia.answer', 'joke'].map(partInWords)).toEqual(['the subject line', 'the preview text', 'the letter', 'the second article', 'a teaser', 'a tip', 'a fact', 'the trivia', 'the joke'])
    await call('edit_newsletter', { id: 'n1', part: 'subject_line', replace_with: 'Look up from your phone' })
    await call('undo_last_edit', { kind: 'newsletter', id: 'n1' })
    expect(mem.tables.connectorAction.map((a) => a.summary)).toEqual(['Changed the subject line of the newsletter “Your neck and your phone”', 'Put back the change to the subject line of the newsletter “Your neck and your phone”'])
    expect(putBackInWords('Changed the text of the article “A”', 'article')).toBe('Put back the change to the text of the article “A”')
    expect(putBackInWords(null, 'newsletter')).toBe('Put back the last change to the newsletter')
  })

  it('carries the standing rules for a review in the connection’s own instructions', () => {
    for (const s of ['Read the notes from Omniply that come with it first', 'Separate what you think must be fixed from what is optional', 'Say what you could not verify', 'not the practice’s legal adviser', 'only on the account holder’s word, one point at a time', 'Never add a price to an article or a newsletter', 'show them your wording first and save it only after they confirm it', 'Change only what is waiting for review'.toLowerCase()]) expect(INSTRUCTIONS.toLowerCase(), s).toContain(s.toLowerCase())
    expect(INSTRUCTIONS.match(VENDOR_NAMES)).toBeNull()
    expect(TOOLS.find((t) => t.name === 'edit_article')!.description).toContain('Change a main heading only when the account holder asks for it.')
    for (const tool of ['edit_article', 'edit_newsletter']) expect(TOOLS.find((t) => t.name === tool)!.description, tool).toContain('show them your wording first and save it only after they confirm it')
  })
})

describe('editing an article', () => {
  it('replaces one passage, keeps the rest, rebuilds the table of contents and keeps the version before', async () => {
    const out = await call('edit_article', { id: 'a1', find: '<p>Sitting all day strains the lower back.</p>', replace_with: '<p>Sitting for hours strains the <strong>lower back</strong>.</p>' })
    expect(out.isError).toBe(false)
    expect(out.structuredContent).toMatchObject({ saved: true, changed: ['text'], canBeUndone: true })
    const body = row<{ bodyHtml: string }>('sitePage', 'p1').bodyHtml
    expect(body).toContain('<p>Sitting for hours strains the <strong>lower back</strong>.</p>')
    expect(body).toContain('<figure class="diagram"><img src="https://cdn.example.com/d1.png" alt="A desk set-up"></figure>')
    expect(body.match(/article-toc/g)).toHaveLength(1)
    expect(mem.tables.contentVersion).toHaveLength(1)
    expect(mem.tables.contentVersion[0]).toMatchObject({ targetKind: 'article', targetId: 'a1', source: 'connector', userId: 'u1', connectionId: 'con1' })
    expect((mem.tables.contentVersion[0].before as { bodyHtml: string }).bodyHtml).toBe(BODY)
    // The record shows the client what was changed, before and after.
    expect(mem.tables.connectorAction[0]).toMatchObject({ tool: 'edit_article', kind: 'change', ok: true, targetKind: 'article', targetId: 'a1', before: '<p>Sitting all day strains the lower back.</p>', after: '<p>Sitting for hours strains the <strong>lower back</strong>.</p>' })
    expect(String(mem.tables.connectorAction[0].summary)).toContain('Changed the text of the article')
    expect(row<{ status: string }>('articleJob', 'a1').status).toBe('enriched')
  })

  it('refuses a passage that is not there, or that stands there more than once, and changes nothing', async () => {
    expect(String((await call('edit_article', { id: 'a1', find: '<p>Not in the article.</p>', replace_with: '<p>x</p>' })).structuredContent.error)).toContain('does not stand in the article')
    // The heading also stands in the table of contents; that copy does not count.
    expect((await call('edit_article', { id: 'a1', find: 'Why it hurts', replace_with: 'Why sitting hurts' })).isError).toBe(false)
    expect(String((await call('edit_article', { id: 'a1', find: '<p>', replace_with: '<p>' })).structuredContent.error)).toContain('times')
    expect((await call('edit_article', { id: 'a1', find: '<p>x</p>' })).isError).toBe(true)
    expect((await call('edit_article', { id: 'a1' })).isError).toBe(true)
  })

  it('stores no script, no styling and no foreign tag from an assistant, and keeps a picture that was already there', () => {
    const was = '<figure class="diagram"><img src="https://cdn.example.com/d1.png" alt="A desk set-up"></figure><p>Old.</p>'
    const clean = sanitizeArticleFragment('<figure class="diagram"><img src="https://cdn.example.com/d1.png" alt="A desk set-up"></figure><p onclick="x()" style="color:red">New <a href="javascript:alert(1)">bad</a> <a href="https://example.org/a" onmouseover="x()">good</a></p><script>alert(1)</script><img src="https://evil.example/x.png"><iframe src="https://evil.example"></iframe>', was)
    expect(clean).toBe('<figure class="diagram"><img src="https://cdn.example.com/d1.png" alt="A desk set-up"></figure><p>New <a>bad</a> <a href="https://example.org/a">good</a></p>')
  })

  it('does not change an article that is published, and does not take most of an article out in one step', async () => {
    const published = await call('edit_article', { id: 'a2', title: 'A title that is long enough' })
    expect(published.isError).toBe(true)
    expect(String(published.structuredContent.error)).toContain('This article is published')
    expect(row<{ seoTitle: string }>('sitePage', 'p2').seoTitle).toBe('Back Pain at the Desk: What Helps')
    const gutted = await call('edit_article', { id: 'a1', find: BODY.slice(BODY.indexOf('<h2 id="why-it-hurts">')), replace_with: '<p>Short.</p>' })
    expect(String(gutted.structuredContent.error)).toContain('more than a third')
    expect(row<{ bodyHtml: string }>('sitePage', 'p1').bodyHtml).toBe(BODY)
    expect(mem.tables.contentVersion).toHaveLength(0)
  })

  it('sets the title, the search description and the excerpt within their limits', async () => {
    expect((await call('edit_article', { id: 'a1', title: 'Short' })).isError).toBe(true)
    expect((await call('edit_article', { id: 'a1', excerpt: 'x'.repeat(161) })).isError).toBe(true)
    const out = await call('edit_article', { id: 'a1', title: 'Desk Pain: <b>What Really Helps</b>', search_description: 'A better description.' })
    expect(out.structuredContent.changed).toEqual(['title', 'search description'])
    expect(row('sitePage', 'p1')).toMatchObject({ seoTitle: 'Desk Pain: What Really Helps', title: 'Desk Pain: What Really Helps', seoDescription: 'A better description.' })
  })
})

describe('putting a change back', () => {
  it('restores the article as it stood, one step at a time', async () => {
    await call('edit_article', { id: 'a1', find: 'Sitting all day', replace_with: 'Sitting for hours' })
    await call('edit_article', { id: 'a1', title: 'A New Title That Is Long Enough' })
    expect((await call('undo_last_edit', { kind: 'article', id: 'a1' })).structuredContent).toMatchObject({ putBack: true })
    expect(row<{ seoTitle: string }>('sitePage', 'p1').seoTitle).toBe('Back Pain at the Desk: What Helps')
    expect(row<{ bodyHtml: string }>('sitePage', 'p1').bodyHtml).toContain('Sitting for hours')
    expect((await call('undo_last_edit', { kind: 'article', id: 'a1' })).isError).toBe(false)
    expect(row<{ bodyHtml: string }>('sitePage', 'p1').bodyHtml).toContain('Sitting all day')
    expect(String((await call('undo_last_edit', { kind: 'article', id: 'a1' })).structuredContent.error)).toBe('There is no change to put back.')
  })

  it('never puts back over something that was changed since, and never undoes what a person did in the app', async () => {
    await call('edit_article', { id: 'a1', find: 'Sitting all day', replace_with: 'Sitting for hours' })
    row<{ excerpt: string }>('sitePage', 'p1').excerpt = 'Changed by hand, without a version.'
    expect(String((await call('undo_last_edit', { kind: 'article', id: 'a1' })).structuredContent.error)).toContain('changed again since')
    expect(row<{ bodyHtml: string }>('sitePage', 'p1').bodyHtml).toContain('Sitting for hours')

    const before = stateOf('article', row('sitePage', 'p1'))
    row<{ excerpt: string }>('sitePage', 'p1').excerpt = 'Edited in the app.'
    await saveVersion('article', 'a1', before, stateOf('article', row('sitePage', 'p1')), { source: 'app', userId: 'u1' })
    expect(String((await call('undo_last_edit', { kind: 'article', id: 'a1' })).structuredContent.error)).toContain('made in the Omniply app')
    expect(row<{ excerpt: string }>('sitePage', 'p1').excerpt).toBe('Edited in the app.')
  })

  it('keeps the saves of one sitting in the app as one version, and only the newest thirty versions', async () => {
    const at = (min: number) => new Date(Date.UTC(2027, 0, 5, 10, min))
    const s = (n: number) => ({ bodyHtml: `v${n}` })
    await saveVersion('article', 'a9', s(0), s(1), { source: 'app', userId: 'u1' }, at(0))
    await saveVersion('article', 'a9', s(1), s(2), { source: 'app', userId: 'u1' }, at(5))
    expect(mem.tables.contentVersion).toHaveLength(1)
    expect(mem.tables.contentVersion[0]).toMatchObject({ before: s(0), afterHash: fingerprint(s(2)) })
    await saveVersion('article', 'a9', s(2), s(3), { source: 'app', userId: 'u1' }, at(30))
    await saveVersion('article', 'a9', s(3), s(3), { source: 'app', userId: 'u1' }, at(31))
    expect(mem.tables.contentVersion).toHaveLength(2)
    for (let i = 4; i < 40; i++) await saveVersion('article', 'a9', s(i - 1), s(i), { source: 'connector', userId: 'u1' }, at(31 + i))
    expect(mem.tables.contentVersion.length).toBeLessThanOrEqual(31)
  })
})

describe('reading and editing a newsletter', () => {
  it('returns every text under the name it is edited by, and the points our check left open', async () => {
    const n = (await call('get_newsletter', { id: 'n1' })).structuredContent as { state: string; text: Record<string, string>; pointsStillOpen: unknown[]; readyForApproval: boolean; cannotBeChangedHere: { teaserLinks: string[] } }
    expect(n.state).toBe('waiting for your review')
    expect(Object.keys(n.text)).toEqual(['subject_line', 'preview_text', 'letter.title', 'letter.teaser', 'letter.summary', 'letter.body', 'second_article.title', 'second_article.teaser', 'second_article.summary', 'second_article.body', 'teaser_1.headline', 'teaser_1.title', 'teaser_1.body', 'teaser_1.cta', 'tip_1', 'tip_2', 'fact_1', 'trivia.question', 'trivia.answer', 'joke'])
    expect(n.pointsStillOpen).toEqual([{ section: 'letter', flaggedWords: 'cures back pain within a week', why: 'This promises a result.' }])
    expect(n.readyForApproval).toBe(false)
    expect(n.cannotBeChangedHere.teaserLinks).toEqual(['https://example.org/posture'])
    // What the writer was given to work from, and the check's own record, do not go out.
    expect(JSON.stringify(n)).not.toContain('FACT:')
    expect(newsletterParts(row('newsletter', 'n1')).some((p) => p.part.includes('link'))).toBe(false)
  })

  it('changes one short part or one passage, sanitized, with the version before kept', async () => {
    expect((await call('edit_newsletter', { id: 'n1', part: 'tip_2', replace_with: 'Take a <b>short</b> walk.\nEvery hour.' })).isError).toBe(false)
    expect(row<{ quickHits: { tips: string[] } }>('newsletter', 'n1').quickHits.tips).toEqual(['Raise your screen.', 'Take a short walk. Every hour.'])
    const out = await call('edit_newsletter', { id: 'n1', part: 'second_article.body', find: 'A dark room', replace_with: 'A dark, <em>cool</em> room<script>x()</script>' })
    expect(out.isError).toBe(false)
    expect(row<{ secondaryArticle: { body: string; research: string } }>('newsletter', 'n1').secondaryArticle).toMatchObject({ body: '<p>A dark, <em>cool</em> room helps.</p>', research: 'FACT: two.' })
    expect(mem.tables.contentVersion).toHaveLength(2)
    expect(mem.tables.connectorAction[1]).toMatchObject({ tool: 'edit_newsletter', targetKind: 'newsletter', targetId: 'n1', before: 'A dark room', summary: 'Changed the second article of the newsletter “Your neck and your phone”' })
    // The record names what was changed in the client's words, never by our own field names.
    expect(JSON.stringify(mem.tables.connectorAction.map((a) => a.summary))).not.toMatch(/tip_2|second_article|\.body/)
  })

  it('refuses a part that does not exist, a link, an empty text, and anything on an issue that is scheduled', async () => {
    const unknown = await call('edit_newsletter', { id: 'n1', part: 'teaser_1.link', replace_with: 'https://evil.example' })
    expect(unknown.isError).toBe(true)
    expect(unknown.structuredContent.parts).toContain('teaser_1.cta')
    expect((await call('edit_newsletter', { id: 'n1', part: 'joke', replace_with: '<p> </p>' })).isError).toBe(true)
    expect((await call('edit_newsletter', { id: 'n1', part: 'subject_line', replace_with: 'x'.repeat(401) })).isError).toBe(true)
    const late = await call('edit_newsletter', { id: 'n2', part: 'subject_line', replace_with: 'Too late' })
    expect(String(late.structuredContent.error)).toContain('approved and scheduled')
    expect(row<{ subjectLine: string }>('newsletter', 'n2').subjectLine).toBe('Your neck and your phone')
    expect((await call('undo_last_edit', { kind: 'newsletter', id: 'n2' })).isError).toBe(true)
  })

  it('is no way around our check: a flagged piece is dealt with only when the flagged words are gone', async () => {
    // A change somewhere else in the letter leaves the point open (in the app, any edit by the client closes it).
    const elsewhere = await call('edit_newsletter', { id: 'n1', part: 'letter.body', find: 'Looking down at a phone', replace_with: 'Looking down at a screen' })
    expect(elsewhere.structuredContent.pointsStillOpen).toHaveLength(1)
    expect(row<{ featureArticle: { check: { resolvedBy?: string } } }>('newsletter', 'n1').featureArticle.check.resolvedBy).toBeUndefined()
    expect(String((await call('request_approval', { kind: 'newsletter', id: 'n1' })).structuredContent.error)).toContain('cannot be approved yet')
    // The flagged words themselves are changed: now it counts.
    const gone = await call('edit_newsletter', { id: 'n1', part: 'letter.body', find: 'This routine cures back pain within a week.', replace_with: 'Many people find this routine helps.' })
    expect(gone.structuredContent.pointsStillOpen).toEqual([])
    const letter = row<{ featureArticle: { check: { resolvedBy?: string; errors: unknown[] }; research: string } }>('newsletter', 'n1').featureArticle
    expect(letter.check.resolvedBy).toBe('edit')
    expect(letter.check.errors).toHaveLength(1)
    expect(letter.research).toBe('FACT: one.')
    // An assistant cannot hand in a check of its own.
    const forged = afterConnectorEdit({ title: 'T', teaser: 't', body: '<p>It cures back pain within a week.</p>', check: FLAGGED }, { title: 'T', teaser: 't', body: '<p>It cures back pain within a week!</p>', check: { passed: true, errors: [], attempts: 1 }, research: 'made up' }) as { check: { passed: boolean; resolvedBy?: string }; research?: string }
    expect(forged.check).toMatchObject({ passed: false })
    expect(forged.check.resolvedBy).toBeUndefined()
    expect(forged.research).toBeUndefined()
  })
})

describe('a flagged point is worked on with the client, not sent back to our writer', () => {
  it('tells the assistant the flagged words and the reason, and what to do about them', async () => {
    const refused = await call('request_approval', { kind: 'newsletter', id: 'n1' })
    expect(refused.isError).toBe(true)
    expect(String(refused.structuredContent.error)).toContain('change the flagged words with edit_newsletter')
    expect(refused.structuredContent.pointsStillOpen).toEqual([{ section: 'letter', flaggedWords: 'cures back pain within a week', why: 'This promises a result.' }])
    // A check that could not run names no words: that is settled in the app, and the assistant is told so.
    row<{ featureArticle: Record<string, unknown> }>('newsletter', 'n1').featureArticle.check = { passed: false, errors: [], attempts: 2, problem: 'the check did not answer' }
    const n = (await call('get_newsletter', { id: 'n1' })).structuredContent as { pointsStillOpen: Array<{ flaggedWords: string | null; why: string }> }
    expect(n.pointsStillOpen[0].flaggedWords).toBeNull()
    expect(n.pointsStillOpen[0].why).toContain('in the Omniply app')
    const edit = await call('edit_newsletter', { id: 'n1', part: 'letter.body', replace_with: '<p>A whole new letter.</p>' })
    expect(edit.structuredContent.pointsStillOpen).toHaveLength(1)
    expect(work.writer).not.toHaveBeenCalled()
    expect(work.fixer).not.toHaveBeenCalled()
    expect(mem.tables.connectorAllowance).toHaveLength(0)
  })

  it('does not put an edit back over a rewrite the client made in the app since', async () => {
    row<{ featureArticle: Record<string, unknown> }>('newsletter', 'n1').featureArticle.regenerations = 1
    await call('edit_newsletter', { id: 'n1', part: 'letter.title', replace_with: 'A new title' })
    row<{ featureArticle: Record<string, unknown> }>('newsletter', 'n1').featureArticle.regenerations = 2
    // The count moved in the app meanwhile: the content has changed since, so nothing is put back over it.
    expect(String((await call('undo_last_edit', { kind: 'newsletter', id: 'n1' })).structuredContent.error)).toContain('changed again since')
    expect(row<{ featureArticle: { title: string; regenerations: number } }>('newsletter', 'n1').featureArticle).toMatchObject({ title: 'A new title', regenerations: 2 })
  })

  it('puts a newsletter edit back', async () => {
    await call('edit_newsletter', { id: 'n1', part: 'subject_line', replace_with: 'Look up from your phone' })
    expect(row<{ subjectLine: string }>('newsletter', 'n1').subjectLine).toBe('Look up from your phone')
    expect((await call('undo_last_edit', { kind: 'newsletter', id: 'n1' })).structuredContent).toMatchObject({ putBack: true })
    expect(row<{ subjectLine: string }>('newsletter', 'n1').subjectLine).toBe('Your neck and your phone')
  })
})

describe('asking for sign-off', () => {
  it('approves nothing: it returns a link, and only the newest link for a piece works', async () => {
    const first = (await call('request_approval', { kind: 'article', id: 'a1' })).structuredContent as { signOffLink: string }
    expect(first.signOffLink).toMatch(new RegExp(`^${BASE}/approve/omp_[A-Za-z0-9_-]{40,}$`))
    expect(row<{ status: string }>('articleJob', 'a1').status).toBe('enriched')
    expect(work.publish).not.toHaveBeenCalled()
    const second = (await call('request_approval', { kind: 'article', id: 'a1' })).structuredContent as { signOffLink: string }
    expect((await approvalFor(first.signOffLink.split('/').pop()))?.closed).toBe('expired')
    expect((await approvalFor(second.signOffLink.split('/').pop()))?.closed).toBeNull()
    // Only a fingerprint of the link is kept.
    expect(JSON.stringify(mem.tables.connectorApproval)).not.toContain(second.signOffLink.split('/').pop())
  })

  it('refuses what cannot be approved anyway: an open point, no delivery set up, an open edit request, a published piece', async () => {
    const open = await call('request_approval', { kind: 'newsletter', id: 'n1' })
    expect(open.isError).toBe(true)
    expect(open.structuredContent.pointsStillOpen).toHaveLength(1)
    row<{ featureArticle: Record<string, unknown> }>('newsletter', 'n1').featureArticle.check = { passed: true, errors: [], attempts: 1 }
    work.delivery.value = null
    expect(String((await call('request_approval', { kind: 'newsletter', id: 'n1' })).structuredContent.error)).toContain('delivery is not set up')
    mem.tables.articleEditRequest.push({ id: 'e1', sitePageId: 'p1', status: 'open' })
    expect(String((await call('request_approval', { kind: 'article', id: 'a1' })).structuredContent.error)).toContain('edit request')
    expect((await call('request_approval', { kind: 'article', id: 'a2' })).isError).toBe(true)
    expect(mem.tables.connectorApproval).toHaveLength(0)
  })
})

describe('the sign-off page', () => {
  let app: FastifyInstance
  const form = (o: Record<string, string>) => new URLSearchParams(o).toString()
  const get = (path: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url: P + path, headers: { host: HOST, ...headers } })
  const post = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: P + path, headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded', origin: BASE, ...headers }, payload: form(body) })
  const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie'] ?? '').split(';')[0]

  beforeEach(async () => {
    app = Fastify()
    await app.register(connectorRoutes, { prefix: P })
    await app.ready()
    row<{ featureArticle: Record<string, unknown> }>('newsletter', 'n1').featureArticle.check = { passed: true, errors: [], attempts: 1 }
  })

  async function link(kind: 'article' | 'newsletter', id: string, caller: Caller = one): Promise<string> {
    const out = await call('request_approval', { kind, id }, caller)
    return new URL((out.structuredContent as { signOffLink: string }).signOffLink).pathname
  }
  async function signIn(path: string, email: string): Promise<string> {
    sent.mails.length = 0
    const codeStep = await post(`${path}/signin`, { email })
    expect(codeStep.body).toContain('Check your email')
    const code = /code is (\d{3}) (\d{3})/.exec(sent.mails[0].text)!
    expect(sent.mails[0].text).toContain('sign-off page')
    const done = await post(`${path}/code`, { email, code: code[1] + code[2] })
    expect(done.statusCode).toBe(303)
    expect(done.headers.location).toBe(path)
    return cookieOf(done)
  }

  it('does nothing for a link alone: without the client’s own sign-in nothing is shown and nothing is approved', async () => {
    const path = await link('newsletter', 'n1')
    const page = await get(path)
    expect(page.body).toContain('Confirm it is you')
    expect(page.body).not.toContain('Your neck and your phone')
    expect((await get(`${path}/preview`)).statusCode).toBe(404)
    const pressed = await post(path, { decision: 'approve' })
    expect(pressed.body).toContain('Please sign in again.')
    expect(work.approve).not.toHaveBeenCalled()
    expect(row<{ status: string }>('newsletter', 'n1').status).toBe('ready_for_review')
  })

  it('asks for a fresh code every time: the browser remembered from connecting a chat tool opens nothing here', async () => {
    const path = await link('newsletter', 'n1')
    // An assistant working inside the client's own browser has this cookie. It must not be enough.
    const remembered = `omniply_connector=${await newSession('u1')}`
    const page = await get(path, { cookie: remembered })
    expect(page.body).toContain('Confirm it is you')
    expect(page.body).toContain('value="owner@clinic-one.test"')
    expect(page.body).not.toContain('Approve and schedule')
    expect((await get(`${path}/preview`, { cookie: remembered })).statusCode).toBe(404)
    expect((await post(path, { decision: 'approve' }, { cookie: remembered })).body).toContain('Please sign in again.')
    expect((await post(path, { decision: 'approve' }, { cookie: remembered.replace('omniply_connector', 'omniply_signoff') })).body).toContain('Please sign in again.')
    expect(work.approve).not.toHaveBeenCalled()

    // The code from the email opens it, for one hour, for the sign-off pages only.
    sent.mails.length = 0
    await post(`${path}/signin`, { email: 'owner@clinic-one.test' })
    const code = /code is (\d{3}) (\d{3})/.exec(sent.mails[0].text)!
    const done = await post(`${path}/code`, { email: 'owner@clinic-one.test', code: code[1] + code[2] })
    const setCookie = String(done.headers['set-cookie'])
    expect(setCookie).toMatch(/^omniply_signoff=oms_[A-Za-z0-9_-]+; Max-Age=3600; Path=\/approve; HttpOnly; Secure; SameSite=Lax$/)
    const cookie = setCookie.split(';')[0]
    expect((await get(path, { cookie })).body).toContain('Approve and schedule this newsletter')
    // It is not a way into connecting a chat tool, and after the hour it asks again.
    expect(await seatForSession(cookie.split('=')[1])).toBeNull()
    for (const sessionRow of mem.tables.connectorSession) sessionRow.expiresAt = new Date(Date.now() - 1000)
    expect((await get(path, { cookie })).body).toContain('Confirm it is you')
    expect((await post(path, { decision: 'approve' }, { cookie })).body).toContain('Please sign in again.')
    expect(work.approve).not.toHaveBeenCalled()
  })

  it('shows the signed-in client what will happen and the piece itself, and approves once on their press', async () => {
    await call('edit_newsletter', { id: 'n1', part: 'tip_1', replace_with: 'Raise your screen a little.' })
    const path = await link('newsletter', 'n1')
    const cookie = await signIn(path, 'owner@clinic-one.test')
    const page = await get(path, { cookie })
    expect(page.statusCode).toBe(200)
    expect(page.headers['content-security-policy']).toContain("frame-src 'self'")
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'")
    for (const s of ['Approve this newsletter?', 'Your neck and your phone', 'Signed in as owner@clinic-one.test for Clinic One', 'Tuesday, January 12, 2027 at 9:00 AM EST', 'the tag “newsletter-subscriber”', 'Clinic One (hello@clinic-one.test)', 'Changed a tip of the newsletter', 'Approve and schedule this newsletter', 'Nothing has been approved yet']) expect(page.body, s).toContain(s)
    expect(page.body).toContain(`<iframe class="piece" sandbox title="The newsletter as it stands now" src="${path}/preview">`)
    const preview = await get(`${path}/preview`, { cookie })
    expect(preview.body).toContain('The issue as it would be sent.')
    expect(preview.headers['content-security-policy']).toContain("frame-ancestors 'self'")
    expect(preview.headers['content-security-policy']).not.toContain('script')

    const pressed = await post(path, { decision: 'approve' }, { cookie })
    expect(pressed.body).toContain('Approved.')
    expect(pressed.body).toContain('scheduled to send on Tuesday, January 12, 2027 at 9:00 AM EST')
    expect(work.approve).toHaveBeenCalledTimes(1)
    expect(work.approve.mock.calls[0].slice(0, 2)).toEqual(['n1', 'u1'])
    expect(mem.tables.connectorAction.at(-1)).toMatchObject({ tool: 'sign_off', kind: 'change', ok: true, userId: 'u1', targetId: 'n1' })
    expect(String(mem.tables.connectorAction.at(-1)!.summary)).toContain('owner@clinic-one.test approved the newsletter')
    // The link has done its work.
    expect((await post(path, { decision: 'approve' }, { cookie })).statusCode).toBe(410)
    expect((await get(path, { cookie })).body).toContain('already been used')
    expect(work.approve).toHaveBeenCalledTimes(1)
  })

  it('publishes an article the same way, as the seat who pressed the button', async () => {
    const path = await link('article', 'a1')
    const cookie = await signIn(path, 'owner@clinic-one.test')
    const page = await get(path, { cookie })
    for (const s of ['Approve this article?', 'Back Pain at the Desk: What Helps', 'is scheduled on clinic-one.test and goes live there on Tuesday, March 2, 2027', 'An email announcing the article', 'The social posts for this article are then written', 'cannot be taken back']) expect(page.body, s).toContain(s)
    const preview = await get(`${path}/preview`, { cookie })
    expect(preview.body).toContain('Sitting all day strains the lower back.')
    expect(preview.body).not.toContain('article-toc')
    const pressed = await post(path, { decision: 'approve' }, { cookie })
    expect(pressed.body).toContain('Approved.')
    expect(work.publish).toHaveBeenCalledWith('a1', 'u1')
  })

  it('does not approve for a seat of another account, or for a form sent from another website', async () => {
    const path = await link('newsletter', 'n1')
    const stranger = await signIn(path, 'owner@clinic-two.test')
    const page = await get(path, { cookie: stranger })
    expect(page.statusCode).toBe(403)
    expect(page.body).toContain('belongs to a different account')
    expect(page.body).not.toContain('Your neck and your phone')
    expect((await get(`${path}/preview`, { cookie: stranger })).statusCode).toBe(404)
    expect((await post(path, { decision: 'approve' }, { cookie: stranger })).statusCode).toBe(403)
    const cookie = await signIn(path, 'owner@clinic-one.test')
    expect((await post(path, { decision: 'approve' }, { cookie, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403)
    expect(work.approve).not.toHaveBeenCalled()
    // "Use a different email address" forgets the browser.
    const other = await post(`${path}/other`, {}, { cookie })
    expect(other.body).toContain('Confirm it is you')
    expect((await get(path, { cookie })).body).toContain('Confirm it is you')
  })

  it('refuses when the piece has changed state or a point is open again, and when the link has run out', async () => {
    const path = await link('newsletter', 'n1')
    const cookie = await signIn(path, 'owner@clinic-one.test')
    row<{ featureArticle: Record<string, unknown> }>('newsletter', 'n1').featureArticle.check = FLAGGED
    const blocked = await get(path, { cookie })
    expect(blocked.body).toContain('cannot be approved yet')
    expect(blocked.body).toContain('cures back pain within a week')
    expect(blocked.body).not.toContain('Approve and schedule this newsletter')
    await post(path, { decision: 'approve' }, { cookie })
    expect(work.approve).not.toHaveBeenCalled()

    row<{ status: string }>('newsletter', 'n1').status = 'scheduled'
    expect((await get(path, { cookie })).body).toContain('There is nothing left to approve')
    row<{ status: string }>('newsletter', 'n1').status = 'ready_for_review'
    row<{ featureArticle: Record<string, unknown> }>('newsletter', 'n1').featureArticle.check = { passed: true, errors: [], attempts: 1 }
    mem.tables.connectorApproval[0].expiresAt = new Date(Date.now() - 1000)
    const late = await post(path, { decision: 'approve' }, { cookie })
    expect(late.statusCode).toBe(404)
    expect(late.body).toContain('works once and for 24 hours')
    expect((await get('/approve/omp_' + 'x'.repeat(43), { cookie })).body).toContain('works once and for 24 hours')
    expect(work.approve).not.toHaveBeenCalled()
  })

  it('tells the client to contact us when the CRM refuses our connection, because trying again will not help', async () => {
    const path = await link('newsletter', 'n1')
    const cookie = await signIn(path, 'owner@clinic-one.test')
    work.approve.mockRejectedValueOnce(new Error('Invalid Private Integration token'))
    const failed = await post(path, { decision: 'approve' }, { cookie })
    expect(failed.body).toContain('Your Omniply CRM connection is not working, so the newsletter could not be scheduled. Nothing was sent. Please contact support.')
    expect(failed.body).not.toContain('try again')
    expect(failed.body.match(VENDOR_NAMES)).toBeNull()
    expect(row<{ status: string }>('newsletter', 'n1').status).toBe('ready_for_review')
    for (const refusal of ['Invalid Private Integration token', 'Unauthorized', 'The token is expired', 'Invalid JWT', 'GHL API error (401)', 'GHL API error (403)']) expect(crmConnectionIsDown(refusal), refusal).toBe(true)
    for (const other of ['GHL API error (422)', 'GHL API error (500)', 'fetch failed', 'Tag not found', '']) expect(crmConnectionIsDown(other), other).toBe(false)
    expect(CRM_DOWN_NEWSLETTER.match(VENDOR_NAMES)).toBeNull()
  })

  it('keeps the link usable when the approval itself does not go through, and says so without internals', async () => {
    const path = await link('newsletter', 'n1')
    const cookie = await signIn(path, 'owner@clinic-one.test')
    work.approve.mockRejectedValueOnce(new Error('GHL API 422 from leadconnectorhq: invalid campaign'))
    const failed = await post(path, { decision: 'approve' }, { cookie })
    expect(failed.body).toContain('could not be scheduled just now. Nothing was sent.')
    expect(failed.body.match(VENDOR_NAMES)).toBeNull()
    expect(mem.tables.connectorAction.at(-1)).toMatchObject({ tool: 'sign_off', ok: false })
    expect((await post(path, { decision: 'approve' }, { cookie })).body).toContain('Approved.')
  })

  it('never names the CRM vendor on any of its pages, and clears old requests and versions in the nightly run', async () => {
    const view = { kind: 'newsletter' as const, title: 'T', willHappen: ['It goes to every contact in your Omniply CRM who has the tag “x”.'], blocked: null, openPoints: [], changes: [], button: 'Approve' }
    const pages = [signOffPage({ token: 'omp_x', view, email: 'a@b.test', accountName: 'Clinic', askedFrom: 'Chat Tool' }), otherAccountPage({ token: 'omp_x', email: 'a@b.test' }), signOffDonePage({ title: 'T', done: 'Done.' }), signOffClosedPage('used'), signOffClosedPage('expired'), JSON.stringify(TOOLS.map(describeTool))]
    for (const html of pages) expect(html.match(VENDOR_NAMES)).toBeNull()
    await link('article', 'a1')
    await call('edit_article', { id: 'a1', title: 'A New Title That Is Long Enough' })
    mem.tables.connectorApproval[0].createdAt = new Date(Date.now() - 31 * 86_400_000)
    mem.tables.contentVersion[0].createdAt = new Date(Date.now() - 91 * 86_400_000)
    await connectorHousekeeping()
    expect(mem.tables.connectorApproval).toHaveLength(0)
    expect(mem.tables.contentVersion).toHaveLength(0)
  })
})

describe('the small pure parts', () => {
  it('cuts an article at its main headings', () => {
    expect(articleSections('<h2>One</h2><p>a</p><h2 id="two">Two <em>b</em></h2><p>c</p>').map((s) => [s.number, s.heading])).toEqual([[1, 'One'], [2, 'Two b']])
    expect(articleSections('<p>only an intro</p>')).toEqual([{ number: 1, heading: null, html: '<p>only an intro</p>' }])
  })
})
