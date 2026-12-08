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
import {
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
  await prisma.scraperCredential.deleteMany();
  await prisma.rateLimit.deleteMany({ where: { key: { startsWith: "scraper-credential:" } } });
});

afterEach(() => {
  fetchSpy?.mockRestore();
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

  it("keeps the working session when the new one is for another region", async () => {
    await signIn("moderator");
    voilaReturns(() => voilaAnswer(["Central Dairies"]));
    await post({ source: "voila", value: GOOD });
    fetchSpy.mockRestore();

    voilaReturns(() => voilaAnswer(["Natrel", "Québon"]));
    const res = await post({ source: "voila", value: "global_sid=quebec; VISITORID=q" });
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toMatch(/St\. John's/);
    expect((await prisma.scraperCredential.findUnique({ where: { source: "voila" } }))?.value).toBe(GOOD);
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
