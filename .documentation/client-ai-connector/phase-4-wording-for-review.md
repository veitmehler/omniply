# AI assistant connection: wording for review (phase 4)

Written 2026-12-30 for Veit's review. Nothing in here is shown to a client yet.

How to read it:

- **Change** marks wording that differs from what is on staging today. Each change says why.
- **New** marks wording that does not exist yet.
- Everything else is on staging as written here. You approved the Settings card and the sign-in pages on 2026-12-28; the sign-off page you have seen in your own test.

Six questions for you are collected at the end.

**Decided by Veit on 2026-12-30, and built on staging the same day:**

1. The five changes: yes.
2. The help page is public, at `omniply.io/connect-your-assistant`.
3. The help page lists every chat tool and recommends Claude. It does not say which ones are tested: they are tested this week, and the page should not need an edit afterwards. (The sentence "We test the connection with Claude" in section 4 below was replaced by "Our recommendation is Claude: it takes the connection on every plan, and you can use it on the web, on your desktop and on your phone.")
4. Counsel reads the terms and privacy sections. They are on staging only until then.
5. Resend is added to the privacy page's list of service providers.
6. support@omniply.io is the address.

---

## 1. Settings card (in the app, Settings)

**Heading:** Work with your own AI assistant

**Intro, as it is now:**

> Connect the AI chat tool you already use to your Omniply account. You can then go through your articles and newsletters in a conversation with your assistant. Approving and publishing always stays with you: the assistant can prepare it, and you sign it off on an Omniply page.

**Intro, change.** The connection now also reaches the CRM, and the old sentence promises a sign-off for everything:

> Connect the AI chat tool you already use to your Omniply account. You can then go through your articles and newsletters in a conversation with your assistant. In your Omniply CRM it can answer messages, manage appointments and plan social posts when you ask it to. Approving and publishing an article or a newsletter always stays with you: the assistant prepares it, and you sign it off on an Omniply page.

**The switch:** Allow AI assistants to connect

- On: "On. A chat tool can connect once someone on your team signs in from it."
- Off: "Off. No chat tool can connect, and the ones connected before do not work."

**Your connection address**, followed by the steps:

1. In your chat tool, add a custom connection. In Claude this is under Settings, Connectors, Add custom connector.
2. Paste the address above.
3. Sign in with the email address of your Omniply account. We send a six-digit code to it.
4. Choose what the assistant may do, and allow the connection.

**New, one line under the steps:**

> Not sure whether your chat tool can do this? See the step-by-step guide.

("step-by-step guide" links to the help page in section 4.)

**Connected chat tools**

- Per connection: "Connected by [name] on [date]. Last used [when]." or "Not used yet."
- Under the list: "Removing a connection stops it at once. A connection nobody uses for 60 days is removed automatically."

**What your assistant did lately**

- Per line: what was done, then "(changed something, [chat tool])" or "(looked something up, [chat tool])", with ", did not succeed" where it failed.

**Error lines:** "Could not save. Please try again." and "Could not remove the connection. Please try again."

---

## 2. Connect pages (what a client sees when a chat tool connects)

### 2.1 Email

- **Heading:** Connect [chat tool] to Omniply
- **Text:** Enter the email address you use for your Omniply account. We will send you a six-digit code to confirm it is you.
- **Field:** Email address
- **Button:** Send me a code
- **Small print:** The connection must first be turned on in your Omniply settings. If it is not, no code will arrive.
- **Error:** Please enter an email address.

### 2.2 Code

- **Heading:** Check your email
- **Text:** If [email] belongs to an Omniply account with the connection turned on, a six-digit code is on its way. It is valid for ten minutes.
- **Field:** Six-digit code
- **Buttons:** Continue, and Send a new code
- **Error:** That code did not work. Check it, or ask for a new one.

### 2.3 What the assistant may do

- **Heading:** Allow [chat tool] to work with [account name]?
- **Under it:** Signed in as [email]. You can remove this connection at any time in your Omniply settings.

**Group: your content**

