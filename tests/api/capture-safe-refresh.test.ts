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
const BREAD = "test_safe_bread";
const GV1 = "test_safe_gv_a";
const GV2 = "test_safe_gv_b";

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
    { id: BREAD, name: "Zyx Classico Thick Sliced Bread", unitSize: "675 g" },
    { id: GV1, name: "Zyx Bakery Loaf A", unitSize: "600 g" },
    { id: GV2, name: "Zyx Bakery Loaf B", unitSize: "600 g" },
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
    // Stored as the lower id of Walmart's adjacent pair.
    { productId: BREAD, storeSku: "6000198179601", price: 4.14 },
    // Two products either side of one id: a neighbour is ambiguous.
    { productId: GV1, storeSku: "6000300000001", price: 3.0 },
    { productId: GV2, storeSku: "6000300000003", price: 3.0 },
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

  it("matches the page's id one above the stored id, and re-keys it on write", async () => {
    const items = [{ name: "Zyx Classico Thick Sliced Bread, 675 g", price: 2.98, storeSku: "6000198179602" }];
    const r = await run(items);
    expect(r.preview[0]).toMatchObject({ productId: BREAD, via: "store_sku", safeRefresh: true });

    await run(items, { dryRun: false, onlySafeRefreshes: true });
    const row = await prisma.storeProduct.findUnique({
      where: { storeId_productId: { storeId: STORE, productId: BREAD } },
    });
    expect(row?.storeSku).toBe("6000198179602");
  });

  it("an exact id beats a neighbour, and two neighbours mean no id match", async () => {
    // 6000189665889 is CHOC exactly; 6000189665890 does not exist.
    const exact = await run([{ name: "x", price: 6.1, storeSku: "6000189665889" }]);
    expect(exact.preview[0]).toMatchObject({ productId: CHOC, via: "store_sku" });

    const between = await run([{ name: "Unrelated words", price: 3.0, storeSku: "6000300000002" }]);
    expect(between.preview.find((p) => p.via === "store_sku")).toBeUndefined();
  });

  it("a neighbour id counts only when the name agrees, size included", async () => {
    // 2026-12-09: Dempster's 100% Whole Wheat 675 g (…7447) sat one above the
    // 570 g loaf (…7446). Different size, so not that product.
    const otherSize = await run([
      { name: "Zyx Classico Thick Sliced Bread, 570 g", price: 4.1, storeSku: "6000198179602" },
    ]);
    expect(otherSize.preview.find((p) => p.via === "store_sku")).toBeUndefined();

    const otherName = await run([{ name: "Unrelated words", price: 4.1, storeSku: "6000198179602" }]);
    expect(otherName.preview.find((p) => p.via === "store_sku")).toBeUndefined();

    // An exact id needs no name: the retailer says it is that listing.
    const exact = await run([{ name: "Unrelated words", price: 4.1, storeSku: "6000198179601" }]);
    expect(exact.preview[0]).toMatchObject({ productId: BREAD, via: "store_sku" });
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

  it("an already-applied row is never created as a new product", async () => {
    // The review page keeps applied rows unticked so they aren't written
    // twice; with "add new products" ticked they used to come back as
    // duplicates of the live product (cream cheese capture, 2026-12-09).
    const appliedSince = new Date(Date.now() - 1000);
    const items = [
      {
        name: "Zyx Dairies Partly Skimmed 2% Milk 2 L",
        price: 5.08,
        storeSku: "6000189665862",
        create: { displayName: "Zyx Dairies Partly Skimmed 2% Milk", brand: null, size: "2 L", imageUrl: null },
      },
    ];
    await run(items, { dryRun: false, onlySafeRefreshes: true, appliedSince });
    const before = await prisma.product.count();
    const full = await run(items, {
      dryRun: false,
      appliedSince,
      createUnmatched: true,
      skipIndexes: [0],
    });
    expect(full.created).toBe(0);
    expect(await prisma.product.count()).toBe(before);
  });
});
