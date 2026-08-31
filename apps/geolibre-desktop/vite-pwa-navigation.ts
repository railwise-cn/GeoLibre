/**
 * Service-worker navigation rules that are safe for a sub-path deployment.
 *
 * GeoLibre is embedded by HZ-SMARTVIEW below `/gis/`.  A Workbox navigation
 * fallback must not answer that path from the cached app shell: the HZ
 * reverse proxy owns authentication and the distinction between a bare GIS
 * visit and an authenticated iframe request.  Keep this helper free of Vite
 * imports so it can be exercised by the repository's plain Node test runner.
 */

const STATIC_NAVIGATION_DENYLIST = [
  /^\/sidecar\//,
  /^\/__geolibre_/,
  /\/[^/?]+\.[^/]+$/,
] as const;

/** Escape a literal path before placing it in a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Return the absolute pathname represented by a Vite base, or null when the
 * base is relative/invalid and therefore cannot be expressed safely in the
 * service worker's URL-path regular expression.
 *
 * Vite accepts values such as `/gis/`, `/demo/`, `./`, and absolute URLs.  A
 * service worker sees the request's full same-origin pathname, so only a
 * same-origin absolute path is useful here.  Relative bases are intentionally
 * left to Workbox's normal behavior instead of guessing the hosting prefix.
 */
export function normalizeAppBasePath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw || raw === "." || raw === "./" || raw === "/") return null;

  // Reject protocol-relative and absolute cross-origin bases.  They are valid
  // Vite inputs, but a navigation denylist in this app's service worker cannot
  // safely describe another origin.
  if (raw.startsWith("//") || /^[a-z][a-z\d+.-]*:/i.test(raw)) return null;
  if (!raw.startsWith("/")) return null;

  // Strip a query/hash if a caller supplied one accidentally.  Vite itself
  // would reject such a base, but keeping this helper total makes configuration
  // validation deterministic and avoids constructing a surprising RegExp.
  const pathOnly = raw.split(/[?#]/, 1)[0];
  if (!pathOnly || pathOnly === "/") return null;
  const normalized = `/${pathOnly.replace(/^\/+|\/+$/g, "")}/`;
  return normalized === "//" ? null : normalized;
}

/**
 * Build Workbox's navigation fallback denylist for the configured app base.
 *
 * Query strings are deliberately not part of the expression: Workbox applies
 * denylist entries to `URL.pathname`, so `/gis/` and `/gis/?embed=1` are both
 * sent to the network.  This is required for HZ's auth/iframe dispatch.
 */
export function navigationFallbackDenylistForBase(appBase?: unknown): RegExp[] {
  const denylist = [...STATIC_NAVIGATION_DENYLIST] as RegExp[];
  const basePath = normalizeAppBasePath(appBase);
  if (basePath) denylist.push(new RegExp(`^${escapeRegExp(basePath)}$`));
  return denylist;
}

/** The base-independent entries are exposed for focused configuration tests. */
export function staticNavigationDenylist(): readonly RegExp[] {
  return STATIC_NAVIGATION_DENYLIST;
}