| Switch | Line under it |
|---|---|
| Read your articles and newsletters | See what is waiting for your review, with its sources and checks. |
| Edit your articles and newsletters | **Change:** Change text and undo an edit. Approving still needs your own sign-off. |

Why: the line says "Change text, regenerate a section, undo an edit" today. Regenerating a section was taken out on your ruling of 2026-12-28.

**Group: Your Omniply CRM**

| Switch | Line under it |
|---|---|
| Read and answer conversations | See messages from your contacts and send a reply when you ask for one. |
| See and change appointments | See your calendar and free times, and book, move or cancel when you ask. |
| See and change social posts | **Change:** See what is planned, create posts with your own pictures and videos, and move a post or change its text. |

Why: the line says "move or hold a post" today. Holding a post was dropped on 2026-12-29, and changing a post's text was added.

**Under the CRM switches (unchanged):**

> With these on, [chat tool] and the company behind it can read your contacts' names, their messages and your appointments when you ask about them.

**Last line, as it is now:**

> Approving or publishing always needs your own sign-off on an Omniply page. The assistant cannot do it for you.

**Last line, change.** Only articles and newsletters go through a sign-off page:

> Approving or publishing an article or a newsletter always needs your own sign-off on an Omniply page. A reply, an appointment and a social post take effect as soon as you tell your assistant to go ahead.

- **Buttons:** Allow, Cancel, and Use a different email address

### 2.4 When something is wrong

| Heading | Text |
|---|---|
| This sign-in has expired | It was open for more than ten minutes. |
| This connection request cannot be used | The chat tool did not identify itself in a way Omniply accepts. |
| This connection request cannot be used | The address the chat tool wants you sent back to is not one it registered. |
| This form could not be accepted | It did not arrive from the Omniply sign-in page. |

Each ends with: "You can close this page and start again from your chat tool."

Somebody who opens the connection address in a browser sees: "Omniply connection for AI assistants. To connect your chat tool, add this address as a custom connection: [address]"

### 2.5 The email with the code

- **Subject:** Your Omniply code: 123 456
- **Text when connecting:** Your Omniply sign-in code is 123 456. It is valid for ten minutes. You asked for it while connecting an AI assistant to your Omniply account. If this was not you, ignore this email: without the code nothing is connected.
- **Text when signing off:** the same, with "You asked for it while opening a sign-off page for your Omniply content." and "without the code nothing is approved."

---

## 3. Sign-off page (approving an article or a newsletter)

- **Heading:** Approve this article? / Approve this newsletter?
- **Under the title:** Signed in as [email] for [account]. Your assistant in [chat tool] asked for this sign-off. Nothing has been approved yet.

**What happens when you approve**, for an article, one or more of:

- The article is scheduled on [site] and goes live there on [date].
- The article goes live on [site] right away.
- The article goes live on the Omniply website.
- The article is marked as published. No website is connected, so it does not go live anywhere by itself.
- An email announcing the article is prepared and scheduled for your contacts in your Omniply CRM.
- The social posts for this article are then written.
- This cannot be taken back from here. After approval the article can no longer be changed through your assistant.

For a newsletter: when it is sent and to which tag, then:

- It is sent exactly as shown below. After approval it can no longer be changed here.
- Your social posts for this issue are prepared afterwards, where you have them switched on.

**Other parts of the page**

- "Changed through your assistant", with each change and its date
- "Points still open", where the newsletter still has flagged points
- "The article as it stands now", with the piece itself
- **Button:** Approve and publish this article / Approve and schedule this newsletter
- **Under the button:** Not ready? Close this page. Nothing happens until you press the button, and this link stops working after 24 hours.

**When it cannot be approved**

- This article is [state]. There is nothing left to approve.
- This article cannot be approved yet: 2 edit requests from a teammate are still open. Resolve them in the app first.
- Newsletter delivery is not set up yet: set the audience and the sender address in your newsletter settings, then ask your assistant for a new link.

**After approving:** "Approved." then what was done, then "You can close this page and go back to your assistant."

