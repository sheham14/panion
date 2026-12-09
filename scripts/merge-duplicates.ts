/**
 * Find duplicate catalogue products: the same item stored twice, usually once
 * from the Dominion scrape and once from a Walmart capture, which splits its
 * prices across two rows so neither shows the full comparison.
 *
 * Name-based only. Tried and dropped (2026-12-09): a looser same-brand tier
 * found 116 pairs, all variants (salted/unsalted, shampoo/conditioner), and
 * still missed Country Harvest 14 Grain, which differs by "100% Whole
 * Grains". Retailer wording drifts too far for names alone; review by eye.
 *
 * LIST ONLY. This prints candidate pairs with the evidence for and against,
 * and exits. It writes nothing. Merging is a separate, later step (CLAUDE.md
 * rule 1: never diagnose and delete in one pass).
 *
 *   npx tsx scripts/merge-duplicates.ts
 *
 * Reads production: DATABASE_URL from `.env` only, asserted to be Neon.
 */
import { config } from "dotenv";
config({ path: ".env" });
const URL_ = process.env.DATABASE_URL ?? "";
if (!/neon\.tech/.test(URL_)) {
  console.error("DATABASE_URL in .env is not a Neon host; refusing.");
  process.exit(1);
}
console.log("host:", URL_.match(/@([^/?]+)/)?.[1], "(read only)\n");

const UNIT_TOKEN = /^\d+(\.\d+)?(g|kg|ml|l|lb|lbs|oz|ct|pk|ea|x)$/;

