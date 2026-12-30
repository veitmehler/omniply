import type { Metadata } from 'next'
import { ProsePage, P, H3 } from '@/components/marketing/Marketing'

export const metadata: Metadata = {
  title: 'Privacy Policy... Omniply',
  description: 'How Omniply and Azavea Inc. handle your data.',
}

export default function PrivacyPage() {
  return (
    <ProsePage title="Privacy Policy" updated="December 2026">
      <P>
        Omniply is operated by Azavea Inc. This policy explains what we collect, why, and how it is handled,
        in plain language.
      </P>
      <H3>What we collect from subscribers</H3>
      <P>
        Your business details (practice name, branding, services, hours, connected accounts) and the content
        the platform produces for you. Payment details are processed by our billing platform and its payment
        processor; Azavea Inc. does not store card numbers.
      </P>
      <H3>Website-assistant conversations</H3>
      <P>
        When a visitor chats with the AI assistant on a subscriber&#39;s website, the conversation is
        processed to generate replies and, where the visitor asks for it, to arrange callbacks or deliver
        guides. Transcripts are retained for 180 days and then deleted automatically. The assistant declines
        medical conversations by design and is not intended for health information.
      </P>
      <H3>Bookings made by AI agents on your behalf</H3>
      <P>
        You can ask an AI assistant, such as the one on your phone, to book an appointment at a practice that
        uses Omniply. When it does, it sends us what the booking needs: your name, your mobile number, an email
        address if you want a written confirmation, the time you chose and the practice. For a family member,
        for example a child, it also sends that person&#39;s name. We do not ask for health details and the
        booking tools are built to take none.
      </P>
      <P>
        We use this to create the appointment in that practice&#39;s calendar and patient record, to let the
        practice send you its confirmation, and to let your assistant check or move the booking later. We use
        it for nothing else. It is not sold, not shared with other practices, and not used to train AI models.
      </P>
      <P>
        The record of what the assistant asked us is deleted after 180 days. Our own record of the booking is
        deleted 180 days after the appointment date. The appointment and your contact details in the
        practice&#39;s own system are the practice&#39;s records; the practice decides how long it keeps them,
        and requests about them go to the practice. The company that runs your AI assistant handles your data
        under its own privacy policy.
      </P>
      <H3>When a practice works with its own AI assistant</H3>
      <P>
        A practice that uses Omniply can connect an AI chat tool of its own choice to its account, to work on
        its content and on its contact and appointment records. When the practice asks that assistant about a
        conversation or an appointment, the chat tool receives what was asked for: this can be a
        contact&#39;s name, the messages exchanged with the practice, and appointment times. We do not hold
        patient records, and the connection gives access to none.
      </P>
      <P>
        The practice decides whether to connect a chat tool and which one. The company that runs the chat
        tool handles what it receives under its own privacy policy, and requests about that go to the
        practice.
      </P>
      <P>
        We keep a record of what was done through a connection: what was changed, sent, booked or planned,
        by which chat tool and when. We do not keep what an assistant read. The record is deleted after 180
        days.
      </P>
      <H3>AI processing... and what we never do</H3>
      <P>
        Content generation and the website assistant use enterprise AI providers, principally Anthropic.
        <strong> Conversations and your content are never used to train AI models.</strong> We chose our
        providers specifically for their no-training API guarantees.
      </P>
      <H3>Service providers we rely on</H3>
      <P>
        Anthropic, Google, and OpenAI (AI processing), ElevenLabs (the voice of the AI phone assistant),
        Twilio (phone numbers and calls of the AI phone assistant), HighLevel (CRM, email, SMS and billing
        platform), DigitalOcean and Amazon Web Services (hosting and storage), Vercel (website hosting),
        Cloudflare (domain services and forwarding of our email), Resend (sign-in codes and other service
        emails), Sentry (error monitoring), Clerk (authentication), and Stripe via our billing platform
        (payments). Each processes data only to provide
        its service to us.
      </P>
      <H3>Cookies and analytics</H3>
      <P>
        We use essential cookies for sign-in and lightweight analytics to understand how our own pages are
        used. We do not sell personal information.
      </P>
      <H3>Your choices</H3>
      <P>
        To access, correct, or delete information we hold about you or your practice, email{' '}
        <a href="mailto:support@omniply.io" className="underline">support@omniply.io</a>. Cancelled accounts
        are deleted on a fixed schedule after cancellation, with usage records retained as required for
        accounting.
      </P>
    </ProsePage>
  )
}
