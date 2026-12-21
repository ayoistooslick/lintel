import { Link } from "react-router-dom";
import { ArrowLeft, FileText, ShieldCheck, Wallet } from "../components/icons";
import { LogoHorizontal } from "../components/Logo";
import { SUPPORT_PAYMENT_URL } from "../shared/support";

const EFFECTIVE_DATE = "20 December 2026";

function LegalShell({
  title,
  description,
  icon,
  children,
}: {
  title: string;
  description: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="min-h-screen bg-ink-950">
      <div className="mx-auto w-full max-w-3xl px-3 py-6 sm:px-4 sm:py-10">
        <div className="mb-6 flex items-center justify-between gap-3">
          <Link to="/" aria-label="Lintel home" className="inline-flex items-center text-mist">
            <LogoHorizontal className="text-xl" />
          </Link>
          <Link to="/" className="inline-flex items-center gap-1.5 text-sm text-haze hover:text-mist">
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            Back to Lintel
          </Link>
        </div>

        <header className="rounded-xl border border-line bg-ink-900 p-5 sm:p-7">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.14em] text-accent">
            {icon}
            Lintel legal
          </div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-mist sm:text-3xl">{title}</h1>
          <p className="mt-2 max-w-xl text-sm leading-relaxed text-haze">{description}</p>
          <p className="mt-3 text-xs text-faint">Effective date: {EFFECTIVE_DATE}</p>
        </header>

        <article className="mt-4 space-y-4">{children}</article>

        <footer className="mt-6 flex flex-wrap gap-x-4 gap-y-2 text-xs text-haze">
          <Link to="/privacy" className="hover:text-mist">Privacy policy</Link>
          <Link to="/terms" className="hover:text-mist">Terms of service</Link>
          <Link to="/billing-policy" className="hover:text-mist">Billing and refunds</Link>
          <Link to="/support" className="hover:text-mist">Support</Link>
          <Link to="/auth" className="hover:text-mist">Sign in</Link>
        </footer>
        <p className="mt-4 text-xs text-faint">
          Lintel is an independent, self-hosted tournament hosting service built on Tabbycat. Tabbycat is a separate
          open-source project and is not maintained by Lintel.
        </p>
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-line bg-ink-900 p-5 sm:p-7">
      <h2 className="text-lg font-semibold text-mist">{title}</h2>
      <div className="mt-2 space-y-3 text-sm leading-relaxed text-haze">{children}</div>
    </section>
  );
}

