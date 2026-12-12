import { useEffect, useState } from "react";

/**
 * The public settings a visitor may see: the wildcard tournament domain and the
 * Discord invitation. Fetched once per page load and shared by every component
 * that asks, so the home page, footer and support page do not each call it.
 */
export interface PublicMeta {
  baseUrl?: string;
  tournamentDomain?: string | null;
  discordInviteUrl?: string | null;
}

let cached: PublicMeta | null = null;
let inFlight: Promise<PublicMeta> | null = null;

export function loadPublicMeta(): Promise<PublicMeta> {
  if (cached) return Promise.resolve(cached);
  if (inFlight) return inFlight;
  inFlight = fetch("/api/meta", { credentials: "same-origin" })
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as PublicMeta;
      cached = body;
      return body;
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** Test support: a page reload starts with an empty cache, so tests do too. */
export function __resetPublicMetaCache(): void {
  cached = null;
  inFlight = null;
}

export function usePublicMeta(): PublicMeta | null {
  const [meta, setMeta] = useState<PublicMeta | null>(cached);
  useEffect(() => {
    let alive = true;
    loadPublicMeta()
      .then((value) => {
        if (alive) setMeta(value);
      })
      .catch(() => {
        // The Discord block simply does not appear when the settings cannot be
        // read; no other part of the page depends on them.
      });
    return () => {
      alive = false;
    };
  }, []);
  return meta;
}

/**
 * A Discord invitation is only rendered when the server accepted one. The
 * server checks the domain; this is the second, cheap guard so a malformed
 * value never becomes a link.
 */
export function approvedDiscordLink(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase();
    if (host === "discord.gg") return url.pathname.length > 1 ? url.toString() : null;
    if (host === "discord.com" || host === "www.discord.com") {
      return url.pathname.startsWith("/invite/") ? url.toString() : null;
    }
    return null;
  } catch {
    return null;
  }
}
