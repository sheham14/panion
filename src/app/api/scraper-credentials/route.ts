import { NextRequest, NextResponse } from "next/server";
import { apiError, badRequest, forbidden, tooManyRequests } from "@/lib/api-error";
import { requireElevatedRole } from "@/lib/admin/require-role";
import { hitRateLimit } from "@/lib/rate-limit";
import { fetchVoilaProducts, looksRegionScoped } from "@/lib/pricing/adapters/voila";
import {
  credentialStatuses,
  isCredentialSource,
  saveCredential,
  voilaCookieHeader,
} from "@/lib/pricing/scraper-credentials";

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
  return NextResponse.json({ credentials: await credentialStatuses() });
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
  return NextResponse.json({
    ok: true,
    source: saved.source,
    setAt: saved.setAt.toISOString(),
    message: "Sobeys session saved. St. John's prices confirmed.",
  });
}
