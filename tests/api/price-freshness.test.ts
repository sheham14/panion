/**
 * A price older than PRICE_FRESH_DAYS is kept and shown but never compared
 * (pricing/freshness.ts). On 2026-12-09, 391 of ~1,130 prices were months
 * old and still ranked as today's.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { ingestObservations } from "@/lib/pricing/ingest";
import {
  PRICE_FRESH_DAYS,
  currentPriceWhere,
  freshSince,
  isFreshPrice,
} from "@/lib/pricing/freshness";

const DAY = 86_400_000;
const NOW = new Date("2026-12-09T12:00:00Z");

describe("isFreshPrice", () => {
  it("counts a price seen within the window, and not one older", () => {
    expect(PRICE_FRESH_DAYS).toBe(30);
    expect(isFreshPrice(NOW, NOW)).toBe(true);
    expect(isFreshPrice(new Date(NOW.getTime() - 30 * DAY), NOW)).toBe(true);
    expect(isFreshPrice(new Date(NOW.getTime() - 30 * DAY - 1), NOW)).toBe(false);
    expect(isFreshPrice("2026-08-17T00:00:00Z", NOW)).toBe(false);
  });

  it("does not count a price with no date", () => {
    expect(isFreshPrice(null, NOW)).toBe(false);
    expect(isFreshPrice(undefined, NOW)).toBe(false);
    expect(isFreshPrice("not a date", NOW)).toBe(false);
  });

  it("filters on the same cutoff it checks", () => {
    expect(currentPriceWhere(NOW).lastScrapedAt.gte.getTime()).toBe(freshSince(NOW).getTime());
  });
});

const STORE = "test_store_freshness";
const PRODUCT = "test_product_freshness";

beforeEach(async () => {
  await prisma.store.upsert({
    where: { id: STORE },
    update: {},
    create: { id: STORE, chain: "Freshmart", name: "Freshmart" },
  });
  await prisma.product.upsert({
    where: { id: PRODUCT },
    update: {},
    create: { id: PRODUCT, name: "Freshness Test Loaf", isActive: true },
  });
  await prisma.priceHistory.deleteMany({ where: { storeProduct: { storeId: STORE } } });
  await prisma.storeProduct.deleteMany({ where: { storeId: STORE } });
});

afterAll(async () => {
  await prisma.priceHistory.deleteMany({ where: { storeProduct: { storeId: STORE } } });
  await prisma.storeProduct.deleteMany({ where: { storeId: STORE } });
  await prisma.product.deleteMany({ where: { id: PRODUCT } });
});

describe("the price date only moves forward", () => {
  it("a back-filled older observation does not make a current price look old", async () => {
    const seen = new Date();
    await prisma.storeProduct.create({
      data: { storeId: STORE, productId: PRODUCT, currentPrice: 3.5, lastScrapedAt: seen, isActive: true },
    });
    await ingestObservations(
      [
        {
          storeId: STORE,
          productId: PRODUCT,
          price: 3.25,
          source: "manual",
          observedAt: new Date(seen.getTime() - 60 * DAY),
        },
      ],
      { now: new Date() },
    );
    const sp = await prisma.storeProduct.findFirstOrThrow({ where: { storeId: STORE } });
    expect(sp.lastScrapedAt?.getTime()).toBe(seen.getTime());
    expect(Number(sp.currentPrice)).toBe(3.5);
  });

  it("a newer observation refreshes the date, so an old price counts again", async () => {
    await prisma.storeProduct.create({
      data: {
        storeId: STORE,
        productId: PRODUCT,
        currentPrice: 3.5,
        lastScrapedAt: new Date(Date.now() - 90 * DAY),
        isActive: true,
      },
    });
    expect(await prisma.storeProduct.count({ where: { storeId: STORE, ...currentPriceWhere() } })).toBe(0);

    const now = new Date();
    await ingestObservations(
      [{ storeId: STORE, productId: PRODUCT, price: 3.75, source: "manual", observedAt: now }],
      { now },
    );
    expect(await prisma.storeProduct.count({ where: { storeId: STORE, ...currentPriceWhere() } })).toBe(1);
  });
});
