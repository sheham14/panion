import { serve } from "inngest/next";
import { inngest } from "@/lib/inngest/client";
import { purgeDeletedAccounts } from "@/lib/inngest/functions/purge-deleted-accounts";
import { expireSales } from "@/lib/inngest/functions/expire-sales";
import {
  scrapeFlyers,
  scrapeDominion,
  scrapeSobeys,
} from "@/lib/inngest/functions/scrape-prices";

// Each Inngest step is its own call to this route. 8-search fetch steps took
// 24-37 s locally (2026-11-22) but hit this 60 s limit on Vercel (2026-12-05),
// so steps are now 3 searches with a 12 s cap per request (weekly-scrape.ts,
// adapters/request-timeout.ts). Matching 1,794 fetched items against the
// 851-product catalogue took 3 s locally.
export const maxDuration = 60;

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [purgeDeletedAccounts, expireSales, scrapeFlyers, scrapeDominion, scrapeSobeys],
});
