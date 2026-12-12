/**
 * Pages Tabbycat serves at its own root, outside the per-tournament URL space.
 *
 * The list comes from `tabbycat/urls.py` in v2.12.1 (everything except
 * `path('<slug:tournament_slug>/', include('tournaments.urls'))`). Lintel mounts
 * the whole Tabbycat project at `/t`, so in a browser these addresses have no
 * tournament identifier in them: `/t/accounts/login/`, `/t/summernote/...`,
 * `/t/api/...`.
 *
 * They matter because Django generates them itself from the script prefix. A
 * link Django writes must never land on Lintel's single-page app, and a name in
 * this set must never be used as a tournament identifier.
 */
export const APP_LEVEL_PATHS: ReadonlySet<string> = new Set([
  "accounts",
  "api",
  "archive",
  "create",
  "database",
  "i18n",
  "jet",
  "jsi18n",
  "load-demo",
  "notifications",
  "start",
  "style",
  "summernote",
]);

/** The first path segment, ignoring a leading slash. */
export function firstPathSegment(pathname: string): string {
  const trimmed = pathname.replace(/^\/+/, "");
  const slash = trimmed.indexOf("/");
  return slash === -1 ? trimmed : trimmed.slice(0, slash);
}

/** True when the first segment names one of Tabbycat's root-level pages. */
export function isAppLevelPath(pathname: string): boolean {
  return APP_LEVEL_PATHS.has(firstPathSegment(pathname));
}
