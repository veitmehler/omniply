import type { Metadata } from 'next'
import { ProsePage, P, H3 } from '@/components/marketing/Marketing'

/**
 * The help page for the AI assistant connection (client AI connector, plan phase 4). Linked from the Settings card.
 * Wording reviewed by Veit on 2026-12-30: every chat tool that takes a custom connection is listed, Claude is the
 * one we recommend. The CRM is never named by its vendor here ("your Omniply CRM").
 */
export const metadata: Metadata = {
  title: 'Connect your AI assistant... Omniply',
  description:
    'Connect the AI chat tool you already use to your Omniply account, and work on your content, messages, appointments and social posts in a conversation.',
}

const TOOLS: Array<[string, string]> = [
  ['Claude', 'Yes, on every plan. On the web and in the desktop app, then also on your phone.'],
  ['Perplexity', 'Yes, on paid plans.'],
  ['Mistral Le Chat, Grok', 'Yes.'],
  ['Gemini', 'Yes, for personal accounts in the US in English. Not for work accounts.'],
  ['ChatGPT', 'Only on Business, Enterprise and Edu plans, and an admin has to add it.'],
  ['Microsoft Copilot', 'The consumer version: no. The business version: an admin has to add it.'],
]

export default function ConnectYourAssistantPage() {
  return (
    <ProsePage title="Connect your AI assistant to Omniply">
      <P>
        If you already use an AI chat tool, you can connect it to your Omniply account. You then work on your
        content and your Omniply CRM in a conversation: you ask, your assistant looks things up or prepares a
        change, and you decide.
      </P>

      <H3>What you need</H3>
      <ul>
        <li>An Omniply account.</li>
        <li>A chat tool that lets you add a custom connection. See the list below.</li>
        <li>The connection switched on in Omniply, under Settings, &quot;Work with your own AI assistant&quot;.</li>
      </ul>

      <H3>Which chat tools work</H3>
      <div className="om-table-wrap">
        <table>
          <thead>
            <tr>
              <th>Chat tool</th>
              <th>Can you add a custom connection?</th>
            </tr>
          </thead>
          <tbody>
            {TOOLS.map(([tool, answer]) => (
              <tr key={tool}>
                <td>{tool}</td>
                <td>{answer}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <P>
        Our recommendation is Claude: it takes the connection on every plan, and you can use it on the web, on
        your desktop and on your phone. The makers of these tools decide who may add a custom connection, and
        they change this from time to time.
      </P>

      <H3>How to connect</H3>
      <ol>
        <li>
          In Omniply, open Settings and switch on &quot;Allow AI assistants to connect&quot;. Copy your connection
          address.
        </li>
        <li>
          In your chat tool, add a custom connection and paste the address.
          <ul>
            <li>In Claude: Settings, Connectors, Add custom connector.</li>
            <li>In another tool: look for &quot;connectors&quot;, &quot;custom connections&quot; or &quot;MCP&quot; in its settings.</li>
          </ul>
        </li>
        <li>
          Your chat tool opens an Omniply page. Enter the email address of your Omniply account. We send a
          six-digit code to it.
        </li>
        <li>Enter the code.</li>
        <li>Choose what the assistant may do, and press Allow.</li>
      </ol>
      <P>Then start a new conversation and ask: &quot;What can you do with my Omniply connection?&quot;</P>

      <H3>What your assistant can do</H3>
      <p className="om-sub">Articles and newsletters</p>
      <ul>
        <li>Show what is waiting for your review, with its sources and the checks Omniply ran.</li>
        <li>Go through a piece with you and suggest changes.</li>
        <li>Make the changes you agree to, and undo them.</li>
      </ul>
      <p className="om-p om-try">
        Try: &quot;What is waiting for my review?&quot; or &quot;Read this week&#39;s newsletter and tell me what you would
        change.&quot;
      </p>
      <p className="om-sub">Conversations</p>
      <ul>
        <li>Show who has written to you and what was said.</li>
        <li>Send your reply in a conversation the person started.</li>
      </ul>
      <p className="om-p om-try">Try: &quot;Who has written that I have not answered?&quot;</p>
      <p className="om-sub">Appointments</p>
      <ul>
        <li>Show what is booked and which times are free.</li>
        <li>Book, move or cancel an appointment for a contact you already have.</li>
      </ul>
      <p className="om-p om-try">
        Try: &quot;What is booked tomorrow?&quot; or &quot;Move Jamie&#39;s appointment to Thursday at 2.&quot;
      </p>
      <p className="om-sub">Social posts</p>
      <ul>
        <li>Show what is planned and what went out.</li>
        <li>Plan a post with your own pictures or videos.</li>
        <li>Move a planned post or change its text.</li>
      </ul>
      <P>Your assistant shows your pictures as a list of links. Click a link to open the picture.</P>
      <p className="om-p om-try">Try: &quot;What goes out next week?&quot;</p>
      <p className="om-sub">Settings</p>
      <ul>
        <li>Show your stories, your business info and what your AI receptionist knows.</li>
        <li>Show how your AI receptionist books and which appointment types it offers.</li>
        <li>Add, change or remove a story.</li>
        <li>Change your opening hours, a question and its answer, or a note for your AI receptionist.</li>
        <li>Turn your AI receptionist&#39;s replies on a social channel down or off.</li>
        <li>
          Prepare a new practice phone, a new booking link, or switching those replies on, for you to confirm on
          an Omniply page.
        </li>
      </ul>
      <p className="om-p om-try">
        Try: &quot;Add to what my receptionist knows that we have free parking behind the building.&quot;
      </p>

      <H3>What it cannot do</H3>
      <ul>
        <li>
          Approve, publish or send an article or a newsletter. It gives you a link to an Omniply page, and you
          approve there.
        </li>
        <li>Write a new article or newsletter. It works on the ones Omniply produced for you.</li>
        <li>
          Change your practice phone or your booking link, or switch your AI receptionist&#39;s replies on, by
          itself. It gives you a link to an Omniply page, and you confirm there.
        </li>
        <li>
          Add a phone number or a web address that your practice does not use yet to what your AI receptionist
          knows. You add those in Settings in the app.
        </li>
        <li>
          Change your Google listing link, your booking calendars, your writing style, brand profile, social post
          settings, team or connected accounts. You change those in Settings in the app.
        </li>
        <li>Start a conversation with somebody who has not written to you, or add a new contact.</li>
        <li>Delete a post. You remove a post in the social planner of your Omniply CRM.</li>
        <li>Make pictures. It uses the ones you have, or one you give it a link to.</li>
      </ul>

      <H3>What takes effect right away</H3>
      <P>An article or a newsletter is only approved on the Omniply page, by you.</P>
      <P>
        The same goes for a new practice phone, a new booking link, and switching your AI receptionist&#39;s
        replies on or up: you confirm them on the Omniply page, with a code from your email.
      </P>
      <P>These four take effect as soon as you tell your assistant to go ahead:</P>
      <ul>
        <li>
          <strong>A reply</strong> goes to the person and cannot be taken back.
        </li>
        <li>
          <strong>An appointment</strong> you book, move or cancel changes your calendar, and the person gets your
          practice&#39;s usual message.
        </li>
        <li>
          <strong>A post</strong> goes into your planner and goes out by itself at its time.
        </li>
        <li>
          <strong>A change to what your AI receptionist knows</strong> (opening hours, questions and answers,
          notes) is used in its next answer. Your assistant can put it back.
        </li>
      </ul>
      <P>
        Your assistant is told to show you the details and wait for your yes before each of these. Read what it
        shows you before you agree.
      </P>

      <H3>Who can read what</H3>
      <P>
        When your assistant looks something up for you, your chat tool and the company behind it see what it
        looked up. With the CRM switches on, that includes your contacts&#39; names, their messages and your
        appointments. That company handles it under its own terms, so check that you are comfortable with them.
        You can leave any of the switches off.
      </P>
      <P>
        Omniply keeps a record of what your assistant did. You find it in Settings. It keeps what was changed or
        sent, not what was read.
      </P>

      <H3>Remove a connection</H3>
      <P>
        Open Settings in Omniply and press Remove next to the chat tool. It stops working at once. A connection
        nobody uses for 60 days is removed automatically.
      </P>
      <P>To stop every connection at once, switch off &quot;Allow AI assistants to connect&quot;.</P>

      <H3>If something does not work</H3>
      <ul>
        <li>
          <strong>No code arrives.</strong> The connection must be switched on in your Omniply settings first, and
          the email address must be the one of your Omniply account. Check your spam folder.
        </li>
        <li>
          <strong>Your assistant says it cannot do something from the list above.</strong> Start a new conversation.
          A chat tool reads what a connection offers when a conversation begins.
        </li>
        <li>
          <strong>Your assistant says your Omniply CRM is not connected, or not working.</strong> Write to us at{' '}
          <a href="mailto:support@omniply.io">support@omniply.io</a>.
        </li>
        <li>
          <strong>Anything else.</strong> Write to us at <a href="mailto:support@omniply.io">support@omniply.io</a>{' '}
          and tell us which chat tool you use.
        </li>
      </ul>
    </ProsePage>
  )
}
