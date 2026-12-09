/**
 * The reviewer's per-product decisions on new products from a capture: leave
 * one out, fix its name, brand, size or group. What is written is what the
 * review page showed, never a second model guess (2026-12-09: the dry run said
 * `fresh-banana`, production got `bananas`; a Portofino artisan loaf went to
 * `garlic-bread` on a run no one saw).
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { resolveAndIngest } from "@/lib/admin/ingest-items";
import { displayNameFor } from "@/lib/capture/parse-capture";

const STORE = "test_store_creation_edits";
// Names no catalogue row shares, so every item is a creation.
const NAMES = [
  "Qqzx Peasant Artisan Loaf",
  "Qqzx Roasted Garlic Pepper Artisan Loaf",
  "Qqzx Gluten Free Soft White Loaf",
];

async function cleanup() {
  const products = await prisma.product.findMany({
    where: { name: { startsWith: "Qqzx" } },
    select: { id: true },
  });
  const ids = products.map((p) => p.id);
  await prisma.priceHistory.deleteMany({ where: { storeProduct: { storeId: STORE } } });
  await prisma.storeProduct.deleteMany({ where: { storeId: STORE } });
  await prisma.product.deleteMany({ where: { id: { in: ids } } });
}

beforeEach(async () => {
  await prisma.store.upsert({
    where: { id: STORE },
    update: {},
    create: { id: STORE, chain: "Qqzxmart", name: "Qqzxmart" },
  });
  await cleanup();
});

afterAll(cleanup);

const items = NAMES.map((name, i) => ({
  name,
  price: 5 + i,
  create: { displayName: name, brand: null, size: null, imageUrl: null },
}));

function run(extra: Partial<Parameters<typeof resolveAndIngest>[0]>) {
  const now = new Date();
  return resolveAndIngest({
    storeId: STORE,
    items,
    submittedBy: null as unknown as string,
    observedAt: now,
    now,
    dryRun: false,
    verify: false,
    createUnmatched: true,
    ...extra,
  });
}

describe("creation edits", () => {
  it("writes exactly the reviewed name, brand, size and group, and leaves skipped ones out", async () => {
    // Every group is given, so the model is never asked: a call would need an
    // API key the test run does not have.
    const r = await run({
      creationEdits: [
        { index: 0, name: "Qqzx Peasant Artisan Loaf, 680 g", brand: "Qqzx", size: "680 g", group: "artisan-bread" },
        { index: 1, skip: true },
        { index: 2, group: "gluten-free-bread" },
      ],
    });
    expect(r.created).toBe(2);

    const made = await prisma.product.findMany({
      where: { name: { startsWith: "Qqzx" } },
      select: { name: true, brand: true, unitSize: true, unitQuantity: true, subcategory: true },
      orderBy: { name: "asc" },
    });
    expect(Number(made[1]?.unitQuantity)).toBe(680);
    expect(made).toEqual([
      expect.objectContaining({ name: "Qqzx Gluten Free Soft White Loaf", brand: null, subcategory: "gluten-free-bread" }),
      expect.objectContaining({
        name: "Qqzx Peasant Artisan Loaf, 680 g",
        brand: "Qqzx",
        unitSize: "680 g",
        unitQuantity: expect.anything(),
        subcategory: "artisan-bread",
      }),
    ]);
    // The skipped one is neither created nor priced.
    expect(await prisma.storeProduct.count({ where: { storeId: STORE } })).toBe(2);
  });

  it("an explicit empty group stays ungrouped instead of being classified", async () => {
    const r = await run({
      creationEdits: [
        { index: 0, group: null },
        { index: 1, skip: true },
        { index: 2, skip: true },
      ],
    });
    expect(r.created).toBe(1);
    expect(r.creations[0]).toMatchObject({ name: NAMES[0], group: null });
  });

  it("a reviewed group still keeps a gluten-free loaf out of the ordinary one", async () => {
    const r = await run({
      creationEdits: [
        { index: 0, skip: true },
        { index: 1, skip: true },
        { index: 2, group: "white-bread" },
      ],
    });
    expect(r.creations[0].group).toBe("gluten-free-white-bread");
  });

  it("a dry run reports the groups the catalogue already uses", async () => {
    await prisma.product.create({
      data: { name: "Qqzx Existing Loaf", subcategory: "qqzx-loaf", isActive: true },
    });
    const r = await run({
      dryRun: true,
      creationEdits: [0, 1, 2].map((index) => ({ index, group: "artisan-bread" })),
    });
    expect(r.groups).toContain("qqzx-loaf");
  });
});

describe("displayNameFor", () => {
  it("does not repeat a brand the title already starts with", () => {
    // Walmart's data path: brand field plus a title that begins with it.
    expect(displayNameFor("Dempster’s", "Dempster’s® 100% Whole Wheat Bread, 675 g")).toBe(
      "Dempster’s® 100% Whole Wheat Bread, 675 g",
    );
    expect(displayNameFor("Dempster's", "Dempster’s White Bread")).toBe("Dempster’s White Bread");
  });

  it("prefixes the brand when the title lacks it, and only on a word boundary", () => {
    expect(displayNameFor("Wonder", "White Sliced Bread")).toBe("Wonder White Sliced Bread");
    expect(displayNameFor("Won", "Wonder Bread")).toBe("Won Wonder Bread");
    expect(displayNameFor(null, "  Bananas  ")).toBe("Bananas");
  });
});
