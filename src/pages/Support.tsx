import { useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  Copy,
  Heart,
  Megaphone,
  Server,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import { useApi } from "../lib/api";
import { SUPPORT_DETAILS_TEXT, SUPPORT_PAYMENT } from "../shared/support";
import { DiscordInvite } from "../components/DiscordInvite";

/**
 * The support page.
 *
 * The OPay details are public and printed here directly: there is no payment
 * gateway, no checkout and no server call involved in a transfer. The optional
 * external payment page (LINTEL_SUPPORT_URL) stays available for deployments
 * that have one. The page does not require an account.
 */

interface SupportInfo {
  configured: boolean;
  link: string | null;
}

type Copied = "number" | "details" | null;

async function copyText(value: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* fall through to the selection method */
  }
  try {
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand("copy");
    document.body.removeChild(area);
    return copied;
  } catch {
    return false;
  }
}

export function SupportPage() {
  const { data } = useApi<SupportInfo>("/api/support");
  const link = data?.configured && data.link ? data.link : null;
  const [copied, setCopied] = useState<Copied>(null);
  const [copyFailed, setCopyFailed] = useState(false);

  const copy = async (what: Exclude<Copied, null>) => {
    const value = what === "number" ? SUPPORT_PAYMENT.accountNumber : SUPPORT_DETAILS_TEXT;
    const ok = await copyText(value);
    setCopyFailed(!ok);
    setCopied(ok ? what : null);
    if (ok) window.setTimeout(() => setCopied(null), 2500);
  };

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
          aria-labelledby="opay-heading"
          className="mt-4 rounded-xl border border-line bg-ink-900 p-5 sm:p-7"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="opay-heading" className="text-lg font-semibold text-mist">
              OPay transfer
            </h2>
            <span className="rounded-md border border-line-strong px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-haze">
              {SUPPORT_PAYMENT.provider}
            </span>
          </div>
          <p className="mt-1 text-sm text-haze">
            Send any amount you choose. A contribution is optional and does not unlock anything.
          </p>

          <dl className="mt-4 divide-y divide-line rounded-lg border border-line bg-ink-950/40">
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <dt className="text-sm text-haze">Account name</dt>
              <dd className="text-sm font-medium text-mist">{SUPPORT_PAYMENT.accountName}</dd>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
              <dt className="text-sm text-haze">Account number</dt>
              <dd className="mono text-xl font-semibold tracking-[0.08em] text-mist sm:text-2xl">
                {SUPPORT_PAYMENT.accountNumber}
              </dd>
            </div>
          </dl>

          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              onClick={() => void copy("number")}
              className="inline-flex items-center justify-center gap-2 rounded-md border border-primary bg-primary px-4 py-2.5 text-sm font-medium text-on-primary hover:bg-primary-hover"
            >
              {copied === "number" ? (
                <Check className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Copy className="h-4 w-4" aria-hidden="true" />
              )}
              {copied === "number" ? "Account number copied" : "Copy account number"}
            </button>
            <button
              type="button"
              onClick={() => void copy("details")}
              className="inline-flex items-center justify-center gap-2 rounded-md border border-line-strong bg-ink-850 px-4 py-2.5 text-sm font-medium text-mist hover:bg-ink-800"
            >
              {copied === "details" ? (
                <Check className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Copy className="h-4 w-4" aria-hidden="true" />
              )}
              {copied === "details" ? "Account details copied" : "Copy account details"}
            </button>
          </div>
          <div className="min-h-5" aria-live="polite">
            {copied && (
              <p className="mt-2 text-xs text-moss-500">
                {copied === "number" ? "Account number copied." : "Account details copied."}
              </p>
            )}
            {copyFailed && (
              <p className="mt-2 text-xs text-rose-500">
                Copy did not work. Select the account number and copy it yourself.
              </p>
            )}
          </div>

          {link && (
            <div className="mt-4 border-t border-line pt-4">
              <p className="text-sm text-haze">Prefer a payment page?</p>
              <a
                href={link}
                target="_blank"
                rel="noreferrer noopener"
                className="mt-2 inline-flex items-center gap-2 rounded-md border border-line-strong bg-ink-850 px-3.5 py-2 text-sm text-mist hover:bg-ink-800"
              >
                Open the support page
                <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
              </a>
            </div>
          )}

          <p className="mt-4 flex items-start gap-2 border-t border-line pt-4 text-xs leading-relaxed text-faint">
            <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Transfers go directly to the account above. Lintel does not process the payment and
            cannot confirm it automatically. Lintel will never ask for your OTP, PIN or card details.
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

        <p className="mt-6 text-center text-xs text-faint">
          Lintel is built and maintained by one developer.
        </p>
      </div>
    </div>
  );
}
