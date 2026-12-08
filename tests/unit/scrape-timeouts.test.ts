import { describe, expect, it, vi } from "vitest";
import { fetchPcExpressProducts } from "@/lib/pricing/adapters/pcexpress";
import { fetchVoilaProducts } from "@/lib/pricing/adapters/voila";
import { fetchFlyerItems } from "@/lib/pricing/adapters/flipp";
import { REQUEST_TIMEOUT_MS } from "@/lib/pricing/adapters/request-timeout";
import { TERMS_PER_STEP, loggedFetch } from "@/lib/pricing/weekly-scrape";

/**
 * The first weekly scrapes died at Vercel's 60 s limit with no output: one
 * request that never answered held the whole step (2026-12-05). Every
 * retailer request now carries a time limit, and a request that hits it is one
 * failed search, not a dead step.
 */

const noDelay = { min: 0, max: 0 };

// A fetch that never answers on its own and rejects the way undici does when
// its signal fires. The signal is aborted by hand, so the test takes no 12 s.
function hangingFetch() {
  const seen: AbortSignal[] = [];
  const impl = vi.fn((_url: string, init?: RequestInit) => {
    const signal = init?.signal as AbortSignal | undefined;
    if (signal) seen.push(signal);
    return new Promise<Response>((_, reject) => {
      queueMicrotask(() =>
        reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
      );
    });
  });
  return { impl: impl as unknown as typeof fetch, seen };
}

const adapters = {
  pcexpress: (f: typeof fetch) =>
    fetchPcExpressProducts({ banner: "dominion", terms: ["milk"], apiKey: "k", fetchImpl: f, delayMs: noDelay }),
  voila: (f: typeof fetch) =>
    fetchVoilaProducts({ terms: ["milk"], sessionCookie: "c", fetchImpl: f, delayMs: noDelay }),
  flipp: (f: typeof fetch) =>
    fetchFlyerItems({ postalCode: "A1A1A1", terms: ["milk"], fetchImpl: f, delayMs: noDelay }),
};

describe("retailer requests have a time limit", () => {
  for (const [name, run] of Object.entries(adapters)) {
    it(`${name}: sends an abort signal and reports a timeout as a failed search`, async () => {
      const { impl, seen } = hangingFetch();
      const r = await run(impl);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toBeInstanceOf(AbortSignal);
      expect(r.errors).toHaveLength(1);
      expect(r.errors[0]).toMatch(/"milk".*timeout/);
    });
  }
});

describe("a fetch step fits the route's 60 s", () => {
  it("worst case: every search times out, with the longest pauses", () => {
    const worstMs = TERMS_PER_STEP * REQUEST_TIMEOUT_MS + (TERMS_PER_STEP - 1) * 6_000;
    // Leave room for a cold start and the step's own overhead.
    expect(worstMs).toBeLessThanOrEqual(50_000);
  });

  it("loggedFetch logs searches, failures and time, and returns the result", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const r = await loggedFetch("dominion fetch-0", 3, async () => ({ items: [1], errors: ['"eggs": HTTP 403'] }));
    expect(r).toEqual({ items: [1], errors: ['"eggs": HTTP 403'] });
    expect(log.mock.calls[0][0]).toMatch(/^\[scrape\] dominion fetch-0: 3 searches, 1 failed, [\d.]+ s — "eggs": HTTP 403$/);
    log.mockRestore();
  });
});

describe("each scrape step is its own request", () => {
  // Inngest 4 otherwise runs step after step in one request with no time
  // limit, and Vercel kills the whole job at 60 s (2026-12-05, a 504).
  it("checkpointing is off for all three scrape jobs", async () => {
    const { scrapeFlyers, scrapeDominion, scrapeSobeys } = await import(
      "@/lib/inngest/functions/scrape-prices"
    );
    for (const fn of [scrapeFlyers, scrapeDominion, scrapeSobeys]) {
      expect((fn.opts as { checkpointing?: unknown }).checkpointing).toBe(false);
    }
  });
});

describe("refresh and run", () => {
  it("the Sobeys job also starts on the event a saved session sends, one at a time, no retries", async () => {
    const { scrapeSobeys } = await import("@/lib/inngest/functions/scrape-prices");
    const { SOBEYS_SCRAPE_EVENT } = await import("@/lib/pricing/scraper-credentials");
    const opts = scrapeSobeys.opts as {
      triggers?: { cron?: string; event?: string }[];
      retries?: number;
      concurrency?: { limit?: number };
    };
    expect(opts.triggers).toEqual([{ cron: "0 11 * * 4" }, { event: SOBEYS_SCRAPE_EVENT }]);
    expect(opts.retries).toBe(0);
    expect(opts.concurrency?.limit).toBe(1);
  });
});