export function PrivacyPage() {
  return (
    <LegalShell
      title="Privacy policy"
      description="This policy explains what Lintel stores, why it stores it, who processes it, and how you can ask for changes or deletion."
      icon={<ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />}
    >
      <Section title="Who runs Lintel">
        <p>
          Lintel is independently operated by <strong className="text-mist">Ayodele Ayokunle David</strong>.
          Lintel is the name of the software service, not a separate incorporated company or legal entity.
          The operator is responsible for deciding how personal data is processed through this deployment.
        </p>
        <p>
          <strong className="text-mist">Privacy contact:</strong> <a href="mailto:davidayodele847@gmail.com" className="text-accent hover:underline">davidayodele847@gmail.com</a>.
          The operator is based in Nigeria. No registered office is represented by this policy.
        </p>
        <p>
          This policy is intended to describe the deployment's handling of personal data in the context of
          applicable Nigerian data-protection law, including the Nigeria Data Protection Act 2023, where applicable.
          You can contact the operator directly by email for privacy requests or complaints.
        </p>
      </Section>

      <Section title="Account information">
        <p>When you create an account, Lintel stores your email address, display name, password hash, role, account plan, timezone, onboarding preferences, and notification preferences.</p>
        <p>Lintel also stores session records (a hash of the session token, creation and last-seen times, and a truncated browser user-agent), audit events for sign-in, registration, password and billing actions, and your IP address when it is available.</p>
        <p>Passwords are hashed with scrypt and a random salt. Lintel never stores your plain-text password. The session cookie is HTTP-only and SameSite=Lax, and the server stores only a hash of its token.</p>
      </Section>

      <Section title="Email verification and password recovery">
        <p>To verify an email address or recover a password, Lintel creates a random, single-use token. Only its hash is stored in the database. Verification links expire after 24 hours; reset links expire after 30 minutes. A successful password reset signs out every existing session.</p>
        <p>Transactional email is sent through the configured email provider. The recipient address, message subject and message content are shared with that provider for delivery. Resend is the provider implemented in this codebase when it is configured.</p>
      </Section>

      <Section title="Tournament data">
        <p>Each Tabbycat tournament has its own PostgreSQL database. That database stores the tournament name, settings, institutions, teams, speakers, adjudicators, venues, rounds, motions, debates, ballots, draws, standings and Tabbycat user records that you or your participants enter.</p>
        <p>Uploaded CSV files, chat attachments, and backup archives are stored in the configured object store (for example an S3-compatible bucket). Lintel's metadata database stores who owns a tournament, its address, status, job history, file metadata, backup checksums, and verification reports. Lintel does not copy the full contents of your tournament database into its metadata database.</p>
        <p>For each tournament, Lintel also stores the Tabbycat administrator username and an encrypted copy of the generated administrator password, so the owner can view, copy, verify or rotate it. The password is decrypted only for an authorized owner or platform administrator request and is never put in a public URL or log.</p>
        <p>Tournaments marked public are available to anyone with their address. Private tournaments require a signed-in Lintel account that owns the tournament or an administrator.</p>
      </Section>

      <Section title="Payments">
        <p>Paid plans are processed by Paystack. Lintel sends Paystack the email address, selected plan, amount, currency and an internal reference needed to start a checkout. Paystack handles card details and payment authorization. Lintel does not receive or store full card numbers, CVV codes or bank credentials.</p>
        <p>Lintel stores your plan, subscription status, billing period, payment references, amounts, currency, payment status, and provider customer or authorization identifiers needed to manage the plan.</p>
        <p>Voluntary support payments use the existing Paystack support link on the support page. Those payments are separate from subscriptions and are not applied to an account automatically.</p>
      </Section>

      <Section title="Notifications">
        <p>If you enable browser notifications, your browser gives Lintel a Web Push subscription endpoint and encryption keys. Lintel stores that subscription with your account so it can deliver notifications. You can disable notifications at any time on the Account page or in your browser.</p>
        <p>Lintel also stores notification delivery records (title, body, link, category, status and seen time) so the same event is not delivered twice. Push notification content is written to avoid private tournament data on a lock screen. In-app fallback notices are shown only while the page is open.</p>
      </Section>

      <Section title="Third-party services">
        <p>Depending on the deployment configuration, data may be processed by:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>Vercel for serving the frontend and proxying API requests.</li>
          <li>Render for running the Lintel backend.</li>
          <li>Neon or another PostgreSQL provider for the metadata database, and the configured PostgreSQL host for tournament databases.</li>
          <li>An S3-compatible object storage provider for uploads and backups.</li>
          <li>Paystack for payment processing.</li>
          <li>Resend for transactional email delivery, when configured.</li>
          <li>Coarena's Model API for the optional AI assistant, when an operator configures it. Assistant messages, conversation content and tool results are sent to that provider.</li>
          <li>Discord if you choose to open the community invitation; Discord then applies its own terms and privacy policy.</li>
        </ul>
      </Section>

      <Section title="Retention and deletion">
        <p>Account and tournament metadata is kept while the account or tournament exists. Sessions end when you sign out, when you use “Sign out everywhere”, or when a password reset revokes them. Expired verification and reset tokens are unusable; old tokens are removed when new ones are issued and may be removed by routine cleanup.</p>
        <p>Free-plan tournaments are deleted automatically after their 48-hour lifetime, including their tournament database and files. Paid-plan tournaments do not expire while the plan is active. The deployment keeps verified backups according to its configured retention setting (30 by default). Deleted backups are removed from the configured object store.</p>
        <p>You can download your account data and delete your account from the Account page. Deletion needs your current password and email confirmation, and stops any active paid subscription at Paystack first. It removes your profile, sessions, notifications, assistant history, tournament records, uploaded files, backups and stored tournament media. Live tournaments must be deleted before the account.</p>
        <p>Some records cannot be removed immediately and are kept only where needed. Payment records are kept for accounting, refunds and dispute handling with the link to your account removed. Security audit rows are anonymized: the action and time remain, but your account id and email are cleared. Raw payment webhook bodies that contain your email or account id are deleted. For access, correction or other privacy requests, contact the operator using the channels above.</p>
      </Section>

      <Section title="Your choices and rights">
        <p>You can update your name and timezone, change your password, manage notifications, sign out of all sessions, download your account data, and delete your account. Depending on where you live, you may also have rights to access, correct, delete, restrict or object to processing, and to complain to a privacy regulator. The operator will respond using the contact method you provide.</p>
      </Section>

      <Section title="Security and changes">
        <p>Lintel uses server-side authorization checks, hashed passwords, hashed session and recovery tokens, rate limits, and signed Paystack webhooks. No online service can promise absolute security. If this policy changes, the effective date on this page will be updated.</p>
      </Section>
    </LegalShell>
  );
}

