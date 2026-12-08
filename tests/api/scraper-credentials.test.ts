/**
 * The Sobeys session refresh (`/api/scraper-credentials`), fed by the capture
 * extension. A Voilà session for the wrong region answers 200 like a good one
 * (CLAUDE.md rule 6), so nothing is kept until a test search shows St. John's
 * dairies, and a bad refresh never replaces a working session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { setMockSession } from "../setup";
import { GET, POST } from "@/../src/app/api/scraper-credentials/route";
import { inngest } from "@/lib/inngest/client";
import {
  getProgress,
  progressDone,
  progressSearched,
  progressStarted,
} from "@/lib/pricing/scrape-progress";
import {
  SOBEYS_MIN_GAP_HOURS,
  SOBEYS_SCRAPE_EVENT,
  recentSobeysRun,
  recordCredentialCheck,
  voilaCookieHeader,
  voilaSessionCookie,
} from "@/lib/pricing/scraper-credentials";

const GOOD = "global_sid=abc123; VISITORID=v-9; language=en-CA";

function voilaAnswer(brands: string[]) {
  return new Response(
    JSON.stringify({
      productGroups: [
        {
          decoratedProducts: brands.map((brand, i) => ({
            productId: `p${i}`,
            name: `${brand} 2% Milk`,
            brand,
            price: { amount: "5.49", currency: "CAD" },
          })),
        },
      ],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
let sendSpy: ReturnType<typeof vi.spyOn>;
const SOBEYS_STORE = "test_store_sobeys_credentials";
const sentCookies: (string | null)[] = [];

function voilaReturns(res: () => Response) {
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    sentCookies.push(new Headers(init?.headers).get("cookie"));
    return res();
  });
}

const post = (body: unknown, contentType = "application/json") =>
  POST(
    new NextRequest("http://localhost/api/scraper-credentials", {
      method: "POST",
      headers: { "Content-Type": contentType },
      body: JSON.stringify(body),
    }),
  );

async function signIn(role: "consumer" | "moderator" | "store_admin") {
  const user = await prisma.user.create({
    data: {
      email: `sc-${role}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`,
      role,
    },
  });
  setMockSession({ user: { id: user.id } });
  return user;
}

beforeEach(async () => {
  sentCookies.length = 0;
  vi.stubEnv("SCRAPERS_ENABLED", "true");
  sendSpy = vi.spyOn(inngest, "send").mockResolvedValue({ ids: ["evt"] } as never);
  await prisma.store.upsert({
    where: { id: SOBEYS_STORE },
    update: {},
    create: { id: SOBEYS_STORE, chain: "Sobeys", name: "Credentials Test Sobeys" },
  });
  await prisma.scrapeRun.deleteMany({ where: { storeId: SOBEYS_STORE } });
  await prisma.scrapeProgress.deleteMany();
  await prisma.scraperCredential.deleteMany();
  await prisma.rateLimit.deleteMany({ where: { key: { startsWith: "scraper-credential:" } } });
});

afterEach(() => {
  fetchSpy?.mockRestore();
  sendSpy?.mockRestore();
  vi.unstubAllEnvs();
});

describe("voilaCookieHeader", () => {
  it("keeps only the cookies the scraper sends, in a fixed order", () => {
    const r = voilaCookieHeader("language=en-CA; _ga=GA1.2; VISITORID=v-9; tracking=x; global_sid=abc123");
    expect(r).toEqual({ header: GOOD });
  });

  it("needs the session cookie, and defaults the language", () => {
    expect(voilaCookieHeader("VISITORID=v-9")).toHaveProperty("error");
    expect(voilaCookieHeader("global_sid=abc123")).toEqual({ header: "global_sid=abc123; language=en-CA" });
  });

  it("refuses values that would split a header", () => {
    expect(voilaCookieHeader("global_sid=a\r\nX-Evil: 1")).toHaveProperty("error");
  });
});

describe("POST /api/scraper-credentials", () => {
  it("is for a signed-in moderator only", async () => {
    voilaReturns(() => voilaAnswer(["Central Dairies"]));
    expect((await post({ source: "voila", value: GOOD })).status).toBe(401);
    await signIn("consumer");
    expect((await post({ source: "voila", value: GOOD })).status).toBe(403);
    // A store admin runs one partner store, not the scrapers.
    await signIn("store_admin");
    expect((await post({ source: "voila", value: GOOD })).status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses anything but JSON, so a cross-site form can't post it", async () => {
    await signIn("moderator");
    voilaReturns(() => voilaAnswer(["Central Dairies"]));
    expect((await post({ source: "voila", value: GOOD }, "text/plain")).status).toBe(415);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("saves a St. John's session after one test search with it", async () => {
    const user = await signIn("moderator");
    voilaReturns(() => voilaAnswer(["Natrel", "Central Dairies"]));
    const res = await post({ source: "voila", value: `${GOOD}; _ga=1` });
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sentCookies).toEqual([GOOD]);

    const row = await prisma.scraperCredential.findUnique({ where: { source: "voila" } });
    expect(row).toMatchObject({ value: GOOD, setById: user.id, failedAt: null });
    expect(row?.verifiedAt).not.toBeNull();
    // The value is never sent back.
    expect(JSON.stringify(await res.json())).not.toContain("abc123");
  });

  it("keeps the working session when the new one is for another region, and starts no scrape", async () => {
    await signIn("moderator");
    voilaReturns(() => voilaAnswer(["Central Dairies"]));
    await post({ source: "voila", value: GOOD });
    fetchSpy.mockRestore();

    voilaReturns(() => voilaAnswer(["Natrel", "Québon"]));
    const res = await post({ source: "voila", value: "global_sid=quebec; VISITORID=q" });
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toMatch(/St\. John's/);
    expect((await prisma.scraperCredential.findUnique({ where: { source: "voila" } }))?.value).toBe(GOOD);
    // Only the first, good save started a scrape.
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  it("saves nothing when Voilà doesn't answer", async () => {
    await signIn("moderator");
    voilaReturns(() => new Response("", { status: 403 }));
    expect((await post({ source: "voila", value: GOOD })).status).toBe(502);
    expect(await prisma.scraperCredential.count()).toBe(0);
  });

  it("rejects an unknown source or a missing session cookie without calling Voilà", async () => {
    await signIn("moderator");
    voilaReturns(() => voilaAnswer(["Central Dairies"]));
    expect((await post({ source: "walmart", value: GOOD })).status).toBe(400);
    expect((await post({ source: "voila", value: "VISITORID=v" })).status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("the saved session in the scrapers", () => {
  it("is used ahead of VOILA_SESSION_COOKIE, which stays the fallback", async () => {
    vi.stubEnv("VOILA_SESSION_COOKIE", "global_sid=from-env");
    expect(await voilaSessionCookie()).toEqual({ value: "global_sid=from-env", from: "env" });

    await signIn("moderator");
    voilaReturns(() => voilaAnswer(["Scotsburn"]));
    await post({ source: "voila", value: GOOD });
    expect(await voilaSessionCookie()).toEqual({ value: GOOD, from: "stored" });
  });

  it("records a failed scrape check, shows it, and clears it on success", async () => {
    await signIn("moderator");
    voilaReturns(() => voilaAnswer(["Central Dairies"]));
    await post({ source: "voila", value: GOOD });

    await recordCredentialCheck("voila", false, "Not scoped to St. John's");
    const failed = await (await GET()).json();
    const voila = failed.credentials.find((c: { source: string }) => c.source === "voila");
    expect(voila).toMatchObject({ stored: true, failureReason: "Not scoped to St. John's" });
    expect(voila.failedAt).not.toBeNull();
    expect(JSON.stringify(failed)).not.toContain("abc123");

    await recordCredentialCheck("voila", true);
    const row = await prisma.scraperCredential.findUnique({ where: { source: "voila" } });
    expect(row).toMatchObject({ failedAt: null, failureReason: null });
  });

  it("records nothing while no session is saved", async () => {
    await recordCredentialCheck("voila", false, "x");
    expect(await prisma.scraperCredential.count()).toBe(0);
  });
});

describe("refresh and run", () => {
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);

  async function save() {
    await signIn("moderator");
    voilaReturns(() => voilaAnswer(["Central Dairies"]));
    const res = await post({ source: "voila", value: GOOD });
    expect(res.status).toBe(200);
    return res.json();
  }

  it("starts the Sobeys scrape once the session is saved", async () => {
    const body = await save();
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ name: SOBEYS_SCRAPE_EVENT }));
    expect(body.scrape).toBe("started");
    expect(body.message).toMatch(/price refresh started/);
    // The cookie never goes into the event.
    expect(JSON.stringify(sendSpy.mock.calls)).not.toContain("abc123");
  });

  it("starts none when Sobeys prices were refreshed inside the gap", async () => {
    await prisma.scrapeRun.create({
      data: { storeId: SOBEYS_STORE, status: "completed", startedAt: ago(SOBEYS_MIN_GAP_HOURS - 3) },
    });
    const body = await save();
    expect(sendSpy).not.toHaveBeenCalled();
    expect(body.scrape).toBe("recent");
    expect(body.message).toMatch(/refreshed 45 hours ago/);
  });

  it("ignores runs that failed or are older than the gap", async () => {
    await prisma.scrapeRun.createMany({
      data: [
        { storeId: SOBEYS_STORE, status: "failed", startedAt: ago(1) },
        { storeId: SOBEYS_STORE, status: "completed", startedAt: ago(SOBEYS_MIN_GAP_HOURS + 1) },
      ],
    });
    expect(await recentSobeysRun()).toBeNull();
    expect((await save()).scrape).toBe("started");
  });

  it("respects the kill switch", async () => {
    vi.stubEnv("SCRAPERS_ENABLED", "false");
    const body = await save();
    expect(sendSpy).not.toHaveBeenCalled();
    expect(body.scrape).toBe("disabled");
  });

  it("still saves the session when the scrape can't be started", async () => {
    sendSpy.mockRejectedValue(new Error("no event key"));
    const body = await save();
    expect(body.scrape).toBe("failed");
    expect(await prisma.scraperCredential.count()).toBe(1);
  });
});

describe("progress", () => {
  async function save() {
    await signIn("moderator");
    voilaReturns(() => voilaAnswer(["Central Dairies"]));
    return (await post({ source: "voila", value: GOOD })).json();
  }

  it("marks the refresh queued when it starts, and GET reports it", async () => {
    await save();
    const body = await (await GET()).json();
    expect(body.progress.sobeys).toMatchObject({ phase: "queued", searchesDone: 0 });
  });

  it("doesn't queue a second refresh while one is running", async () => {
    await progressStarted("sobeys", 160);
    await progressSearched("sobeys", 40);
    const body = await save();
    expect(body.scrape).toBe("running");
    expect(sendSpy).not.toHaveBeenCalled();
    // The running one's progress is left alone.
    expect(await getProgress("sobeys")).toMatchObject({ phase: "searching", searchesDone: 40 });
  });

  it("starts a new one when the last reported nothing for a long time", async () => {
    await progressStarted("sobeys", 160);
    await prisma.$executeRaw`UPDATE scrape_progress SET updated_at = now() - interval '20 minutes'`;
    expect((await save()).scrape).toBe("started");
  });

  it("marks it failed when the refresh can't be started", async () => {
    sendSpy.mockRejectedValue(new Error("no event key"));
    await save();
    expect(await getProgress("sobeys")).toMatchObject({ phase: "failed" });
  });

  it("writes absolute counts, so a replayed step doesn't count twice", async () => {
    await progressStarted("sobeys", 160);
    await progressSearched("sobeys", 4);
    await progressSearched("sobeys", 4);
    expect((await getProgress("sobeys"))?.searchesDone).toBe(4);
    await progressDone("sobeys", { checked: 187, changed: 42, unmatched: 130 });
    expect(await getProgress("sobeys")).toMatchObject({
      phase: "done",
      result: { checked: 187, changed: 42, unmatched: 130 },
    });
  });
});
