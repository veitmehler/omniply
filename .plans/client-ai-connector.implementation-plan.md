# Client AI Connector: Implementation Plan

Status: IN BUILD. Plan agreed 2026-12-27, Veit has ruled on every decision (section 12).
- Phase 0 (trial) and phase 1 (foundations): built, on staging, passed Veit's own tests with the real Claude app (2026-12-27 and 2026-12-28).
- Phase 2 (content tools, versions and undo, sign-off page): built and on staging 2026-12-28; awaiting Veit's test.

Veit's rulings of 2026-12-28, after the phase 1 and 2 hand-overs. They replace what the sections below say:
- The wording of the Settings card and the sign-in pages is approved as built.
- NO rewriting through the connector. `regenerate_newsletter_section` and `fix_flagged_point` (section 4) were built and taken out again: an assistant would too easily tell a client "let's have that written again". The assistant is shown the flagged words with the reason and edits them with the client. Regenerating a section stays a button in the app. With that, no tool costs us anything, and the daily allowance (section 7) has nothing to count; its code is kept, unused.
- The sign-off page (section 6) asks for a FRESH code by email every time, good for one hour. The browser remembered for 30 days from connecting a chat tool does not open it: an assistant working inside the client's own browser would otherwise be taken for the client and could press the button.
- The live hostile conversation (section 10, phase 2) runs on staging against the bench clinic account.
- NOTES FROM OMNIPLY for a reviewing assistant (Veit, 2026-12-28, after his first real review test): every article and newsletter an assistant reads comes with the practice's facts (type, country, spelling), what our checks left on record, what is written that way on purpose, and what we have not verified. The connection's instructions carry the standing rules for a review, including "never add a price". A skill file was considered and set aside: it reaches only clients who install it, on one chat tool, and cannot be specific to a practice or a piece. Code: `connector/review-notes.ts`. These are guidance, not a lock; what must hold is enforced by the server.
- Phase 3, started 2026-12-28 on Veit's word. His rulings for it:
  - CONVERSATIONS: reading and replying, built. A reply goes out on the channel the person last wrote on. EMAIL replies are possible: in the thread and under the subject of the email they answer ("Re: ..."), formatted as an email. The assistant NEVER starts a new conversation.
  - CALENDARS, built: moving works as the booking assistant does it (the new time is booked first, then the old appointment is removed and a note on the contact records the move). Cancelling MARKS the appointment as cancelled, it is never deleted. Booking is only for a contact that already exists; no tool creates a contact. The calendars are the ones set up as services for the AI receptionist, and no others. Free times come from the AI receptionist's own function. Nothing is written into the AI receptionist's own record of bookings.
  - OPEN, for Veit: "a confirmation should always go out when a booking is moved or cancelled". Confirmations are sent by each practice's own CRM automations, not by the connector, so the connector cannot guarantee one. Each tool says what it knows will go out and says plainly where nothing will. How "always" is ensured is his decision.
  - Not proven against a real CRM yet: staging has no working CRM key.
  - CANCELLATION AUTOMATION (Veit, 2026-12-29): a "Booking Cancellation" automation goes into the snapshot. `cancel_appointment` looks for an automation of exactly that name and says plainly when there is none. Email template: `.documentation/email-templates/booking-cancellation.html` (wording for his review). The CRM's workflow interface (in Labs since 2026-10-28, switched on per account under Settings > Labs) can create it once our key may edit and publish workflows; our app holds only "view workflows" today.
  - A booking or move through the connector writes the contact's "Booking Time" field, as the AI receptionist does: the practice's confirmation email prints it.
  - SOCIAL POSTS, his rulings of 2026-12-29: "their own pictures" = anything they made in a chat (passed as a link), uploaded, or already have in their CRM's media storage, plus the pictures of the articles we produced for them. A new post appears in the CRM's planner only. Every post in the planner may be changed, also one made by hand. Any kind the planner schedules (post, story, reel, several pictures, video). NO "hold back" tool: it was this plan's own addition and is dropped.
  - Social, built: `list_social_accounts`, `list_my_pictures`, `list_scheduled_posts`, `create_post`. Since 2026-12-29 the app may view the planner's posts (new app version, new grant). The planner stores ONE POST PER NETWORK ACCOUNT (seen on the demo), so a post for several accounts is created as one planner post each. A VIDEO made in a chat is taken by its link (up to 300 MB), checked, and put into the media storage of the practice's CRM (Veit: "that flow has to work"); the upload call is written from the CRM's interface description and not yet run against a real account.
  - TWO LIMITS REMOVED on Veit's word (2026-12-29, "let's fix these first"): (1) a practitioner can be asked for where several share ONE team calendar: the appointment is assigned to that team member, the list shows who each appointment is with, and a move keeps the practitioner when free at the new time (else the calendar assigns and the tool says so), as the AI receptionist does; (2) a video from a link no longer makes the chat tool wait: `create_post` looks at the link, queues a background job and hands back a ticket (`check_video_post` reads the outcome), the limit is the CRM's own 500 MB, and the time must be at least 15 minutes ahead.
  - `move_post` and `edit_post_caption`: built 2026-12-29 after one test post on the demo planner (Veit's yes; created 300 days ahead, edited, read back, removed). Proven: the planner REFUSES an edit that does not carry the accounts and the media (nothing changes), and takes one that sends the whole post back (pictures kept). So both tools read the post, change one thing, send everything back and read it again. A post with settings of its own that the planner will not take back is left alone.
- Phase 4: not started. Production: nothing of the connector is live yet.

Decided while building phase 2 (for Veit's review, each is the stricter choice):
- An edit through the connector closes a point our check flagged only when the flagged words are gone from the text. In the app, any edit of the piece closes it.
- Undo through the connector puts back only changes made through the connector, and only while nothing has changed since.
- An article edit may not remove more than about 40% of the article's words in one step.
- `get_article` passes on the verdict of our quality review, not its internal notes.
- Not offered through the connector, beyond the plan's list: changing a teaser's link, a recipe or the video.
- The sign-off page names the audience by its tag. The number of contacts (plan section 6) is not shown yet: it needs a CRM call we do not have, and comes with the CRM work in phase 3.

## 1. What this is

A connection that a client adds to their own AI chat tool (Claude, ChatGPT, Gemini, Perplexity and others). Once connected, the client works on their Omniply content and their CRM in conversation with their assistant, instead of clicking through the platform.

Example of a session:

> "Show me what is waiting for my review."
> "In the footwear article, the second section is too long. Cut it by a third and keep the part about arch support."
> "Change the newsletter subject line to something shorter."
> "Who wrote to us since yesterday? Draft a reply to the last one."
> "Move Thursday's social posts to Friday morning."
> "I'm happy with the newsletter. Approve it."

The last request does not approve anything. It returns a link to a confirmation page that the client opens and signs off themselves (section 6).

## 2. Rulings this plan follows (Veit, 2026-12-27)

1. It is a **custom connection** the client adds to their own chat tool. The client works with the assistant in conversation; the assistant does not run by itself.
2. **Approval is signed off by the actual client**, on a confirmation page. The assistant can never approve, publish or send on its own.
3. **No fact-check tool of our own.** The pipeline already fact-checks. The client's assistant can read a text and its sources and suggest changes.
4. **CRM scope: conversations and calendars first, then the scheduling of social posts.** Nothing else for now.
5. It must work in **any chat tool that accepts a custom connection**, not in one vendor's product.
6. No directory listings. This is not the booking connector and does not replace it.

Rulings on the details, the same day:

7. **Sign-in:** a code sent to the email of one of the account's seats.
8. **Replies to contacts:** the chat tool's own "may I send this?" is enough. The confirmation page is for approving and publishing content only.
9. **Appointments can be cancelled** from the chat, not only moved: "the AI is working with the client at the same time."
10. **Social posts:** the client can also create their own posts through the connector and schedule them, and sees every post in the planner, including those made by hand. Pictures are the client's own only; our picture generator is not offered here.
11. **A switch inside the app**, which each client turns on for themselves, and **one address for everyone**: `mcp.omniply.io`, provided it does not interfere with the booking connection for AI agents (it does not; see section 5).
12. **CRM switches are on by default** on the connect page, with one plain sentence about what the chat tool then sees. Veit's view: the CRM is a marketing tool and holds no patient records.
13. **Order:** content first, then CRM.

Standing rules that also apply: the CRM vendor is never named to a client ("your Omniply CRM"); no price reaches a writer; every production deploy needs Veit's go; customer-facing wording needs his review.

## 3. What exists today, and what is missing

From a survey of the code on 2026-12-27.

| Piece | State |
|---|---|
| A connector | Two exist, both for booking by a patient's assistant. They identify a clinic, not a person, so they cannot be used for editing. |
| Sign-in for a chat tool | Does not exist. Every chat tool requires the client to sign in to us from inside the tool. |
| Reading and editing content | Every function exists inside the app: read, edit, regenerate a section, "fix this point", approve, publish. |
| Undo for an edit | Does not exist. An edit overwrites the text. |
| A record of who changed what | Does not exist for content edits. |
| Permissions per connection | Do not exist. Today every member can do everything. |
| CRM functions | About 60 exist, covering conversations, calendars and the social planner among others. |
| CRM permissions of our app | Conversations and calendars are held. Social posts: create and change are held; reading the planner's list is not. |

Two facts shape the design:

- **Most clients have no password with us.** They enter the app through the CRM's own sign-on. So the sign-in for a chat tool cannot be "log in with your Omniply password". Section 5 proposes the answer.
- **Today's functions trust the caller.** They were written for a person clicking buttons in our own screens. An assistant calls them faster, more often and in orders nobody planned for. Section 7 lists the guards that must exist first.

## 4. What the client can do, and through which tools

Each tool is either a read (the chat tool may run it freely) or a change (the chat tool asks the client first). Every tool is marked as one or the other, because several chat tools treat an unmarked tool as a change and some refuse a tool that mixes both.

### Content

| Tool | Kind | What it does |
|---|---|---|
| `list_content` | read | Articles, newsletters and social runs with their state: waiting for review, flagged, approved, scheduled, sent. |
| `get_article` | read | The full text, its headings, its sources, and what the pipeline's checks said. |
| `get_newsletter` | read | Every section, the subject line, the checks and any open points. |
| `edit_article` | change | Replace a passage or a section. Saved as a new version (undo exists). |
| `edit_newsletter` | change | Change the subject line, preview text or a section's text. |
| `regenerate_newsletter_section` | change | Have one section written again. Limited per issue, as in the app. |
| `fix_flagged_point` | change | The existing "fix this point for me" on a flagged sentence. |
| `undo_last_edit` | change | Put back the version before the last edit. |
| `request_approval` | change | Does NOT approve. Creates a sign-off request and returns the link to the confirmation page. |

Not offered: rewriting a whole article, restarting the pipeline, re-enriching, "approve all", confirming a flagged check as correct. They are costly, destructive or a way around a check, and they stay as deliberate actions in the app.

### CRM: conversations

| Tool | Kind | What it does |
|---|---|---|
| `list_conversations` | read | Recent and unread threads, with the contact's name and channel. |
| `get_conversation` | read | The messages of one thread. |
| `send_reply` | change | Send a reply in an existing thread, on the channel it came in on. |

### CRM: calendars

| Tool | Kind | What it does |
|---|---|---|
| `list_appointments` | read | Appointments in a period. |
| `get_free_times` | read | Open times for a calendar. |
| `book_appointment` | change | Book for a contact. Uses the same rules as the booking connector (the time must really be free). |
| `move_appointment` | change | Move one appointment. |
| `cancel_appointment` | change | Cancel one appointment, when the client asks for it. |

### Social posts

| Tool | Kind | What it does |
|---|---|---|
| `list_scheduled_posts` | read | Every post in the planner, per day, with its time and state: the ones we wrote and the ones made by hand. |
| `list_my_pictures` | read | The pictures in the client's own media library. |
| `create_post` | change | A new post of the client's own: the text, optionally one of their own pictures, the networks, the time. It goes into the planner. |
| `move_post` | change | Move a post to another time. ("Hold back" was dropped 2026-12-29.) |
| `edit_post_caption` | change | Change the caption of a post that has not gone out. |

Two notes:
- Reading the planner's full list needs one more permission on our app ("read posts"). Veit adds it in the app's settings and the grant is renewed once. Until then the connector can show our own posts only.
- A post without a picture works on Facebook and LinkedIn. Instagram needs a picture, so there the client picks one of their own. Our picture generator is not part of this connector.

### Settings (added 2027-01-01, on Veit's rulings of that day)

Rulings: the first and only round is the stories, the business info and chat knowledge, and the social messaging replies. Writing style, brand profile and social post settings are changed in the Settings page only, never in the chat. A fifth permission, `settings`, is its own switch on the connect page. The practice phone, the booking link and turning a channel's replies up "need a proper sign-off. That can't be easy to change. It has to be protected."

| Tool | Kind | What it does |
|---|---|---|
| `get_settings` | read | Practice phone, booking link, opening hours, questions and answers, the notes, and the reply setting per channel. |
| `get_booking_setup` | read | How the AI receptionist books and which appointment types it offers. To look at only. |
| `update_practice_info` | change | Opening hours, questions and answers, notes. At once, on the client's yes. Refuses the phone, the link, and any text with a web address or phone number the practice does not use yet. |
| `reduce_message_replies` | change | Turns a channel's replies down or off, at once. Never up. |
| `request_settings_change` | change | Changes nothing. Makes a sign-off page for the phone, the link or turning a channel up. Nothing else. |
| `list_stories` | read | The story bank, without what the owner originally said. |
| `add_story`, `edit_story`, `remove_story` | change | With the same check as the Settings page (no names, no exact ages, no cure claims). |
| `undo_settings_change` | change | Puts back the last at-once change to the practice info or the stories, while nothing has changed since. |

The sign-off is the same page, link and fresh email code as for content (section 6). The request carries the change; the page reads the settings as they stand when it is opened and applies exactly what it showed.

Three more rulings of the same day:
- "A new phone number or web address should only ever be added in the actual settings page." A text (hours, an answer, the notes) that brings one in is refused outright, with no sign-off for it. The check is there so the protected fields cannot be walked around through a question and answer; it reads written addresses and numbers, not ones spelled out in words.
- "The Google listings link should only be ever edited in the settings page. It has to be very purposeful to make that change." It is not a field of any tool.
- "The booking calendars can be in see-only mode, but not be written from the chat."

Never offered: auto-generate, changing the booking calendars, the Google listing link, voice assistant, practice system, WordPress, connected accounts, team, the AI directory listing, the connector's own switch, and anything about looks.

## 5. Signing in from a chat tool

The standard all chat tools share: the client pastes our connection address into their chat tool, the tool opens an Omniply page in the browser, the client proves who they are and agrees to what the connection may do, and the tool receives a key that works only for that client's account. No password or key is ever typed into the chat.

**Proving who they are (agreed).** Clients have no password with us: a purchase creates a placeholder, and from then on the CRM's own sign-on vouches for them (checked on production, 2026-12-27). So the page asks for the email address of one of the account's seats and sends a six-digit code to it. The code is valid for ten minutes. The browser is then remembered for 30 days, so the same client does not get a code on every visit. This uses email we already send and needs nothing new from the client.

**What the client agrees to.** The page lists, in plain words, what the connection may do, each with its own switch: read content, edit content, read and answer conversations, see and change appointments, see and change social posts. All are on by default. A client who only wants to edit articles turns the CRM switches off.

**Turning it on.** The connector is off for an account until one of its seats turns it on in Settings inside the app. Turning it on shows the address, the steps for the common chat tools, and the list of connections.

**The address.** One address for every client: `mcp.omniply.io`. The sign-in decides which account a connection belongs to, so no client needs a link of their own.

It does not interfere with the booking connection for AI agents such as Muse:
- the booking connections live on a different name (the service address) and keep their own keys; nothing about them changes;
- on the new name, only the client connector answers. The booking endpoints are not reachable there, and the client connector is not reachable on the service address;
- the two share no sign-in: the booking side has a clinic link or a platform key, the client side has a person's sign-in;
- before and after every deploy of this work, the booking connector's own check is run (handshake, its eight tools, the demo practice found, free times returned).

The new name needs one DNS entry pointing at the production server (Veit's action; the exact entry is given when the build reaches it).

**Who may connect.** Any seat of the account. Each connection belongs to one person and is listed in Settings with the chat tool's name, when it was made and when it was last used. Any seat can remove any connection, which stops it at once.

**Technical notes for the build.**
- An authorization server of our own inside the API, following the open standard (the current revision is 2026-07-28): metadata that lets a tool find it, both ways a tool can register itself (the standard prefers one, Gemini still requires the other), and keys bound to our connection address.
- Keys are short-lived and renewed in the background; only a fingerprint of each is stored.
- First task of the build is a two-day trial: connect a bare version to Claude, ChatGPT (business plan), Gemini and Perplexity and see each one sign in, before anything else is built on top.

## 6. The confirmation page

When the client asks the assistant to approve something, `request_approval` creates a sign-off request and answers with a link. The assistant passes the link on.

The page:
- requires the client's own sign-in (the remembered browser from section 5, or a fresh code by email). A link alone approves nothing, so an assistant that can open web pages cannot sign off by itself;
- shows exactly what will happen, in plain words. For a newsletter: the subject line, the send date and time, and how many contacts receive it. For an article: that it goes live on the website, whether a promotional email goes out and to how many, and that social posts are then written;
- shows the open points, if any, and refuses while a check is still open, exactly as the app does today;
- has one button. Pressing it runs the same approval the app runs today. The request expires after 24 hours and can be used once.

The page is for content only. Replies, appointments and social posts are confirmed by the chat tool's own question to the client (ruling 8).

## 7. Guards that must exist before any assistant gets a tool

Found in the survey. Each is a change to the platform itself and makes the app safer whether or not the connector ships.

| Gap today | What gets built |
|---|---|
| An article edit overwrites the text; no history. | Every edit, from the app or the connector, is saved as a version. Undo restores the one before. |
| An article can be edited in any state, and an edit after publishing changes only our copy, not the website. | The connector edits only what is waiting for review. Published articles are read-only through it. |
| Rewrite and re-enrich wipe a client's edits without warning. | Not offered through the connector. In the app, a warning that edits will be lost (wording for review). |
| No record of content changes. | A record of every connector action: who, which connection, what, when, the text before and after. Visible to the client in Settings and to us in Admin. |
| No permissions. | The switches from section 5, checked on every call. |
| Regenerating costs us money and has no limit of its own. | A daily allowance per account for the paid actions, with a plain message when it is used up. |
| Changing a newsletter's video writes to research that all clinics on that calendar share. | Not offered through the connector. The fault itself is fixed separately. |
| Some error messages from the CRM carry the vendor's name. | Every message that can reach the connector goes through one place that puts it in our words. A test fails the build if the vendor's name appears in any tool name, description or message. |
| Closed on 2026-12-27: a member could point their CRM connection at another clinic. | Done and deployed. |

## 8. What the client's chat tool sees

The CRM is a marketing tool and holds no patient records. It does hold contacts' names and numbers, appointment times and what people write in messages. With the CRM switches on, the client's chat tool, and the company behind it, reads those when the client asks about them.

- The connect page says so in one plain sentence above the CRM switches (wording for Veit's review). The switches are on by default (ruling 12).
- Terms and privacy page gain a short section on the connector, in the same style as the section on bookings by AI agents (wording for Veit's review).
- The connector itself stores nothing about a contact beyond the action record, which keeps what was sent, not what was read.

## 9. Which chat tools this reaches

Checked against each vendor's own pages on 2026-12-27. This is decided by the vendors and can change.

| Chat tool | Can one person add a custom connection |
|---|---|
| Claude | Yes, on every plan. Web and desktop, then also mobile. |
| Perplexity | Yes, on paid plans. |
| Mistral Le Chat, Grok | Yes. |
| Gemini | Yes, for personal accounts in the US in English. Not for work accounts. |
| ChatGPT | Only on Business, Enterprise and Edu plans, added by an admin. |
| Microsoft Copilot | Consumer version: no. Business version: by an admin. |

The help page for clients will list this plainly, so nobody on a personal ChatGPT plan expects it to work.

## 10. Phases

Estimates are working days and are the builder's own judgment, not measured. Each phase ends on staging with something Veit can see, and goes to production only on his word.

**Phase 0: Trial (2 days).** A bare connection with one harmless read tool and the real sign-in, connected to four chat tools.
*Veit sees:* a short list of which tools connected and what each one needed.
*Decides:* whether the sign-in design holds, before the rest is built on it.

**Phase 1: Foundations (7 days).** Sign-in page with email code, the permission switches, the Settings card listing connections, the action record, the daily allowance, the one place for messages, the vendor-name test.
*Veit sees:* he connects Claude to the demo account, sees the connection in Settings, removes it, and Claude is locked out.

**Phase 2: Content (9 days).** Versions and undo for articles and newsletters, the content tools, the confirmation page.
*Veit sees:* he edits a staging article in conversation, undoes it, asks for approval, opens the page, signs off, and the article is approved as from the app.
*Proof before production:* a test conversation run by a second assistant that tries what it should not be able to do: approve without the page, edit a published article, edit another account's content, exceed the allowance.

**Phase 3: CRM (10 days).** Conversations, calendars and social posts, on the demo account. Needs the "read posts" permission on our app before the planner's full list can be shown.
*Veit sees:* he reads the demo inbox in conversation, sends a reply to a test contact, books, moves and cancels a demo appointment, creates a post of his own with one of the demo's pictures, and moves a post.
*Proof before production:* the same hostile test conversation for the CRM tools, plus a check that no answer carries the vendor's name.

**Phase 4: Wording and help (2 days).** Connect page text, the terms and privacy sections, a help page with steps per chat tool. All for Veit's review before anything is shown to a client.

Total: about 30 working days.

## 11. Running cost

- The client's chat tool pays for its own thinking. We pay nothing for a read or an edit.
- We pay when the client triggers our own writing: regenerating a newsletter section (about 5 to 20 cents) or fixing a flagged point (a few cents). The daily allowance in section 7 caps it.
- The email codes cost a fraction of a cent each.
- CRM calls are free up to the vendor's limit (100 requests in 10 seconds and 200,000 a day per clinic), which a conversation does not come near.

## 12. Decisions (all made, 2026-12-27) and what Veit still does

| Question | Ruling |
|---|---|
| Sign-in | A code to the seat's email. |
| CRM switches on the connect page | On by default, with one plain sentence. |
| Replies to contacts | The chat tool's own question is enough. |
| Cancelling an appointment | Allowed when the client asks. |
| Posts made by hand, and the client's own new posts | Both: the connector shows every post and can create new ones with the client's own pictures. |
| Who gets it | Every client, through a switch they turn on themselves in the app. |
| Address | `mcp.omniply.io`, one for everyone. |
| Order | Content first, then CRM. |

Veit's own actions when the build reaches them:
1. One DNS entry for `mcp.omniply.io` (phase 0).
2. The "read posts" permission on our app, and renewing the grant once (before phase 3).
3. Review of every wording a client sees: the connect page, the Settings card, the confirmation page, the help page, the terms and privacy sections (phase 4, and earlier where a screen first appears).
4. His go for each production deploy.

## 13. Risks

- **A chat tool changes its rules.** The trial in phase 0 shows today's state; any of them can change how connections are added. The connector follows the open standard and nothing vendor-specific, which is the best protection available.
- **An assistant does something the client did not mean.** The limits are: no approval without the page, edits only on what is waiting for review, undo for every edit, a record of every action, and switches the client controls.
- **A client connects a chat tool and forgets it.** Connections are listed in Settings with their last use, and one unused for 60 days is removed automatically (wording for review).
- **Contacts' names and messages pass through a client's chat tool.** Addressed by section 8. It is the client's decision, and the terms say so.
- **The booking connection for AI agents is disturbed by this work.** It lives on another name with its own keys, and its own check runs before and after every deploy (section 5).
- **The vendor's own terms on offering its functions through another interface** could not be read (the page returned nothing). Its app guidelines do not forbid it and do forbid using its name publicly, which we already avoid. To be read properly before phase 3.
- **The estimate.** The foundations are new ground for this codebase: there is no sign-in of this kind in it today. The trial in phase 0 exists to find surprises early.