**A link that no longer works**

- This sign-off link has already been used.
- This sign-off link is not valid, or it has expired. A link works once and for 24 hours.
- Both end with: "Ask your assistant for a new one, or approve in the Omniply app."

**Signed in for another account:** "This sign-off belongs to a different account. You are signed in as [email]. The request was made for another Omniply account, so it cannot be approved with this sign-in."

---

## 4. Help page (new)

Proposed address: `omniply.io/connect-your-assistant`, linked from the Settings card. See question 2 at the end.

> # Connect your AI assistant to Omniply
>
> If you already use an AI chat tool, you can connect it to your Omniply account. You then work on your content and your Omniply CRM in a conversation: you ask, your assistant looks things up or prepares a change, and you decide.
>
> ## What you need
>
> - An Omniply account.
> - A chat tool that lets you add a custom connection. See the list below.
> - The connection switched on in Omniply, under Settings, "Work with your own AI assistant".
>
> ## Which chat tools work
>
> | Chat tool | Can you add a custom connection? |
> |---|---|
> | Claude | Yes, on every plan. On the web and in the desktop app, then also on your phone. |
> | Perplexity | Yes, on paid plans. |
> | Mistral Le Chat, Grok | Yes. |
> | Gemini | Yes, for personal accounts in the US in English. Not for work accounts. |
> | ChatGPT | Only on Business, Enterprise and Edu plans, and an admin has to add it. |
> | Microsoft Copilot | The consumer version: no. The business version: an admin has to add it. |
>
> We test the connection with Claude. The makers of the other tools decide who may add a custom connection, and they change this from time to time.
>
> ## How to connect
>
> 1. In Omniply, open Settings and switch on "Allow AI assistants to connect". Copy your connection address.
> 2. In your chat tool, add a custom connection and paste the address.
>    - In Claude: Settings, Connectors, Add custom connector.
>    - In another tool: look for "connectors", "custom connections" or "MCP" in its settings.
> 3. Your chat tool opens an Omniply page. Enter the email address of your Omniply account. We send a six-digit code to it.
> 4. Enter the code.
> 5. Choose what the assistant may do, and press Allow.
>
> Then start a new conversation and ask: "What can you do with my Omniply connection?"
>
> ## What your assistant can do
>
> **Articles and newsletters**
>
> - Show what is waiting for your review, with its sources and the checks Omniply ran.
> - Go through a piece with you and suggest changes.
> - Make the changes you agree to, and undo them.
>
> Try: "What is waiting for my review?" or "Read this week's newsletter and tell me what you would change."
>
> **Conversations**
>
> - Show who has written to you and what was said.
> - Send your reply in a conversation the person started.
>
> Try: "Who has written that I have not answered?"
>
> **Appointments**
>
> - Show what is booked and which times are free.
> - Book, move or cancel an appointment for a contact you already have.
>
> Try: "What is booked tomorrow?" or "Move Jamie's appointment to Thursday at 2."
>
> **Social posts**
>
> - Show what is planned and what went out.
> - Plan a post with your own pictures or videos.
> - Move a planned post or change its text.
>
> Try: "What goes out next week?"
>
> ## What it cannot do
>
> - Approve, publish or send an article or a newsletter. It gives you a link to an Omniply page, and you approve there.
> - Write a new article or newsletter. It works on the ones Omniply produced for you.
> - Start a conversation with somebody who has not written to you, or add a new contact.
> - Delete a post. You remove a post in the social planner of your Omniply CRM.
> - Make pictures. It uses the ones you have, or one you give it a link to.
>
> ## What takes effect right away
>
> An article or a newsletter is only approved on the Omniply page, by you.
>
> These three take effect as soon as you tell your assistant to go ahead:
>
> - **A reply** goes to the person and cannot be taken back.
> - **An appointment** you book, move or cancel changes your calendar, and the person gets your practice's usual message.
> - **A post** goes into your planner and goes out by itself at its time.
>
> Your assistant is told to show you the details and wait for your yes before each of these. Read what it shows you before you agree.
>
> ## Who can read what
>
> When your assistant looks something up for you, your chat tool and the company behind it see what it looked up. With the CRM switches on, that includes your contacts' names, their messages and your appointments. That company handles it under its own terms, so check that you are comfortable with them. You can leave any of the switches off.
>
> Omniply keeps a record of what your assistant did. You find it in Settings. It keeps what was changed or sent, not what was read.
>
> ## Remove a connection
>
> Open Settings in Omniply and press Remove next to the chat tool. It stops working at once. A connection nobody uses for 60 days is removed automatically.
>
> To stop every connection at once, switch off "Allow AI assistants to connect".
>
> ## If something does not work
>
> - **No code arrives.** The connection must be switched on in your Omniply settings first, and the email address must be the one of your Omniply account. Check your spam folder.
> - **Your assistant says it cannot do something from the list above.** Start a new conversation. A chat tool reads what a connection offers when a conversation begins.
> - **Your assistant says your Omniply CRM is not connected, or not working.** Write to us at support@omniply.io.
> - **Anything else.** Write to us at support@omniply.io and tell us which chat tool you use.

