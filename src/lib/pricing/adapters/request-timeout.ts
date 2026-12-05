/**
 * The longest any single retailer request may take, body included.
 *
 * Without it a request that never answers holds the whole Inngest step until
 * Vercel kills it at 60 s, and the run dies with no step output and no error
 * naming the search. That is how the first weekly scrapes failed (2026-11-26,
 * 2026-12-03, and a manual Dominion run on 2026-12-05). With it, a stuck
 * request is one failed search, reported in the step's errors.
 *
 * Kept with TERMS_PER_STEP (weekly-scrape.ts): 3 searches × 12 s plus two
 * pauses of at most 6 s is 48 s, inside the route's 60 s.
 */
export const REQUEST_TIMEOUT_MS = 12_000;
