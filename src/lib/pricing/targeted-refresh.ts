import { prisma } from "@/lib/prisma";
import { stripClaims } from "@/lib/pricing/match";

/**
 * Search the products a weekly run keeps missing, by their own names.
 *
 * The broad pass searches ~130 category terms ("cheddar cheese", "bread") and
 * each search returns only its top results, so a product outside every top
 * list is never seen again and its price ages out (pricing/freshness.ts).
 * On 2026-12-09 that was 81 Dominion and 117 Sobeys prices over 30 days old.
 * Searching "Country Harvest 14 Grain Bread" finds the loaf that "bread"
 * ranks out of sight. Results go through the same matcher as everything else.
 *
 * Products that are really gone (discontinued, seasonal, not at this branch)
 * come back empty and stay old, which is the honest outcome.
 */

/** Not seen for this long means the last weekly run missed it. */
export const TARGET_AFTER_DAYS = 10;

/**
 * Most targeted searches per run. At the adapters' 2-6 s pacing this adds
 * about ten minutes to a weekly job; most recently missed products go first,
 * since they are the likeliest to still be on the shelf.
 */
export const MAX_TARGETED = 150;

const DAY_MS = 86_400_000;
const WORDS = 8;

/**
 * A retailer search term for one product: brand (when the name doesn't start
 * with it) and name, without marketing claims, sizes, counts or symbols.
 * "Block Cheese Old Cheddar 400 g" by Compliments -> "Compliments Block
 * Cheese Old Cheddar".
 */
export function targetTerm(name: string, brand: string | null): string {
  let text = stripClaims(name)
    .replace(/[®™©]/g, "")
    .replace(/\([^)]*\)/g, " ")
    // Sizes and counts: "400 g", "1.89 L", "12 Count", "6 x 355 mL", "~319 g".
    .replace(/~?\b\d+(\.\d+)?\s*(x\s*\d+(\.\d+)?\s*)?(g|kg|ml|l|lb|lbs|oz|ct|count|pack|pk|ea|slices)\b\.?/gi, " ")
    .replace(/[,;:|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const b = brand?.replace(/[®™©]/g, "").trim();
  if (b && !text.toLowerCase().startsWith(b.toLowerCase())) text = `${b} ${text}`;
  return text.split(" ").slice(0, WORDS).join(" ");
}

/**
 * Search terms for the priced products at this chain's store that the
 * weekly runs have stopped seeing. Read once per run, inside a step.
 */
export async function targetedTerms(chain: string, now: Date = new Date()): Promise<string[]> {
  const rows = await prisma.storeProduct.findMany({
    where: {
      isActive: true,
      currentPrice: { not: null },
      lastScrapedAt: { lt: new Date(now.getTime() - TARGET_AFTER_DAYS * DAY_MS) },
      store: { chain, isActive: true },
      product: { isActive: true },
    },
    select: { product: { select: { name: true, brand: true } } },
    orderBy: { lastScrapedAt: "desc" },
  });

  const terms: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const term = targetTerm(r.product.name, r.product.brand);
    const key = term.toLowerCase();
    if (term.split(" ").length < 2 || seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length >= MAX_TARGETED) break;
  }
  return terms;
}
