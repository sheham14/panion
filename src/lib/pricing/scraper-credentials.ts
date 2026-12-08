import { prisma } from "@/lib/prisma";

/**
 * Values the weekly scrapers need that only a real browser can produce,
 * refreshed by the owner from the capture extension (`ScraperCredential`).
 *
 * The first is Voilà's session cookie. Voilà scopes prices to the session, and
 * the endpoint that sets a region is WAF-blocked, so a St. John's session has
 * to come from a browser with the St. John's store selected. The 2026-11-22
 * cookie lost its scope in about two weeks; editing Vercel's environment and
 * redeploying that often was the chore this replaces.
 *
 * Every source added here keeps the same limits (CLAUDE.md rule 7): a
 * logged-out session or a public client key, never a retailer account, and
 * never a cookie whose job is to get past a bot wall.
 */

export type CredentialSource = "voila";

export const CREDENTIAL_SOURCES: readonly CredentialSource[] = ["voila"];

export function isCredentialSource(s: unknown): s is CredentialSource {
  return typeof s === "string" && (CREDENTIAL_SOURCES as readonly string[]).includes(s);
}

/**
 * The Voilà cookies the scraper sends, in this order. `global_sid` carries
 * the session (and with it the region); `VISITORID` and `language` came with
 * every working capture. Anything else in the browser's jar is dropped, so a
 * refresh can never smuggle in more than the scraper used before.
 */
export const VOILA_COOKIE_NAMES = ["global_sid", "VISITORID", "language"] as const;

const MAX_COOKIE_VALUE = 4096;

/**
 * Build the `Cookie` header the Voilà adapter sends, from a raw
 * `name=value; name=value` string. Returns an error a person can act on when
 * the session cookie is missing.
 */
export function voilaCookieHeader(raw: string): { header: string } | { error: string } {
  const found = new Map<string, string>();
  for (const part of String(raw || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!(VOILA_COOKIE_NAMES as readonly string[]).includes(name)) continue;
    // A header value cannot carry these; refuse rather than split a header.
    if (!value || value.length > MAX_COOKIE_VALUE || /[\r\n;,\s]/.test(value)) continue;
    if (!found.has(name)) found.set(name, value);
  }
  if (!found.has("global_sid")) {
    return { error: "No Voilà session cookie (global_sid). Open voila.ca in this browser first." };
  }
  if (!found.has("language")) found.set("language", "en-CA");
  return {
    header: VOILA_COOKIE_NAMES.filter((n) => found.has(n))
      .map((n) => `${n}=${found.get(n)}`)
      .join("; "),
  };
}

export type ResolvedCredential = { value: string; from: "stored" | "env" };

/**
 * The Voilà session cookie: the one saved from the extension, else the
 * `VOILA_SESSION_COOKIE` environment variable. Once a cookie has been saved,
 * the environment value is only a fallback; refresh from the extension to
 * replace a saved one.
 */
export async function voilaSessionCookie(): Promise<ResolvedCredential | null> {
  const row = await prisma.scraperCredential.findUnique({
    where: { source: "voila" },
    select: { value: true },
  });
  if (row?.value) return { value: row.value, from: "stored" };
  const env = process.env.VOILA_SESSION_COOKIE;
  return env ? { value: env, from: "env" } : null;
}

/** Save a value that has just been checked to work. */
export async function saveCredential(
  source: CredentialSource,
  value: string,
  setById: string,
  now = new Date(),
) {
  return prisma.scraperCredential.upsert({
    where: { source },
    create: { source, value, setAt: now, verifiedAt: now, setById },
    update: { value, setAt: now, verifiedAt: now, failedAt: null, failureReason: null, setById },
    select: { source: true, setAt: true, verifiedAt: true },
  });
}

/**
 * Record whether a scrape found the saved value still working. Does nothing
 * while no value is saved (the environment fallback has no row to note it on).
 * Never throws: a bookkeeping failure must not mask the scrape's own result.
 */
export async function recordCredentialCheck(
  source: CredentialSource,
  ok: boolean,
  reason?: string,
  now = new Date(),
): Promise<void> {
  try {
    await prisma.scraperCredential.updateMany({
      where: { source },
      data: ok
        ? { verifiedAt: now, failedAt: null, failureReason: null }
        : { failedAt: now, failureReason: (reason ?? "").slice(0, 500) || null },
    });
  } catch (err) {
    console.error(`[scraper-credentials] could not record the ${source} check:`, err);
  }
}

export type CredentialStatus = {
  source: CredentialSource;
  /** A value is saved (from the extension). */
  stored: boolean;
  /** The environment fallback is set. */
  envFallback: boolean;
  setAt: string | null;
  verifiedAt: string | null;
  failedAt: string | null;
  failureReason: string | null;
};

/** What the extension shows about each source. Never includes the value. */
export async function credentialStatuses(): Promise<CredentialStatus[]> {
  const rows = await prisma.scraperCredential.findMany({
    select: { source: true, setAt: true, verifiedAt: true, failedAt: true, failureReason: true },
  });
  const bySource = new Map(rows.map((r) => [r.source, r]));
  const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
  return CREDENTIAL_SOURCES.map((source) => {
    const r = bySource.get(source);
    return {
      source,
      stored: Boolean(r),
      envFallback: source === "voila" ? Boolean(process.env.VOILA_SESSION_COOKIE) : false,
      setAt: iso(r?.setAt),
      verifiedAt: iso(r?.verifiedAt),
      failedAt: iso(r?.failedAt),
      failureReason: r?.failureReason ?? null,
    };
  });
}

/**
 * "Refresh and run": a saved Sobeys session starts the Sobeys scrape at once,
 * while the session is fresh. The 2026-12-06 session was dead within two
 * days, so one refreshed on Monday would be useless by Thursday's cron.
 */
export const SOBEYS_SCRAPE_EVENT = "pricing/sobeys.scrape-requested";

/**
 * At most one Sobeys scrape per this many hours, whatever starts it. A refresh
 * on Wednesday evening and Thursday's cron would otherwise both send ~160
 * searches to Voilà within a day for the same prices.
 */
export const SOBEYS_MIN_GAP_HOURS = 48;

/**
 * When a Sobeys scrape last wrote prices, if inside SOBEYS_MIN_GAP_HOURS.
 * Only a run that reached ingest counts: one that failed its region check
 * wrote nothing and creates no ScrapeRun, so it never blocks a retry.
 */
export async function recentSobeysRun(now = new Date()): Promise<Date | null> {
  const since = new Date(now.getTime() - SOBEYS_MIN_GAP_HOURS * 3_600_000);
  const run = await prisma.scrapeRun.findFirst({
    where: {
      status: "completed",
      startedAt: { gte: since },
      store: { chain: { equals: "sobeys", mode: "insensitive" } },
    },
    orderBy: { startedAt: "desc" },
    select: { startedAt: true },
  });
  return run?.startedAt ?? null;
}
