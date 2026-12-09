/**
 * The weekly runs' broad terms rank some products out of sight forever; the
 * targeted pass searches those by name (2026-12-09: 81 Dominion and 117
 * Sobeys prices over 30 days old).
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { MAX_TARGETED, targetTerm, targetedTerms } from "@/lib/pricing/targeted-refresh";

describe("targetTerm", () => {
  it("drops sizes, counts, claims and symbols, and keeps identity", () => {
    expect(targetTerm("Country Harvest 14 Grain Bread", "Country Harvest")).toBe(
      "Country Harvest 14 Grain Bread",
    );
    expect(targetTerm("Block Cheese Old Cheddar 400 g", "Compliments")).toBe(
      "Compliments Block Cheese Old Cheddar",
    );
    expect(
      targetTerm("Wonder 100% Whole Wheat Bread, No Artificial Flavours or Colours, 570 g", "Wonder"),
    ).toBe("Wonder 100% Whole Wheat Bread");
    expect(targetTerm("Silk Almond Milk Alternative, Unsweetened 1.89 L", "Silk")).toBe(
      "Silk Almond Milk Alternative Unsweetened",
    );
    expect(targetTerm("Burnbrae Farms Eggs2go!® 6 Count (Hard Boiled)", null)).toBe(
      "Burnbrae Farms Eggs2go!",
    );
  });

  it("keeps a percentage and does not repeat a leading brand", () => {
    expect(targetTerm("Scotsburn 2% Partly Skimmed Milk 2 L", "Scotsburn")).toBe(
      "Scotsburn 2% Partly Skimmed Milk",
    );
  });

  it("caps a long name at eight words", () => {
    const t = targetTerm(
      "Herbal Essences Argan Oil Paraben Free Shampoo Hair Repair with Certified Camellia Oil",
      "Herbal Essences",
    );
    expect(t.split(" ")).toHaveLength(8);
  });
});

const STORE = "test_store_targeted";
const CHAIN = "targetmart";
const DAY = 86_400_000;

async function cleanup() {
  await prisma.storeProduct.deleteMany({ where: { storeId: STORE } });
  await prisma.product.deleteMany({ where: { id: { startsWith: "test_tgt_" } } });
}

beforeEach(async () => {
  await prisma.store.upsert({
    where: { id: STORE },
    update: { isActive: true },
    create: { id: STORE, chain: CHAIN, name: "Targetmart" },
  });
  await cleanup();
});

afterAll(async () => {
  await cleanup();
  await prisma.store.deleteMany({ where: { id: STORE } });
});

async function priced(id: string, name: string, daysAgo: number, extra: { productActive?: boolean; rowActive?: boolean } = {}) {
  await prisma.product.create({
    data: { id, name, brand: "Zed", isActive: extra.productActive ?? true },
  });
  await prisma.storeProduct.create({
    data: {
      storeId: STORE,
      productId: id,
      currentPrice: 4,
      isActive: extra.rowActive ?? true,
      lastScrapedAt: new Date(Date.now() - daysAgo * DAY),
    },
  });
}

describe("targetedTerms", () => {
  it("picks only priced, active products the runs stopped seeing, most recent first", async () => {
    await priced("test_tgt_fresh", "Zed Fresh Loaf", 3);
    await priced("test_tgt_old", "Zed Old Loaf", 90);
    await priced("test_tgt_missed", "Zed Missed Loaf", 12);
    await priced("test_tgt_gone", "Zed Gone Loaf", 40, { productActive: false });
    await priced("test_tgt_off", "Zed Retired Row Loaf", 40, { rowActive: false });

    expect(await targetedTerms(CHAIN)).toEqual(["Zed Missed Loaf", "Zed Old Loaf"]);
  });

  it("searches a name once, however many rows share it", async () => {
    await priced("test_tgt_a", "Zed Twin Loaf 600 g", 20);
    await priced("test_tgt_b", "Zed Twin Loaf 675 g", 21);
    expect(await targetedTerms(CHAIN)).toEqual(["Zed Twin Loaf"]);
  });

  it("never asks for more than the cap", () => {
    expect(MAX_TARGETED).toBe(150);
  });
});
