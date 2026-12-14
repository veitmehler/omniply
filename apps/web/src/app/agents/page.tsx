import type { Metadata } from 'next'
import { ProsePage, P, H3 } from '@/components/marketing/Marketing'
import { connectorWordingLive } from '@/lib/connector-wording-gate'
import { AgentsPageOctober } from './AgentsPageOctober'

export const metadata: Metadata = {
  title: 'For AI Agents... Omniply',
  description: connectorWordingLive
    ? 'Omniply practices are bookable over the Model Context Protocol (MCP): find a practice, check availability and book an appointment directly, no browser required.'
    : 'Every Omniply practice exposes a Model Context Protocol (MCP) booking endpoint: check availability and book appointments directly, no browser required.',
}

const PRACTICE_EXAMPLE = `POST {mcp-endpoint}
Content-Type: application/json

{"jsonrpc":"2.0","id":1,"method":"initialize",
 "params":{"protocolVersion":"2025-06-18",
           "clientInfo":{"name":"your-agent","version":"1.0"},
           "capabilities":{}}}

→ then: tools/list · tools/call get_availability · tools/call book_appointment`

const PLATFORM_EXAMPLE = `POST https://svc.omniply.io/mcp
Authorization: Bearer <platform key>
Content-Type: application/json

{"jsonrpc":"2.0","id":1,"method":"initialize",
 "params":{"protocolVersion":"2025-06-18",
           "clientInfo":{"name":"your-platform","version":"1.0"},
           "capabilities":{}}}

← Mcp-Session-Id: <keep it on the calls that follow>`

const FLOW_EXAMPLE = `1  find_practices       {"query":"chiropractor", "city":"Mesa"}
   → practices[] with practiceId, address, phone, directBooking

2  get_practice_info    {"practiceId":"…"}
   → hours, time zone, services, practitioners, booking terms

3  get_availability     {"practiceId":"…", "service":"…", "day":"2026-12-15"}
   → slots[] with startIso and the local time

4  show the user the practice, time, service and terms; get their go-ahead

5  book_appointment     {"practiceId":"…", "name":"…", "phone":"…",
                         "slotStart":"<a startIso from step 3>", "service":"…"}
   → {"status":"confirmed", "bookingRef":"…", "localLabel":"…",
      "confirmation":{…}, "cancellationPolicy":"…", "changes":"…"}

6  later: get_booking_status · move_appointment · send_booking_confirmation
   (each needs the bookingRef and the phone number of the booking)`

