import { prisma } from "@/lib/prisma";

/**
 * What is worth capturing next, and where.
 *
 * Coverage is bounded by the catalogue, not by how fast anyone can type: a
 * capture only resolves against a product Panion already holds. So the queue is
 * ranked by **products this store is missing a price for**, and a category
 * whose products are all Loblaw private label is dropped rather than shown as
 * an opportunity — No Name cannot exist at Sobeys.
 *
 * **Search terms are derived from the missing products themselves**, never from
 * the harvest term list that built the catalogue. Those two diverge badly: the
 * harvest searched ten personal-care terms but kept only the best-scoring
 * comparable groups, which left a catalogue of 27 shampoos and 3 body washes.
 * Offering the harvest's "body wash" and "lotion" then sent a capture session
 * at a Walmart aisle with nothing to match — 48 products captured, 0 resolved.
 * A product's `subcategory` is its equivalence group, deliberately brand- and
 * size-agnostic ("moisturizing-shampoo"), which makes it exactly the right
 * search phrase.
 *
 * **Stale prices count as work too.** A price older than STALE_AFTER_DAYS is
 * one the app already labels as aging, and a worklist of only missing prices
 * would never send anyone back to refresh them: in December 2026 all 269
 * Walmart prices were from August and the worklist offered none of them.
 */

/** Same line as the app's freshness label, which turns amber after 7 days. */
export const STALE_AFTER_DAYS = 7;

/** Brands sold only by Loblaw banners, so unreachable at another chain. */
const LOBLAW_ONLY = [
  "no name",
  "president's choice",
  "pc ",
  "farmer's market",
  "blue menu",
];

export function isLoblawOnly(brand: string | null): boolean {
  if (!brand) return false;
  const b = brand.toLowerCase();
  return LOBLAW_ONLY.some((x) => b.startsWith(x.trim()));
}

/** Loblaw banners, where private label is reachable after all. */
const LOBLAW_CHAINS = new Set(["dominion", "no frills", "superstore", "loblaws"]);

/**
 * The search phrase for an equivalence group.
 *
 * A group id is already brand- and size-agnostic ("moisturizing-shampoo"), so
 * it only needs its separators turned back into spaces to read as something a
 * shopper would type.
 */
