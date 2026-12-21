import { Link } from "react-router-dom";
import {
  ArrowLeft,
  ArrowUpRight,
  Heart,
  Megaphone,
  Server,
  ShieldCheck,
  Wrench,
} from "../components/icons";
import { DiscordInvite } from "../components/DiscordInvite";
import { SUPPORT_PAYMENT_URL } from "../shared/support";

export function SupportPage() {
  return (
    <div className="min-h-screen bg-ink-950">
      <div className="mx-auto w-full max-w-3xl px-3 py-6 sm:px-4 sm:py-10">
        <div className="mb-6 flex items-center justify-between gap-3">
          <Link to="/" className="text-lg font-black tracking-tight text-mist">
            Lintel
          </Link>
          <Link
            to="/"
            className="inline-flex items-center gap-1.5 text-sm text-haze hover:text-mist"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            Back to Lintel
          </Link>
        </div>

        <header className="rounded-xl border border-line bg-ink-900 p-5 sm:p-7">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.14em] text-accent">
            <Heart className="h-3.5 w-3.5" aria-hidden="true" />
            Voluntary support
          </div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-mist sm:text-3xl">
            Support Lintel
          </h1>
          <p className="mt-2 max-w-xl text-sm leading-relaxed text-haze">
            Help keep tournament hosting, maintenance and development running.
          </p>
        </header>

        <section
          aria-labelledby="support-heading"
          className="mt-4 rounded-xl border border-line bg-ink-900 p-5 sm:p-7"
        >
          <h2 id="support-heading" className="text-lg font-semibold text-mist">
            Support Lintel
          </h2>
          <p className="mt-1 text-sm text-haze">
            This is a voluntary contribution. It does not purchase or extend a subscription.
          </p>

          <a
            href={SUPPORT_PAYMENT_URL}
            target="_blank"
            rel="noreferrer noopener"
            className="mt-4 inline-flex items-center gap-2 rounded-md border border-primary bg-primary px-4 py-2.5 text-sm font-medium text-on-primary hover:bg-primary-hover"
          >
            Support Lintel
            <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
          </a>

          <p className="mt-2 text-xs text-faint">{SUPPORT_PAYMENT_URL}</p>

          <p className="mt-4 flex items-start gap-2 border-t border-line pt-4 text-xs leading-relaxed text-faint">
            <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Contributions go through Paystack. Lintel does not process the payment automatically and
            cannot confirm it. Lintel will never ask for your OTP, PIN or card details.
          </p>
        </section>

        <section aria-labelledby="funds-heading" className="mt-4 rounded-xl border border-line bg-ink-900 p-5 sm:p-7">
          <h2 id="funds-heading" className="text-lg font-semibold text-mist">
            What contributions support
          </h2>
          <ul className="mt-3 space-y-2 text-sm text-haze">
            <li className="flex items-start gap-2">
              <Server className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
              Servers, databases and storage for hosted tournaments.
            </li>
            <li className="flex items-start gap-2">
              <Wrench className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
              Tabbycat upgrades, backups and bug fixes.
            </li>
            <li className="flex items-start gap-2">
              <Megaphone className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
              New features and the work that keeps the service reliable.
            </li>
          </ul>
          <p className="mt-4 text-sm font-medium text-mist">
            No pressure. Using Lintel is already appreciated.
          </p>
        </section>

        <div className="mt-4">
          <DiscordInvite />
        </div>

        <p className="mt-6 flex flex-wrap justify-center gap-x-4 gap-y-2 text-xs text-haze">
          <Link to="/privacy" className="hover:text-mist">Privacy policy</Link>
          <Link to="/terms" className="hover:text-mist">Terms of service</Link>
          <Link to="/billing-policy" className="hover:text-mist">Billing and refunds</Link>
        </p>
        <p className="mt-3 text-center text-xs text-faint">
          Lintel is built and maintained by one developer.
        </p>
      </div>
    </div>
  );
}
