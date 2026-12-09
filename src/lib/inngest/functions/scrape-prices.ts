import { NonRetriableError } from "inngest";
import { inngest } from "@/lib/inngest/client";
import { notifyOwner } from "@/lib/notify-owner";
import { ALL_CATALOGUE_TERMS } from "@/lib/pricing/catalogue-terms";
import { targetedTerms } from "@/lib/pricing/targeted-refresh";
import { fetchFlyerItems } from "@/lib/pricing/adapters/flipp";
import { fetchPcExpressProducts } from "@/lib/pricing/adapters/pcexpress";
import { fetchVoilaProducts, looksRegionScoped } from "@/lib/pricing/adapters/voila";
import { DEFAULT_SEARCH_TERMS as FLIPP_TERMS, ST_JOHNS_POSTAL_CODE, runFlippCycle } from "@/lib/pricing/run-flipp";
import { runPcExpressCycle } from "@/lib/pricing/run-pcexpress";
import { runVoilaCycle } from "@/lib/pricing/run-voila";
import { prisma } from "@/lib/prisma";
import {
  SOBEYS_MIN_GAP_HOURS,
  SOBEYS_SCRAPE_EVENT,
  recentSobeysRun,
  recordCredentialCheck,
  voilaSessionCookie,
} from "@/lib/pricing/scraper-credentials";
import {
  progressDone,
  progressFailed,
  progressMatching,
  progressSearched,
  progressStarted,
} from "@/lib/pricing/scrape-progress";
import {
  TERMS_PER_STEP,
  loggedFetch,
  batches,
  mergeBatches,
  mostSearchesFailed,
  reviveFlyerItems,
  revivePcProducts,
} from "@/lib/pricing/weekly-scrape";

/**
 * The weekly price refresh (owner's decision, 2026-11-21): Flipp flyers, then
 * Dominion (PC Express API), then Sobeys (Voilà API), Thursday mornings when
 * NL flyers flip, an hour apart so they never run at once.
 *
 * Each job fetches in batches, one step per batch, then matches and ingests
 * once (see `weekly-scrape.ts` for why). The rules every job keeps:
 *
 *  - `retries: 0`. A retried fetch hits the retailer again, and a retried
 *    ingest would append the same observations to price history twice. A
 *    failed week is reported and waits for the next one.
 *  - One run at a time per job.
 *  - A run where most searches failed is a failure, not a thin success.
 *  - Any failure emails the owner, because a scrape that stops silently is
 *    how prices went three months stale in 2026.
 *  - `SCRAPERS_ENABLED=false` skips every job (the kill switch).
 */

/**
 * Inngest 4 "checkpoints" by default: it runs step after step inside one HTTP
 * request, with no time limit (`maxRuntime: 0`). A scrape is ~55 steps of
 * 8-13 s, so the first manual run on the new step sizes (2026-12-05) ran
 * five fetch steps in one call and Vercel killed it at 60 s (504). Turned
 * off here, each step is its own request and fits the route's 60 s.
 */
export const SCRAPE_CHECKPOINTING = false;

const scrapersDisabled = () => process.env.SCRAPERS_ENABLED === "false";

function reportFailure(job: string, hint: string) {
  return async ({ error }: { error: Error }) => {
    await notifyOwner(
      `Panion: the weekly ${job} scrape failed`,
      `The ${job} price scrape failed and wrote nothing.\n\n${error.message}\n\n${hint}\n\nDetails are in the Inngest dashboard.`,
    );
  };
}