export function TermsPage() {
  return (
    <LegalShell
      title="Terms of service"
      description="These terms govern use of this Lintel deployment. By creating an account or using the service, you agree to them."
      icon={<FileText className="h-3.5 w-3.5" aria-hidden="true" />}
    >
      <Section title="The service">
        <p>Lintel provides hosting, setup, backup and management tools for Tabbycat debate tournaments. Tabbycat is separate open-source software released under its own licence. Lintel does not change Tabbycat's licence or grant rights to Tabbycat itself.</p>
      </Section>

      <Section title="Open-source software and licences">
        <p>
          Lintel provisions Tabbycat v2.12.1 as a separate tournament application. The upstream release is
          licensed under the GNU Affero General Public License, version 3 (AGPL-3.0). Read the{" "}
          <a
            href="https://github.com/TabbycatDebate/tabbycat/blob/v2.12.1/LICENSE.md"
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent hover:underline"
          >
            Tabbycat licence
          </a>{" "}
          and the{" "}
          <a
            href="https://github.com/TabbycatDebate/tabbycat/tree/v2.12.1"
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent hover:underline"
          >
            exact source release
          </a>.
        </p>
        <p>
          Notices for bundled third-party software are listed in the{" "}
          <a
            href="https://github.com/ayoistooslick/lintel/blob/main/THIRD_PARTY_NOTICES.md"
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent hover:underline"
          >
            Lintel third-party notices
          </a>.
          Lintel's own code is separate; no licence for Lintel-specific code is stated by this notice.
        </p>
      </Section>

      <Section title="Accounts and account security">
        <p>You must provide a valid email address and keep your password confidential. You are responsible for activity under your account and for keeping your contact details current. Do not share account access or create accounts to evade limits, suspensions or payment obligations.</p>
        <p>We may require email verification and may suspend accounts that show signs of abuse, fraud, unauthorized access or a risk to the service or other users.</p>
      </Section>

      <Section title="Acceptable use">
        <p>You may use Lintel to run legitimate debate tournaments and related administration. You may not use it to break the law, send spam, attack or probe the service, upload malware, attempt to access another account or tournament without permission, scrape other users' data, or interfere with the hosting environment.</p>
        <p>You are responsible for the content you upload, including CSV files, motions, participant information and any personal data about speakers, adjudicators or other people. Make sure you have the right to submit that data.</p>
      </Section>

      <Section title="Tournament ownership and responsibility">
        <p>You retain ownership of the tournament data and content you create. You give the operator permission to host, process, back up and restore that content only as needed to provide and support the service.</p>
        <p>You are responsible for who can access your tournament, including whether it is public or private, and for the accuracy of draws, results, motions and participant records.</p>
        <p>Free-plan tournaments are deleted automatically 48 hours after creation, including their data. Paid-plan tournaments remain while the plan is active and are not deleted only because a plan ends, but creation limits apply again after expiry. Keep your own copies of anything you need to retain.</p>
      </Section>

      <Section title="Subscriptions, renewals and cancellation">
        <p>Lintel offers Free, Weekly and Monthly plans. Weekly and Monthly plans are recurring paid plans in Nigerian naira (NGN), paid by card through Paystack. Prices and limits are shown on the Pricing and Billing pages and on the Billing and refunds page.</p>
        <p>Paid access starts only after Paystack confirms a successful payment. Paid plans renew automatically at the end of each billing period until cancelled. You can cancel from the Billing page; access continues until the end of the period already paid for. If a renewal payment fails, the account may enter a limited grace period (currently 3 days) before paid access ends.</p>
        <p>A browser return from Paystack is not proof of payment. Lintel checks payment status with Paystack and accepts verified webhook events. Attempts to forge a confirmation do not grant access.</p>
      </Section>

      <Section title="Refunds">
        <p>The current refund policy is explained on the Billing and refunds page. In short, the operator reviews refund requests in good faith, but does not promise a refund in every case, and does not guarantee refunds for periods already used. Payment disputes and unauthorized charges should be raised through the support channels so the operator can investigate with Paystack.</p>
      </Section>

      <Section title="Availability and limitations">
        <p>The service is provided on an “as available” basis. Hosting runs on third-party infrastructure, including a Render Free service that may sleep after inactivity, and depends on PostgreSQL and object storage. Deployments, restarts, provider outages, maintenance and backups can cause temporary interruptions.</p>
        <p>Backups are created and verified, but no backup system is infallible. You should keep independent copies of important tournament data. The operator does not promise uninterrupted or error-free service, or that every Tabbycat feature or version will work identically.</p>
      </Section>

      <Section title="Suspension and termination">
        <p>We may suspend or terminate access when needed to protect the service, comply with law, investigate abuse, enforce these terms or resolve payment problems. Where practical, we will explain the reason and allow a chance to export data. You may stop using the service at any time and delete your account from the Account page.</p>
      </Section>

      <Section title="Intellectual property">
        <p>Lintel's own software, design and documentation belong to their respective authors. Tabbycat and its trademarks belong to their respective owners. You keep ownership of your tournament content. These terms do not transfer ownership of either side's intellectual property.</p>
      </Section>

      <Section title="Limitation of liability">
        <p>To the fullest extent permitted by applicable law, the operator is not liable for indirect, incidental, special, consequential or punitive damages, loss of data, loss of profits, loss of tournament results, or business interruption arising from use of the service. The operator's total liability for a claim is limited to the amount you paid for the service in the three months before the claim, or the minimum amount required by applicable law if greater.</p>
        <p>Nothing in these terms limits liability that cannot legally be limited.</p>
      </Section>

      <Section title="Disputes and applicable law">
        <p>
          These terms are governed by the laws of the Federal Republic of Nigeria, without excluding any mandatory
          consumer or data-protection rights that apply to you. The courts of competent jurisdiction in Nigeria may
          hear disputes arising from these terms, subject to any mandatory rules that apply.
        </p>
        <p>
          The service is independently operated by Ayodele Ayokunle David. Lintel is a product name and is not
          represented as a registered company or separate legal entity. For notices and disputes, contact
          <a href="mailto:davidayodele847@gmail.com" className="ml-1 text-accent hover:underline">davidayodele847@gmail.com</a>.
        </p>
      </Section>

      <Section title="Changes to these terms">
        <p>We may update these terms to reflect changes to the service or legal requirements. The effective date on this page will change. Continued use after a material change means you accept the updated terms.</p>
      </Section>
    </LegalShell>
  );
}