export function searchTermFor(
  subcategory: string | null,
  category: string | null,
): string {
  const raw = subcategory ?? category ?? "other";
  return raw.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

/** One equivalence group with work in it — the unit of a capture run. */
export type WorklistGroup = {
  /** The search phrase, e.g. "moisturizing shampoo". */
  term: string;
  missing: number;
  /** Priced here, but not refreshed in STALE_AFTER_DAYS. */
  stale: number;
  /** A couple of real product names, so the user knows what to look for. */
  examples: string[];
};

export type WorklistRow = {
  category: string;
  /** Products this store could carry but has no price for. */
  missing: number;
  /** Products this store already has a price for. */
  covered: number;
  /** Of those, how many are older than STALE_AFTER_DAYS. */
  stale: number;
  /** Groups to search, richest first. */
  groups: WorklistGroup[];
};

export type Worklist = {
  storeId: string;
  storeName: string;
  chain: string;
  rows: WorklistRow[];
  totalMissing: number;
  totalStale: number;
};

/**
 * Build the capture queue for one store, richest opportunity first.
 */
export async function buildWorklist(
  storeId: string,
  opts: { now?: Date } = {},
): Promise<Worklist | null> {
  const staleBefore = new Date(
    (opts.now ?? new Date()).getTime() - STALE_AFTER_DAYS * 86_400_000,
  );
  const store = await prisma.store.findUnique({
    where: { id: storeId },
    select: { id: true, name: true, chain: true },
  });
  if (!store) return null;

  const isLoblawBanner = LOBLAW_CHAINS.has(store.chain.toLowerCase());

  const products = await prisma.product.findMany({
    where: { isActive: true },
    select: {
      name: true,
      category: true,
      subcategory: true,
      brand: true,
      storeProducts: {
        where: { storeId, isActive: true, currentPrice: { not: null } },
        select: { id: true, lastScrapedAt: true },
      },
    },
  });

  type Acc = {
    missing: number;
    covered: number;
    stale: number;
    groups: Map<string, { missing: number; stale: number; examples: string[] }>;
  };
  const byCategory = new Map<string, Acc>();

  for (const p of products) {
    // A private-label product is only addressable inside its own banner.
    if (!isLoblawBanner && isLoblawOnly(p.brand)) continue;
    // `category` is nullable; an unclassified product still belongs somewhere
    // rather than being silently dropped.
    const category = p.category ?? "other";
    const acc = byCategory.get(category) ?? {
      missing: 0,
      covered: 0,
      stale: 0,
      groups: new Map(),
    };

    const sp = p.storeProducts[0];
    const isStale = Boolean(sp) && (!sp.lastScrapedAt || sp.lastScrapedAt < staleBefore);
    if (sp) acc.covered += 1;

    if (!sp || isStale) {
      // Group by equivalence group; fall back to the category itself when a
      // product was never classified.
      const term = searchTermFor(p.subcategory, category);
      const g = acc.groups.get(term) ?? { missing: 0, stale: 0, examples: [] };
      if (sp) {
        acc.stale += 1;
        g.stale += 1;
      } else {
        acc.missing += 1;
        g.missing += 1;
      }
      if (g.examples.length < 2) g.examples.push(p.name);
      acc.groups.set(term, g);
    }

    byCategory.set(category, acc);
  }

  const rows: WorklistRow[] = [...byCategory.entries()]
    .map(([category, a]) => ({
      category,
      missing: a.missing,
      covered: a.covered,
      stale: a.stale,
      groups: [...a.groups.entries()]
        .map(([term, g]) => ({ term, missing: g.missing, stale: g.stale, examples: g.examples }))
        .sort((x, y) => y.missing + y.stale - (x.missing + x.stale)),
    }))
    .filter((r) => r.missing + r.stale > 0)
    .sort((a, b) => b.missing + b.stale - (a.missing + a.stale));

  return {
    storeId: store.id,
    storeName: store.name,
    chain: store.chain,
    rows,
    totalMissing: rows.reduce((a, r) => a + r.missing, 0),
    totalStale: rows.reduce((a, r) => a + r.stale, 0),
  };
}

/** One search on the retailer's site, as the review page and extension show it. */
export type WorklistLink = {
  term: string;
  missing: number;
  stale: number;
  examples: string[];
  url: string;
};

/**
 * The worklist as the review page shows it: the busiest categories, each with
 * its searches. Shared by the page and `/api/capture/worklist` so the two
 * cannot drift.
 */
export function worklistView(w: Worklist, maxRows = 8, maxLinks = 16) {
  return w.rows.slice(0, maxRows).map((r) => ({
    category: r.category,
    missing: r.missing,
    stale: r.stale,
    covered: r.covered,
    links: linksFor(w.chain, r.groups).slice(0, maxLinks),
  }));
}

/**
 * Every search worth running at this store, busiest first, one entry per
 * term — what the extension's "Next search" walks through. A term that turns
 * up in two categories is merged rather than searched twice.
 */
export function searchQueue(w: Worklist): WorklistLink[] {
  const byTerm = new Map<string, WorklistGroup>();
  for (const r of w.rows) {
    for (const g of r.groups) {
      const prev = byTerm.get(g.term);
      byTerm.set(
        g.term,
        prev
          ? {
              term: g.term,
              missing: prev.missing + g.missing,
              stale: prev.stale + g.stale,
              examples: [...prev.examples, ...g.examples].slice(0, 2),
            }
          : g,
      );
    }
  }
  return linksFor(w.chain, [...byTerm.values()]).sort(
    (a, b) => b.missing + b.stale - (a.missing + a.stale) || a.term.localeCompare(b.term),
  );
}

function linksFor(chain: string, groups: WorklistGroup[]): WorklistLink[] {
  return groups
    .map((g) => ({ ...g, url: searchUrlFor(chain, g.term) }))
    .filter((l): l is WorklistLink => l.url !== null);
}

/**
 * A search URL for a term at a store's own site.
 *
 * The link only navigates the person's browser to a page they could have typed
 * themselves — it fetches nothing, and the capture still comes from what their
 * screen renders.
 */
export function searchUrlFor(chain: string, term: string): string | null {
  const q = encodeURIComponent(term);
  switch (chain.toLowerCase()) {
    case "walmart":
      return `https://www.walmart.ca/en/search?q=${q}`;
    case "sobeys":
      return `https://voila.ca/search?q=${q}`;
    case "dominion":
      return `https://www.newfoundlandgrocerystores.ca/search?search-bar=${q}`;
    case "no frills":
      return `https://www.nofrills.ca/search?search-bar=${q}`;
    default:
      return null;
  }
}