/** Flipp: sale prices across every store, plus product imagery. */
export const scrapeFlyers = inngest.createFunction(
  {
    id: "pricing-scrape-flyers",
    name: "Weekly flyer scrape (Flipp)",
    triggers: [{ cron: "0 9 * * 4" }], // Thu 09:00 UTC ≈ 06:30 NDT
    retries: 0,
    concurrency: { limit: 1 },
    // One step per request: see SCRAPE_CHECKPOINTING.
    checkpointing: SCRAPE_CHECKPOINTING,
    onFailure: reportFailure("Flipp flyer", "Flipp may have changed its API."),
  },
  async ({ step }) => {
    if (scrapersDisabled()) return { skipped: "SCRAPERS_ENABLED=false" };

    const stores = await step.run("load-chains", () =>
      prisma.store.findMany({ where: { isActive: true }, select: { chain: true } }),
    );
    const chains = stores.map((s) => s.chain.toLowerCase());

    const parts = [];
    for (const [i, terms] of batches(FLIPP_TERMS, TERMS_PER_STEP).entries()) {
      parts.push(
        await step.run(`fetch-${i}`, () =>
          loggedFetch(`flipp fetch-${i}`, terms.length, () =>
            fetchFlyerItems({ postalCode: ST_JOHNS_POSTAL_CODE, terms, chains }),
          ),
        ),
      );
    }
    const { items, errors } = mergeBatches(parts, (item) => item.flyerItemId);
    if (mostSearchesFailed(FLIPP_TERMS.length, errors)) {
      throw new NonRetriableError(
        `${errors.length} of ${FLIPP_TERMS.length} Flipp searches failed: ${errors.slice(0, 3).join("; ")}`,
      );
    }

    return await step.run("match-and-ingest", () =>
      runFlippCycle({ fetched: { items: reviveFlyerItems(items), errors } }),
    );
  },
);

/** Dominion (PC Express): regular shelf prices. */
export const scrapeDominion = inngest.createFunction(
  {
    id: "pricing-scrape-dominion",
    name: "Weekly catalogue scrape (Dominion / PC Express)",
    triggers: [{ cron: "0 10 * * 4" }], // an hour after the flyer job
    retries: 0,
    concurrency: { limit: 1 },
    // One step per request: see SCRAPE_CHECKPOINTING.
    checkpointing: SCRAPE_CHECKPOINTING,
    onFailure: reportFailure(
      "Dominion",
      "If every search failed, PC_EXPRESS_API_KEY has probably rotated: read the new x-apikey from newfoundlandgrocerystores.ca (see .env.example) and update it on Vercel.",
    ),
  },
  async ({ step }) => {
    if (scrapersDisabled()) return { skipped: "SCRAPERS_ENABLED=false" };
    const apiKey = process.env.PC_EXPRESS_API_KEY;
    if (!apiKey) throw new NonRetriableError("PC_EXPRESS_API_KEY is not set on Vercel.");

    // The full catalogue list, as Sobeys uses: the catalogue was built from
    // it, and the 44-term default left ~186 Dominion rows unrefreshed.
    // Plus the products the broad terms keep missing, searched by name
    // (pricing/targeted-refresh.ts). Chosen inside a step so a replay can't
    // change the list.
    const targeted = await step.run("targeted-terms", () => targetedTerms("dominion"));
    const terms = [...new Set([...ALL_CATALOGUE_TERMS, ...targeted])];
    const parts = [];
    for (const [i, batch] of batches(terms, TERMS_PER_STEP).entries()) {
      parts.push(
        await step.run(`fetch-${i}`, () =>
          loggedFetch(`dominion fetch-${i}`, batch.length, async () => {
            const r = await fetchPcExpressProducts({ banner: "dominion", terms: batch, apiKey });
            return { items: r.products, errors: r.errors };
          }),
        ),
      );
    }
    const { items, errors } = mergeBatches(parts, (p) => p.code);
    if (mostSearchesFailed(terms.length, errors)) {
      throw new NonRetriableError(
        `${errors.length} of ${terms.length} Dominion searches failed: ${errors.slice(0, 3).join("; ")}`,
      );
    }

    return await step.run("match-and-ingest", () =>
      runPcExpressCycle({
        banner: "dominion",
        fetched: { products: revivePcProducts(items), errors },
        // Unattended runs only price. Writing barcodes and retailer image
        // URLs onto products stays a deliberate, attended step.
        backfillCatalogue: false,
      }),
    );
  },
);

const sobeysFailureEmail = reportFailure(
  "Sobeys",
  "Most likely the Sobeys session has expired. Open voila.ca with the St. John's store selected, then press \"Refresh Sobeys session\" in the Panion Capture extension.",
);

/**
 * Sobeys (Voilà): regular and promo prices, scoped by a St. John's session.
 *
 * Runs on Thursday's cron and whenever the owner saves a fresh session from
 * the extension ("refresh and run"), since sessions die within days. Either
 * way, at most once per SOBEYS_MIN_GAP_HOURS.
 */
