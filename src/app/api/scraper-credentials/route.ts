import { NextRequest, NextResponse } from "next/server";
import { apiError, badRequest, forbidden, tooManyRequests } from "@/lib/api-error";
import { requireElevatedRole } from "@/lib/admin/require-role";
import { hitRateLimit } from "@/lib/rate-limit";
import { inngest } from "@/lib/inngest/client";
import { fetchVoilaProducts, looksRegionScoped } from "@/lib/pricing/adapters/voila";
import {
  SOBEYS_SCRAPE_EVENT,
  credentialStatuses,
  isCredentialSource,
  recentSobeysRun,
  saveCredential,
  voilaCookieHeader,
} from "@/lib/pricing/scraper-credentials";
import { PROGRESS_STALE_MS, getProgress, progressFailed, progressQueued } from "@/lib/pricing/scrape-progress";

/**
 * Refresh a scraper's browser-made credential from the capture extension
 * (`ScraperCredential`), and report each one's state. Today that is the
 * Sobeys (Voilà) session cookie.
 *
 * Moderators only, by the signed-in session (as `/api/capture/worklist`),
 * never by the capture key, which stays able to do one thing: queue a capture.
 * A store admin manages one partner store and has no business setting what
 * the scrapers send.
 *
 * Nothing is saved until it is shown to work. A Voilà cookie for the wrong
 * region answers 200 like a good one (CLAUDE.md rule 6), so the save runs one
 * "milk" search with it and keeps it only if Newfoundland dairies come back.
 * A bad refresh therefore never replaces a good cookie.
 *
 * A saved session then starts the Sobeys scrape at once ("refresh and run"),
 * because sessions die within days and would be dead by the next cron. The
 * job itself skips if Sobeys prices were refreshed recently; the check here
 * only lets the popup say so.
 *
 * GET also returns the Sobeys run's live progress, which the extension
 * polls for its progress line and icon badge.
 *
 * No route returns a saved value.
 */

/** Each save makes one request to the retailer; this bounds an accident. */
const SAVES_PER_HOUR = 10;

async function requireOwner() {
  const r = await requireElevatedRole();
  if (r.error) return { error: r.error, userId: null };
  if (r.role !== "moderator") return { error: forbidden("Not permitted"), userId: null };
  return { error: null, userId: r.user.id };
}

export async function GET() {
  const { error } = await requireOwner();
  if (error) return error;
  const [credentials, sobeys] = await Promise.all([credentialStatuses(), getProgress("sobeys")]);
  return NextResponse.json({ credentials, progress: { sobeys } });
}

export async function POST(req: NextRequest) {
  const { error, userId } = await requireOwner();
  if (error) return error;

  // A cross-site form can't send JSON without a preflight this route never
  // answers, so this plus SameSite cookies keeps the save to Panion's own
  // pages and the extension.
  if (!(req.headers.get("content-type") ?? "").includes("application/json")) {
    return apiError("Send JSON", 415, { code: "unsupported_media_type" });
  }

  const body = (await req.json().catch(() => null)) as { source?: unknown; value?: unknown } | null;
  if (!body || !isCredentialSource(body.source)) return badRequest("Unknown source");
  if (typeof body.value !== "string" || body.value.length > 20_000) {
    return badRequest("value must be a cookie string");
  }

  if ((await hitRateLimit(`scraper-credential:${userId}`, 60 * 60)) > SAVES_PER_HOUR) {
    return tooManyRequests("Too many refreshes this hour. Try again later.");
  }

  const parsed = voilaCookieHeader(body.value);
  if ("error" in parsed) return badRequest(parsed.error);

  const check = await fetchVoilaProducts({
    terms: ["milk"],
    sessionCookie: parsed.header,
    delayMs: { min: 0, max: 0 },
  });
  if (check.products.length === 0) {
    return apiError(
      `Voilà didn't return any products for the test search${check.errors.length ? ` (${check.errors[0]})` : ""}. Nothing was saved.`,
      502,
      { code: "check_failed" },
    );
  }
  if (!looksRegionScoped(check.products)) {
    return apiError(
      "This session isn't set to St. John's: Voilà answered for another region. Choose the St. John's store on voila.ca, then refresh again. Nothing was saved.",
      422,
      { code: "wrong_region" },
    );
  }

  const saved = await saveCredential("voila", parsed.header, userId!);
  console.log(`[scraper-credentials] voila session refreshed by ${userId}; region check passed`);

  const scrape = await startSobeysScrape(userId!);
  return NextResponse.json({
    ok: true,
    source: saved.source,
    setAt: saved.setAt.toISOString(),
    scrape: scrape.state,
    message: `Sobeys session saved. St. John's prices confirmed. ${scrape.text}`,
  });
}

type ScrapeStart = {
  state: "started" | "running" | "recent" | "disabled" | "failed";
  text: string;
};

/** Start the Sobeys scrape with the session just saved, unless it ran lately. */
async function startSobeysScrape(userId: string): Promise<ScrapeStart> {
  if (process.env.SCRAPERS_ENABLED === "false") {
    return { state: "disabled", text: "Scrapes are switched off, so no price refresh was started." };
  }
  const progress = await getProgress("sobeys");
  if (
    progress &&
    ["queued", "searching", "matching"].includes(progress.phase) &&
    Date.now() - Date.parse(progress.updatedAt) < PROGRESS_STALE_MS
  ) {
    // It will use the session just saved for its remaining searches.
    return { state: "running", text: "A Sobeys price refresh is already running." };
  }
  const recent = await recentSobeysRun();
  if (recent) {
    const hours = Math.max(1, Math.round((Date.now() - recent.getTime()) / 3_600_000));
    return {
      state: "recent",
      text: `Sobeys prices were refreshed ${hours} hour${hours === 1 ? "" : "s"} ago, so no new refresh was started.`,
    };
  }
  await progressQueued("sobeys");
  try {
    await inngest.send({ name: SOBEYS_SCRAPE_EVENT, data: { requestedBy: userId } });
  } catch (err) {
    console.error("[scraper-credentials] could not start the Sobeys scrape:", err);
    await progressFailed("sobeys", "The price refresh could not be started.");
    return { state: "failed", text: "The Sobeys price refresh could not be started; Thursday's run will use this session." };
  }
  return {
    state: "started",
    text: "Sobeys price refresh started. It takes about 10 minutes, and Panion emails you if it fails.",
  };
}
