/**
 * The worklist counts old prices as work, not only missing ones. In December
 * 2026 every Walmart price was from August and the worklist offered nothing.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { setMockSession } from "../setup";
import { buildWorklist, STALE_AFTER_DAYS } from "@/lib/capture/worklist";
import { GET as getWorklist } from "@/../src/app/api/capture/worklist/route";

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

describe("GET /api/capture/worklist by source, for the capture extension", () => {
  const call = (qs: string) =>
    getWorklist(new NextRequest(`http://localhost/api/capture/worklist?${qs}`));

  async function signIn(role: "consumer" | "moderator") {
    const user = await prisma.user.create({
      data: {
        email: `wl-${role}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`,
        role,
      },
    });
    setMockSession({ user: { id: user.id } });
  }

  it("needs a signed-in moderator, not a capture key", async () => {
    expect((await call("source=walmart&view=queue")).status).toBe(401);
    await signIn("consumer");
    expect((await call("source=walmart&view=queue")).status).toBe(403);
  });

  it("finds the store by the site's chain and returns one ordered search list", async () => {
    await signIn("moderator");
    const res = await call("source=walmart&view=queue");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.chain.toLowerCase()).toBe("walmart");
    expect(Array.isArray(body.queue)).toBe(true);
    for (const l of body.queue) expect(l.url.startsWith("https://www.walmart.ca/en/search?q=")).toBe(true);
  });

  it("refuses a source with no chain", async () => {
    await signIn("moderator");
    expect((await call("source=generic&view=queue")).status).toBe(400);
  });
});