export const scrapeSobeys = inngest.createFunction(
  {
    id: "pricing-scrape-sobeys",
    name: "Weekly catalogue scrape (Sobeys / Voilà)",
    triggers: [
      { cron: "0 11 * * 4" }, // an hour after Dominion
      { event: SOBEYS_SCRAPE_EVENT },
    ],
    retries: 0,
    concurrency: { limit: 1 },
    // One step per request: see SCRAPE_CHECKPOINTING.
    checkpointing: SCRAPE_CHECKPOINTING,
    onFailure: async (ctx: { error: Error }) => {
      await progressFailed("sobeys", ctx.error.message);
      await sobeysFailureEmail(ctx);
    },
  },
  async ({ step, event }) => {
    if (scrapersDisabled()) return { skipped: "SCRAPERS_ENABLED=false" };

    // Decided inside a step so a replay can't change its mind.
    const recent = await step.run("recent-run", async () => (await recentSobeysRun())?.toISOString() ?? null);
    if (recent) {
      const skipped = `Sobeys prices were refreshed at ${recent}, inside ${SOBEYS_MIN_GAP_HOURS} h`;
      // A run the owner asked for ends visibly, not stuck at "queued".
      if (event?.name === SOBEYS_SCRAPE_EVENT) {
        await step.run("note-skip", () => progressFailed("sobeys", `Skipped: ${skipped}.`));
      }
      return { skipped };
    }

    // The cookie is read inside each step rather than passed between them, so
    // it never lands in Inngest's stored step results.
    const session = async () => {
      const c = await voilaSessionCookie();
      if (!c) throw new NonRetriableError("No Sobeys session: none saved from the extension, and VOILA_SESSION_COOKIE is not set.");
      return c.value;
    };

    // Plus the products the broad terms keep missing, searched by name
    // (pricing/targeted-refresh.ts). Chosen inside a step so a replay can't
    // change the list.
    const targeted = await step.run("targeted-terms", () => targetedTerms("sobeys"));
    const terms = [...new Set([...ALL_CATALOGUE_TERMS, ...targeted])].filter((t) => t !== "milk");
    const totalSearches = terms.length + 1;

    // One dairy search first. An expired session answers 200 for another
    // province, so check the region before making 160 more requests with it.
    const first = await step.run("region-check", async () => {
      await progressStarted("sobeys", totalSearches);
      const sessionCookie = await session();
      const r = await loggedFetch("sobeys region-check", 1, async () => {
        const f = await fetchVoilaProducts({ terms: ["milk"], sessionCookie });
        return { items: f.products, errors: f.errors };
      });
      // Noted on the saved cookie, so its lifetime can be measured.
      if (looksRegionScoped(r.items)) await recordCredentialCheck("voila", true);
      else if (r.items.length > 0) await recordCredentialCheck("voila", false, "Not scoped to St. John's");
      await progressSearched("sobeys", 1);
      return r;
    });
    if (!looksRegionScoped(first.items)) {
      throw new NonRetriableError(
        first.items.length > 0
          ? "Voilà returned no Newfoundland dairy brands for \"milk\": the Sobeys session is no longer scoped to St. John's."
          : `Voilà returned nothing for "milk"${first.errors.length ? ` (${first.errors[0]})` : ""}.`,
      );
    }

    const parts = [first];
    for (const [i, batch] of batches(terms, TERMS_PER_STEP).entries()) {
      parts.push(
        await step.run(`fetch-${i}`, async () => {
          const r = await loggedFetch(`sobeys fetch-${i}`, batch.length, async () => {
            const f = await fetchVoilaProducts({ terms: batch, sessionCookie: await session() });
            return { items: f.products, errors: f.errors };
          });
          await progressSearched("sobeys", 1 + Math.min((i + 1) * TERMS_PER_STEP, terms.length));
          return r;
        }),
      );
    }
    const { items, errors } = mergeBatches(parts, (p) => p.productId);
    if (mostSearchesFailed(terms.length + 1, errors)) {
      throw new NonRetriableError(
        `${errors.length} of ${terms.length + 1} Sobeys searches failed: ${errors.slice(0, 3).join("; ")}`,
      );
    }

    // runVoilaCycle repeats the region check over everything fetched.
    return await step.run("match-and-ingest", async () => {
      await progressMatching("sobeys");
      const summary = await runVoilaCycle({ fetched: { products: items, errors } });
      await progressDone("sobeys", {
        checked: summary.ingest?.accepted ?? 0,
        changed: summary.ingest?.updated ?? 0,
        unmatched: summary.unmatched,
      });
      return summary;
    });
  },
);