type Row = {
  id: string;
  name: string;
  brand: string | null;
  unitSize: string | null;
  subcategory: string | null;
  createdAt: Date;
  prices: { chain: string; price: number; at: Date | null }[];
  watchers: string[];
  listItems: number;
  pantryItems: number;
  recipeItems: number;
};

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { tokenize, stripClaims, parseSize } = await import("@/lib/pricing/match");

  const products = await prisma.product.findMany({
    where: { isActive: true },
    select: {
      id: true,
      name: true,
      brand: true,
      unitSize: true,
      subcategory: true,
      createdAt: true,
      storeProducts: {
        where: { isActive: true, currentPrice: { not: null } },
        select: { currentPrice: true, lastScrapedAt: true, store: { select: { chain: true } } },
      },
      watchlists: { select: { userId: true } },
      _count: { select: { listItems: true, pantryItems: true, recipeIngredients: true } },
    },
  });

  const rows: Row[] = products.map((p) => ({
    id: p.id,
    name: p.name,
    brand: p.brand,
    unitSize: p.unitSize,
    subcategory: p.subcategory,
    createdAt: p.createdAt,
    prices: p.storeProducts.map((sp) => ({
      chain: sp.store.chain,
      price: Number(sp.currentPrice),
      at: sp.lastScrapedAt,
    })),
    watchers: p.watchlists.map((w) => w.userId),
    listItems: p._count.listItems,
    pantryItems: p._count.pantryItems,
    recipeItems: p._count.recipeIngredients,
  }));

  // Identity tokens: brand + name, marketing claims and size tokens removed.
  const tokens = new Map<string, Set<string>>();
  const brandKey = new Map<string, string>();
  for (const r of rows) {
    const t = new Set(
      tokenize(`${r.brand ?? ""} ${stripClaims(r.name)}`).filter((x) => !UNIT_TOKEN.test(x)),
    );
    tokens.set(r.id, t);
    brandKey.set(r.id, r.brand ? tokenize(r.brand).join(" ") : "");
  }

  type Size = { qty: number; unit: string; estimated: boolean } | null;
  const sizeOf = (r: Row): Size => {
    const raw = r.unitSize ?? null;
    const parsed = parseSize(raw ? raw.replace(/^~/, "") : r.name);
    return parsed ? { ...parsed, estimated: Boolean(raw?.startsWith("~")) || !raw } : null;
  };

  /** "same", "unknown" (one side has none), "close" (estimated, within 10%), "different". */
  const sizeVerdict = (a: Size, b: Size): string => {
    if (!a || !b) return "unknown";
    if (a.unit !== b.unit) return "different";
    const gap = Math.abs(a.qty - b.qty) / Math.max(a.qty, b.qty);
    if (gap <= 0.03) return "same";
    if ((a.estimated || b.estimated) && gap <= 0.1) return "close";
    return "different";
  };

  type Pair = { a: Row; b: Row; tier: "exact" | "likely"; size: string; extra: string[] };
  const pairs: Pair[] = [];
  const differentSize: Pair[] = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i];
      const b = rows[j];
      const ta = tokens.get(a.id)!;
      const tb = tokens.get(b.id)!;
      if (ta.size < 2 || tb.size < 2) continue;
      const [small, big] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
      if (![...small].every((t) => big.has(t))) continue;
      const extra = [...big].filter((t) => !small.has(t));
      let tier: Pair["tier"];
      if (extra.length === 0) tier = "exact";
      else if (
        extra.length === 1 &&
        a.subcategory !== null &&
        a.subcategory === b.subcategory &&
        // Brand must be present on both and agree; a brandless subset is noise.
        brandKey.get(a.id) !== "" &&
        brandKey.get(a.id) === brandKey.get(b.id)
      )
        tier = "likely";
      else continue;
      const size = sizeVerdict(sizeOf(a), sizeOf(b));
      const pair = { a, b, tier, size, extra };
      if (size === "different") differentSize.push(pair);
      else pairs.push(pair);
    }
  }

  // Survivor: more store prices, then a real size, then the older row.
  const score = (r: Row) => [
    r.prices.length,
    r.unitSize && !r.unitSize.startsWith("~") ? 1 : 0,
    -r.createdAt.getTime(),
  ];
  const better = (x: Row, y: Row) => {
    const sx = score(x);
    const sy = score(y);
    for (let k = 0; k < sx.length; k++) if (sx[k] !== sy[k]) return sx[k] > sy[k];
    return true;
  };

  const fmt = (r: Row) => {
    const prices = r.prices.length
      ? r.prices.map((p) => `${p.chain} $${p.price.toFixed(2)}`).join(", ")
      : "no prices";
    const refs = [
      r.watchers.length && `${r.watchers.length} watching`,
      r.listItems && `${r.listItems} list`,
      r.pantryItems && `${r.pantryItems} pantry`,
      r.recipeItems && `${r.recipeItems} recipe`,
    ]
      .filter(Boolean)
      .join(", ");
    return (
      `${r.name}  [${r.brand ?? "no brand"} · ${r.unitSize ?? "no size"} · ${r.subcategory ?? "ungrouped"}]` +
      `\n        ${prices}${refs ? ` · ${refs}` : ""}  (${r.id}, added ${r.createdAt.toISOString().slice(0, 10)})`
    );
  };

  const order = { exact: 0, likely: 1 };
  pairs.sort((x, y) => order[x.tier] - order[y.tier] || x.a.name.localeCompare(y.a.name));

  console.log(`${pairs.length} candidate pairs (${rows.length} active products)\n`);
  pairs.forEach((p, n) => {
    const keep = better(p.a, p.b) ? p.a : p.b;
    const drop = keep === p.a ? p.b : p.a;
    const warnings: string[] = [];
    const keepChains = new Set(keep.prices.map((x) => x.chain));
    const clash = drop.prices.filter((x) => keepChains.has(x.chain));
    for (const c of clash) {
      const k = keep.prices.find((x) => x.chain === c.chain)!;
      warnings.push(`both priced at ${c.chain} ($${k.price.toFixed(2)} vs $${c.price.toFixed(2)})`);
    }
    const shared = drop.watchers.filter((u) => keep.watchers.includes(u)).length;
    if (shared) warnings.push(`${shared} user(s) watch both`);
    if (keep.subcategory !== drop.subcategory)
      warnings.push(`groups differ: ${keep.subcategory} vs ${drop.subcategory}`);
    const all = [...keep.prices, ...drop.prices].map((x) => x.price);
    if (all.length >= 2 && Math.max(...all) / Math.min(...all) >= 1.4)
      warnings.push(`prices differ ${Math.round((Math.max(...all) / Math.min(...all) - 1) * 100)}%`);

    console.log(
      `#${n + 1} ${p.tier.toUpperCase()}${p.extra.length ? ` (only one says: ${p.extra.join(" ")})` : ""} · size ${p.size}`,
    );
    console.log(`  keep  ${fmt(keep)}`);
    console.log(`  merge ${fmt(drop)}`);
    for (const w of warnings) console.log(`  ! ${w}`);
    console.log("");
  });

  console.log(`--- ${differentSize.length} same-name pairs with different sizes (not duplicates, not merged):`);
  for (const p of differentSize) {
    console.log(`  ${p.a.name} · ${p.a.unitSize ?? "?"}  |  ${p.b.name} · ${p.b.unitSize ?? "?"}`);
  }

  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
