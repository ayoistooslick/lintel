import { ArrowUpRight, MessagesSquare } from "lucide-react";
import { approvedDiscordLink, usePublicMeta } from "../lib/publicMeta";

/**
 * The Discord invitation.
 *
 * It is a link, not a gate: the same page and every feature stay usable without
 * an account there. The invitation address comes from the server, which only
 * accepts an approved Discord domain.
 */
export function DiscordInvite({ compact = false }: { compact?: boolean }) {
  const meta = usePublicMeta();
  const href = approvedDiscordLink(meta?.discordInviteUrl);
  if (!href) return null;

  if (compact) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        className="inline-flex items-center gap-1.5 rounded-md border border-line-strong px-2.5 py-1 font-medium text-haze hover:border-signal hover:text-mist"
      >
        <MessagesSquare className="h-3.5 w-3.5" aria-hidden="true" />
        Discord updates
        <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
      </a>
    );
  }

  return (
    <section
      aria-labelledby="discord-heading"
      className="flex flex-col gap-4 rounded-xl border border-line bg-ink-900 p-4 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex min-w-0 items-start gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-signal/15 text-accent">
          <MessagesSquare className="h-4 w-4" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h2 id="discord-heading" className="text-sm font-semibold text-mist">
            Stay updated
          </h2>
          <p className="mt-0.5 text-sm leading-relaxed text-haze">
            Join our Discord for Lintel news, updates and maintenance announcements.
          </p>
        </div>
      </div>
      <a
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        className="inline-flex shrink-0 items-center justify-center gap-2 rounded-md border border-line-strong bg-ink-850 px-3.5 py-2 text-sm font-medium text-mist hover:bg-ink-800"
      >
        Join Discord
        <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
      </a>
    </section>
  );
}
