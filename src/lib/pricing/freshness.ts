/**
 * When a stored price still counts as the store's price.
 *
 * The weekly runs search a fixed list of broad terms and each search returns
 * only its top results, so a product that drops out of every top list keeps
 * the last price it was seen at, indefinitely. On 2026-12-09, 391 of about
 * 1,130 prices were over 30 days old (most from August), and every
 * comparison treated them as today's: an August price could win "cheapest
 * store" against a price read that morning. Nothing threw; it was simply
 * wrong, which is CLAUDE.md rule 12 again.
 *
 * A price older than this is kept and shown, with its date, but never
 * compared, ranked or totalled. Seeing it again makes it current again: the
 * scrapers and captures set `lastScrapedAt` on every write.
 *
 * Longer than the weekly cycle, so one missed run hides nothing.
 */
export const PRICE_FRESH_DAYS = 30;

const DAY_MS = 86_400_000;

/** Prices last seen before this are old. */
export function freshSince(now: Date = new Date()): Date {
  return new Date(now.getTime() - PRICE_FRESH_DAYS * DAY_MS);
}

/**
 * Whether a price seen at `lastScrapedAt` is current. A price with no date is
 * not: nothing says when it was true.
 */
export function isFreshPrice(
  lastScrapedAt: Date | string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!lastScrapedAt) return false;
  const t = typeof lastScrapedAt === "string" ? Date.parse(lastScrapedAt) : lastScrapedAt.getTime();
  return Number.isFinite(t) && t >= freshSince(now).getTime();
}

/**
 * The Prisma `where` for a StoreProduct whose price counts: active, priced and
 * current. Use it wherever prices are compared, ranked or summed. Admin and
 * capture code that is *looking for* old prices uses its own filter.
 */
export function currentPriceWhere(now: Date = new Date()) {
  return {
    isActive: true,
    currentPrice: { not: null },
    lastScrapedAt: { gte: freshSince(now) },
  };
}