---

## 5. Terms of Service: a new section

To stand after "Bookings through AI agents", in the same style.

> ### Working with your own AI assistant
>
> You can connect an AI chat tool of your choice to your Omniply account. The connection is off until you switch it on in your Settings, and you can remove it at any time. You choose which chat tool you connect and what it may do.
>
> An assistant you connect acts on your instructions. What it changes, sends, books or plans through the connection is done by you, in the same way as if you had done it in the app. Articles and newsletters are approved only by you, on an Omniply page. A reply to a contact, an appointment and a social post take effect when your assistant carries out your instruction.
>
> The chat tool and the company that runs it are not part of Omniply. When your assistant looks something up, that company receives what it looked up, which can include your contacts' names, their messages and your appointment times. It handles this under its own terms and privacy policy. You are responsible for choosing a chat tool that is suitable for your practice and for your obligations toward your contacts.
>
> Azavea Inc. keeps a record of what was done through the connection and shows it to you in your Settings. Azavea Inc. is not responsible for what an AI assistant does on your instructions, or for how a chat tool handles what it receives.

---

## 6. Privacy Policy: a new section

To stand after "Bookings made by AI agents on your behalf".

> ### When a practice works with its own AI assistant
>
> A practice that uses Omniply can connect an AI chat tool of its own choice to its account, to work on its content and on its contact and appointment records. When the practice asks that assistant about a conversation or an appointment, the chat tool receives what was asked for: this can be a contact's name, the messages exchanged with the practice, and appointment times. We do not hold patient records, and the connection gives access to none.
>
> The practice decides whether to connect a chat tool and which one. The company that runs the chat tool handles what it receives under its own privacy policy, and requests about that go to the practice.
>
> We keep a record of what was done through a connection: what was changed, sent, booked or planned, by which chat tool and when. We do not keep what an assistant read. The record is deleted after 180 days.

**One more line, in "Service providers we rely on".** The sign-in codes are sent through Resend, which the list does not name today. Proposed addition to the list: "Resend (sign-in codes and other service emails)".

---

## Questions for you

1. **The five changes** (Settings intro, two switch lines, the last line of the permission page, the line under the steps): are they good to build?
2. **Where the help page lives:** a public page at `omniply.io/connect-your-assistant`, linked from the Settings card, is my suggestion. The alternative is a page inside the app only.
3. **Which chat tools the help page names.** The table is from the makers' own pages as of 2026-12-27. Only Claude is tested. Should the others be listed with that caveat, as drafted, or left out until tested?
4. **Terms and privacy sections:** I am not a lawyer. The wording follows your existing sections. If you have these pages read by counsel, these two sections should be included.
5. **Resend in the privacy page's list:** add it?
6. **Support address:** the help page names support@omniply.io, as your terms and contact pages do. Is that the right one for this?