export function BillingPolicyPage() {
  return (
    <LegalShell
      title="Billing and refunds"
      description="Current plans, renewal and cancellation rules, refund requests, and what happens when a subscription ends."
      icon={<Wallet className="h-3.5 w-3.5" aria-hidden="true" />}
    >
      <Section title="Plans and prices">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-line text-xs uppercase tracking-wide text-haze">
                <th className="py-2 pr-3">Plan</th>
                <th className="py-2 pr-3">Price</th>
                <th className="py-2">What it includes</th>
              </tr>
            </thead>
            <tbody className="align-top">
              <tr className="border-b border-line">
                <td className="py-3 pr-3 font-medium text-mist">Free</td>
                <td className="py-3 pr-3">₦0</td>
                <td className="py-3">One living tournament at a time. Each tournament lives for 48 hours from creation and is then deleted automatically, including its data. Full tournament tools while it lives.</td>
              </tr>
              <tr className="border-b border-line">
                <td className="py-3 pr-3 font-medium text-mist">Weekly</td>
                <td className="py-3 pr-3">₦5,000 / 7 days</td>
                <td className="py-3">Full Lintel tools, unlimited tournament creation and management, recurring weekly card billing.</td>
              </tr>
              <tr>
                <td className="py-3 pr-3 font-medium text-mist">Monthly</td>
                <td className="py-3 pr-3">₦15,000 / month</td>
                <td className="py-3">Full Lintel tools, unlimited tournament creation and management, recurring monthly card billing. Best value.</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p>Paid plans are charged in Nigerian naira (NGN) by card through Paystack. Only the Free, Weekly and Monthly plans are offered. No other currency or plan is offered publicly.</p>
      </Section>

      <Section title="Renewal and cancellation">
        <p>Weekly plans renew every 7 days. Monthly plans renew every month. Lintel stores the next renewal date and shows it on the Billing page. Paystack charges the saved authorization when the period renews.</p>
        <p>You can cancel at any time from the Billing page. Cancellation stops future renewals; access continues until the end of the period you already paid for. If a renewal charge fails, the account can enter a 3-day grace period while payment is retried. Paid access ends when the grace period or paid period ends without a successful payment.</p>
        <p>A pending Paystack checkout does not grant access and does not renew anything. Lintel only activates a plan after it verifies a successful payment with Paystack or receives a correctly signed, verified webhook event. Checkout links expire after 30 minutes; Lintel can resume a still-valid checkout or safely replace an abandoned one.</p>
      </Section>

      <Section title="What happens when a plan ends">
        <p>When a paid plan expires or is cancelled, paid-only tools stop and the account falls back to the Free limits: one living tournament at a time. Existing tournaments created while paid are not deleted only because the plan ended. New Free-plan tournaments still receive the 48-hour lifetime.</p>
        <p>Free-plan tournaments are deleted 48 hours after creation even if you later subscribe; upgrading a Free account removes that expiry for its living tournament as soon as payment is verified.</p>
      </Section>

      <Section title="Refund requests">
        <p>The current policy is: contact the operator before opening a card dispute. Refund requests are reviewed case by case. A refund is not guaranteed, especially for a billing period that has already been used, but the operator will check payment records, duplicate charges, failed activations and cancellation timing with Paystack. If a refund is approved, it is returned through Paystack to the original payment method; timing depends on the bank or card issuer.</p>
        <p>To request a refund, use the <Link to="/support" className="text-accent hover:underline">support page</Link> or the <a href="https://discord.gg/wCGzg6dBP" target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">Lintel Discord</a>. Include the account email, payment reference, amount and date. Never send your full card number, CVV, OTP or Paystack password.</p>
      </Section>

      <Section title="Support Lintel">
        <p>Voluntary support payments are separate from subscriptions. They do not purchase or extend a plan and are not applied to an account automatically. The existing support link is:</p>
        <p>
          <a href={SUPPORT_PAYMENT_URL} target="_blank" rel="noopener noreferrer" className="break-all text-accent hover:underline">
            {SUPPORT_PAYMENT_URL}
          </a>
        </p>
        <p>Support payments are voluntary contributions. Refund requests for a mistaken support payment can be raised through the same support channels.</p>
      </Section>

      <Section title="Operator and billing contact">
        <p>
          Lintel is independently operated by Ayodele Ayokunle David. Lintel is a software product name, not a
          registered company or separate legal entity. For billing questions, cancellation issues, duplicate charges
          or refund requests, email <a href="mailto:davidayodele847@gmail.com" className="text-accent hover:underline">davidayodele847@gmail.com</a>.
        </p>
        <p>The operator is based in Nigeria. No registered business address is claimed or published here.</p>
      </Section>
    </LegalShell>
  );
}
