/**
 * The worklist counts old prices as work, not only missing ones. In December
 * 2026 every Walmart price was from August and the worklist offered nothing.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { buildWorklist, STALE_AFTER_DAYS } from "@/lib/capture/worklist";

const STORE = "test_store_worklist_stale";
const NOW = new Date("2026-12-06T12:00:00Z");
const DAY = 86_400_000;

const products = [
  { id: "test_wl_fresh", subcategory: "wlzq-fresh-group", scraped: new Date(NOW.getTime() - 2 * DAY) },
  { id: "test_wl_old", subcategory: "wlzq-old-group", scraped: new Date(NOW.getTime() - (STALE_AFTER_DAYS + 1) * DAY) },
  { id: "test_wl_never", subcategory: "wlzq-old-group", scraped: null },
  { id: "test_wl_missing", subcategory: "wlzq-missing-group", scraped: undefined },
];

beforeEach(async () => {
  await prisma.store.upsert({
    where: { id: STORE },
    update: {},
    create: { id: STORE, chain: "Walmart", name: "Worklist Stale Test" },
  });
  await prisma.priceHistory.deleteMany({ where: { storeProduct: { storeId: STORE } } });
  await prisma.storeProduct.deleteMany({ where: { storeId: STORE } });
  for (const p of products) {
    await prisma.product.upsert({
      where: { id: p.id },
      update: { isActive: true, category: "snacks_candy", subcategory: p.subcategory },
      create: { id: p.id, name: `Wlzq ${p.id}`, category: "snacks_candy", subcategory: p.subcategory, isActive: true },
    });
    if (p.scraped !== undefined) {
      await prisma.storeProduct.create({
        data: { storeId: STORE, productId: p.id, currentPrice: 3.0, isActive: true, lastScrapedAt: p.scraped },
      });
    }
  }
});

describe("buildWorklist staleness", () => {
  it("counts prices older than STALE_AFTER_DAYS, or never dated, as stale", async () => {
    const w = await buildWorklist(STORE, { now: NOW });
    // Only this store's rows can be stale; other test products are merely missing.
    expect(w?.totalStale).toBe(2);
    const row = w?.rows.find((r) => r.category === "snacks_candy");
    expect(row).toMatchObject({ covered: 3, stale: 2 });
    const terms = Object.fromEntries(row!.groups.map((g) => [g.term, g]));
    expect(terms["wlzq old group"]).toMatchObject({ missing: 0, stale: 2 });
    expect(terms["wlzq missing group"]).toMatchObject({ missing: 1, stale: 0 });
    // A fresh price is not work.
    expect(terms["wlzq fresh group"]).toBeUndefined();
  });
});
