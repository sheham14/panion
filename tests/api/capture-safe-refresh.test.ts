/**
 * Safe refreshes: a capture row whose retailer id already sits on exactly one
 * product this store prices, with a price move of 50% or less, can be applied
 * without review. Everything else keeps going through review.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { resolveAndIngest, isSafeChange } from "@/lib/admin/ingest-items";

const STORE = "test_store_safe_wm";
const MILK = "test_safe_milk";
const CHOC = "test_safe_choc";
const VAN = "test_safe_vanilla";
const ORIG = "test_safe_original";

async function seed() {
  await prisma.store.upsert({
    where: { id: STORE },
    update: {},
    create: { id: STORE, chain: "Safemart", name: "Safemart" },
  });
  const products = [
    { id: MILK, name: "Zyx Dairies Partly Skimmed 2% Milk", unitSize: "2 L" },
    { id: CHOC, name: "Zyx Dairies Chocolate Milk", unitSize: "2 L" },
    { id: VAN, name: "Qwv Unsweetened Vanilla Almond Beverage", unitSize: "1.89 L" },
    { id: ORIG, name: "Qwv Original Unsweetened Almond Beverage", unitSize: "1.89 L" },
  ];
  for (const p of products) {
    await prisma.product.upsert({
      where: { id: p.id },
      update: { isActive: true, name: p.name },
      create: { ...p, isActive: true },
    });
  }
  const rows = [
    // Stored the old way, behind a PRD prefix.
    { productId: MILK, storeSku: "PRD6000189665862", price: 5.0 },
    { productId: CHOC, storeSku: "6000189665889", price: 6.0 },
    // One retailer id on two products: a known bad link.
    { productId: VAN, storeSku: "PRD10184875", price: 4.48 },
    { productId: ORIG, storeSku: "PRD10184875", price: 4.48 },
  ];
  await prisma.priceHistory.deleteMany({ where: { storeProduct: { storeId: STORE } } });
  await prisma.storeProduct.deleteMany({ where: { storeId: STORE } });
  for (const r of rows) {
    await prisma.storeProduct.create({
      data: {
        storeId: STORE,
        productId: r.productId,
        storeSku: r.storeSku,
        currentPrice: r.price,
        isActive: true,
        lastScrapedAt: new Date("2026-08-26T00:00:00Z"),
      },
    });
  }
}

const base = {
  storeId: STORE,
  submittedBy: null as unknown as string,
  verify: false,
  createUnmatched: false,
};

function run(
  items: { name: string; price: number; storeSku: string }[],
  extra: Partial<Parameters<typeof resolveAndIngest>[0]> = {},
) {
  const now = new Date();
  return resolveAndIngest({ ...base, items, observedAt: now, now, dryRun: true, ...extra });
}

beforeEach(seed);

describe("isSafeChange", () => {
  it("allows up to a 50% move either way, and needs a held price", () => {
    expect(isSafeChange(5.08, 5.0)).toBe(true);
    expect(isSafeChange(7.5, 5.0)).toBe(true);
    expect(isSafeChange(2.5, 5.0)).toBe(true);
    expect(isSafeChange(7.51, 5.0)).toBe(false);
    expect(isSafeChange(2.49, 5.0)).toBe(false);
    expect(isSafeChange(5, null)).toBe(false);
  });
});

describe("resolveAndIngest by retailer id", () => {
  it("matches a PRD-stored row by its bare link id, as a safe refresh", async () => {
    const r = await run([{ name: "Totally different words", price: 5.08, storeSku: "6000189665862" }]);
    expect(r.preview).toHaveLength(1);
    expect(r.preview[0]).toMatchObject({ productId: MILK, via: "store_sku", safeRefresh: true });
  });

  it("a big price move is matched by id but is not safe", async () => {
    const r = await run([{ name: "x", price: 9.99, storeSku: "6000189665889" }]);
    expect(r.preview[0]).toMatchObject({ productId: CHOC, via: "store_sku" });
    expect(r.preview[0].safeRefresh).toBeUndefined();
  });

  it("an id on two products is not trusted; it falls back to name matching", async () => {
    const r = await run([{ name: "Unrelated Thing 500 g", price: 4.48, storeSku: "10184875" }]);
    expect(r.preview.find((p) => p.via === "store_sku")).toBeUndefined();
  });

  it("onlySafeRefreshes writes the safe rows and nothing else", async () => {
    const items = [
      { name: "a", price: 5.08, storeSku: "6000189665862" }, // safe
      { name: "b", price: 9.99, storeSku: "6000189665889" }, // id match, too big
    ];
    const r = await run(items, { dryRun: false, onlySafeRefreshes: true });
    expect(r.accepted).toBe(1);

    const milk = await prisma.storeProduct.findUnique({
      where: { storeId_productId: { storeId: STORE, productId: MILK } },
    });
    const choc = await prisma.storeProduct.findUnique({
      where: { storeId_productId: { storeId: STORE, productId: CHOC } },
    });
    expect(Number(milk?.currentPrice)).toBe(5.08);
    // Re-keyed to the stable id on write.
    expect(milk?.storeSku).toBe("6000189665862");
    expect(Number(choc?.currentPrice)).toBe(6.0);
  });

  it("a safe refresh already applied from this capture is not written twice", async () => {
    const appliedSince = new Date(Date.now() - 1000);
    const items = [{ name: "a", price: 5.08, storeSku: "6000189665862" }];
    await run(items, { dryRun: false, onlySafeRefreshes: true, appliedSince });

    const again = await run(items, { appliedSince });
    expect(again.preview[0]).toMatchObject({ safeRefresh: true, alreadyApplied: true });

    const full = await run(items, { dryRun: false, appliedSince });
    expect(full.accepted).toBe(0);
    const history = await prisma.priceHistory.count({
      where: { storeProduct: { storeId: STORE, productId: MILK } },
    });
    expect(history).toBe(1);
  });
});