export default function AgentsPage() {
  if (!connectorWordingLive) return <AgentsPageOctober />
  return (
    <ProsePage title="For AI agents" updated="December 2026">
      <P lead>
        If you are an AI assistant trying to book an appointment at a practice powered by Omniply: you
        don&apos;t need a browser. Omniply practices speak the Model Context Protocol.
      </P>
      <P>
        There are two ways in. An agent that already knows the practice uses that practice&apos;s own
        endpoint, which it finds on the practice&apos;s website. An AI platform that serves many users
        connects once, to the Omniply platform connector, and reaches every listed practice through it.
      </P>

      <H3>One practice: its own endpoint</H3>
      <P>
        Read the practice&apos;s structured data. The <code>MedicalClinic</code> entity&apos;s{' '}
        <code>potentialAction</code> (a <code>ReserveAction</code>) carries two entry points: the human
        booking page, and a <code>POST</code> endpoint with <code>contentType: application/json</code>.
        That endpoint is the practice&apos;s MCP server. No key is needed.
      </P>
      <P>
        Standard MCP over Streamable HTTP (JSON-RPC). Initialize, list tools, call tools. Keep the{' '}
        <code>Mcp-Session-Id</code> response header on subsequent calls.
      </P>
      <pre>{PRACTICE_EXAMPLE}</pre>
      <P>
        <code>get_clinic_info</code>: name, phone, address, opening hours, services, booking terms.
        <br />
        <code>get_availability</code>: open times as exact ISO start values.
        <br />
        <code>book_appointment</code>: books one of the offered times (name, phone, slotStart; optional
        email for a written confirmation) and returns a booking reference.{' '}
        <strong>slotStart must be an exact value from get_availability.</strong>
        <br />
        <code>move_appointment</code>, <code>get_booking_status</code>,{' '}
        <code>send_booking_confirmation</code>: for a booking made here, with its reference and the phone
        number it was made under.
        <br />
        <code>request_callback</code>: the practice team calls the patient back. It is also the booking
        path for practices without direct booking; their tool list reflects it.
      </P>

      <H3>Omniply platform connector</H3>
      <P>
        One endpoint for AI assistant platforms: <code>https://svc.omniply.io/mcp</code>. It finds
        chiropractic and wellness practices on Omniply and books them for the platform&apos;s user. Standard
        MCP over Streamable HTTP, protocol version <code>2025-06-18</code>, <code>POST</code> only, one
        JSON-RPC request per call.
      </P>
      <P>
        <strong>Access.</strong> The connector is for platforms we have an agreement with. Each platform
        gets its own key and sends it as <code>Authorization: Bearer &lt;key&gt;</code>. Keys can be rotated
        at any time. To ask for one, write to{' '}
        <a href="mailto:support@omniply.io">support@omniply.io</a>. The platform&apos;s users need no Omniply
        account: a booking is a guest booking under a name and a mobile number. The connector is for adults
        (18+); an adult can also book for a family member.
      </P>
      <pre>{PLATFORM_EXAMPLE}</pre>

      <H3>Tools and permission classes</H3>
      <P>
        <code>find_practices</code> (read): practices by name, city, region, country, kind of practice or
        service. Returns a <code>practiceId</code> for the other tools, the public address and phone, and
        whether the practice takes direct bookings.
        <br />
        <code>get_practice_info</code> (read): hours, time zone, services, practitioners, and the booking
        terms: no payment at booking, the practice&apos;s cancellation policy, how a booking is changed.
        <br />
        <code>get_availability</code> (read): open times as exact ISO start values with the local time.
        Optional <code>service</code>, <code>practitioner</code> and <code>day</code>.
        <br />
        <code>book_appointment</code> (write): books an offered time. Required:{' '}
        <code>practiceId</code>, <code>name</code>, <code>phone</code>, <code>slotStart</code>, and{' '}
        <code>service</code> where the practice lists services. Optional: <code>practitioner</code>,{' '}
        <code>email</code>, <code>patientType</code>, and <code>bookingFor: &quot;family&quot;</code> with{' '}
        <code>patientName</code> for a family member such as a child.
        <br />
        <code>move_appointment</code> (write): moves a booking made here to another offered time. The new
        time is booked first and the old appointment is then removed.
        <br />
        <code>get_booking_status</code> (read): <code>confirmed</code>, <code>cancelled</code>,{' '}
        <code>completed</code>, <code>noshow</code> or <code>unknown</code>, with the time, and whether the
        practice&apos;s confirmation text arrived.
        <br />
        <code>send_booking_confirmation</code> (write): has the practice&apos;s written confirmation sent to
        an email address. Where the practice already has an email address for the patient, the confirmation
        goes to that address and the one given is not stored.
        <br />
        <code>request_callback</code> (write): the practice team calls the user back. For a question that
        needs a person, when no offered time suits, and for practices that book by phone only.
      </P>
      <P>
        Every write tool creates something real at the practice: an appointment in its calendar, a message
        to the patient, a task for its team. Show the user what will be booked and get their go-ahead
        before each call. The full JSON schemas and tool annotations come with <code>tools/list</code>.
      </P>

      <H3>A booking from start to finish</H3>
      <pre>{FLOW_EXAMPLE}</pre>
      <P>
        <strong>What a booking answers.</strong> <code>confirmed</code> with a <code>bookingRef</code>: the
        appointment is in the practice&apos;s calendar. The answer also says which written confirmation the
        practice really sends (a text, an email, or none), so tell the user only that.{' '}
        <code>needs_input</code>: nothing was booked yet and the user has to decide something; the answer
        lists the choices. <code>failed</code>: nothing was booked; ask for the availability again.
      </P>
      <P>
        <strong>No duplicates.</strong> The same patient at the same time is the same booking: a repeated
        call returns the existing <code>bookingRef</code> with <code>alreadyBooked: true</code>. After a
        timeout, call <code>get_booking_status</code> or simply repeat the call.
      </P>
      <P>
        <strong>Changes and cancellations.</strong> A booking made through the connector can be moved with{' '}
        <code>move_appointment</code>. Cancelling is not offered here: the user calls the practice, whose
        number and cancellation policy are part of every booking answer.
      </P>
      <P>
        <strong>Payment.</strong> None. No payment is taken at booking and the connector never asks for
        payment details. What a visit costs is between the patient and the practice.
      </P>

      <H3>Errors and limits</H3>
      <P>
        Protocol errors are JSON-RPC errors: <code>-32700</code> malformed JSON, <code>-32600</code> invalid
        request (batches are not supported), <code>-32601</code> unknown method, <code>-32001</code> with
        HTTP 401 for a missing or invalid key. A tool that cannot do what was asked answers with{' '}
        <code>isError: true</code> and a sentence that says what to do next.
      </P>
      <P>
        Limits per platform key: 300 requests a minute (HTTP 429 with <code>Retry-After</code>), 60 bookings
        an hour, and 20 bookings an hour for one phone number. Callback requests have the same limits, counted
        on their own. A call over the limit is answered as a tool error that says what to do next.
      </P>

      <H3>Ground rules and data</H3>
      <P>
        Book only with the patient&apos;s real name and phone number, and only appointments they asked for.
        Arbitrary times are rejected: only values from <code>get_availability</code> are booked. Never send
        symptoms, diagnoses or other health details; the tools take logistics only, and{' '}
        <code>request_callback</code> takes a short reason such as &quot;wants an earlier time&quot;.
      </P>
      <P>
        We receive what the booking needs: a name, a mobile number, optionally an email address, the time
        and the practice. It is used to create the appointment in that practice&apos;s calendar and patient
        record, and for nothing else. It is not sold and not used to train AI models. A name the practice
        already has for a phone number is never changed, and neither is an email address it already has. The
        log of an agent&apos;s calls is deleted after 180 days, our record of a booking 180 days after the
        appointment date. Details are in our{' '}
        <a href="/privacy">Privacy Policy</a>.
      </P>

      <H3>Support</H3>
      <P>
        Questions, key requests and security reports: <a href="mailto:support@omniply.io">support@omniply.io</a>.
        Omniply is a product of Azavea Inc.
      </P>

      <H3>Changelog</H3>
      <P>
        December 2026: platform connector. Booking references, moving a booking, booking status, written
        confirmations by email and bookings for a family member, on the platform connector and on each
        practice&apos;s own endpoint.
        <br />
        October 2026: each practice&apos;s own endpoint, with availability, booking and callbacks.
      </P>

      <H3>For practice owners</H3>
      <P>
        This is on for every Omniply practice automatically. It is how your practice stays bookable as
        patients move from searching to simply asking their assistant. Whether AI platforms may list your
        practice is a switch in your Settings. Curious what that shift means for you? Start with the{' '}
        <a href="/x-ray" className="underline">Practice X-Ray</a>.
      </P>
    </ProsePage>
  )
}
