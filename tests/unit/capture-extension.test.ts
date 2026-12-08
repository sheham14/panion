import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { extensionExtractorScript } from "@/lib/capture/bookmarklet";
import {
  HOURLY_BUDGET,
  SENT_TTL_MS,
  budgetLeft,
  freshItems,
  itemKey,
  looksLikeBotWall,
  nextSearch,
  pruneSent,
  sessionCookieString,
  sessionStatusText,
  sourceForHost,
  VOILA_COOKIE_NAMES,
} from "../../extension/lib.js";
import { VOILA_COOKIE_NAMES as SERVER_VOILA_COOKIE_NAMES } from "@/lib/pricing/scraper-credentials";

/**
 * The capture extension (`extension/`). It reads only pages the owner opens,
 * moves only when the owner presses "Next search", and can only queue
 * captures for review (CLAUDE.md rule 7; owner decisions 2026-11-22).
 */

const ext = (f: string) => readFileSync(resolve(process.cwd(), "extension", f), "utf-8");

describe("extractor.js", () => {
  it("is the bookmarklet's extractor, regenerated (npm run extension:build)", () => {
    expect(ext("extractor.js").replace(/\r\n/g, "\n")).toBe(extensionExtractorScript());
  });

  function runExtractor(html: string) {
    document.body.innerHTML = html;
    return (0, eval)(extensionExtractorScript());
  }

  it("reads Walmart tiles, with the product link the stable id comes from", () => {
    const tile = (id: string, name: string, price: string, linkId: string) => `
      <div data-item-id="${id}">
        <a href="https://www.walmart.ca/en/ip/${name.replace(/ /g, "-")}/${linkId}?classType=REGULAR">
          <span data-automation-id="product-title">${name}</span></a>
        <div data-automation-id="product-price">$${price.replace(".", "")}current price $${price}</div>
      </div>`;
    const p = runExtractor(
      tile("6Y57R2FI1XL5", "Central Dairies Homogenized 3.25% Milk", "5.08", "6000189665856") +
        tile("AAAAAAAAAAAA", "Natrel Organic 2% Milk", "6.47", "10220493"),
    );
    expect(p.capturedFrom).toBe("dom");
    expect(p.items).toHaveLength(2);
    expect(p.items[0]).toMatchObject({
      name: "Central Dairies Homogenized 3.25% Milk",
      itemId: "6Y57R2FI1XL5",
    });
    expect(p.items[0].link).toContain("/6000189665856");
    expect(p.items[0].priceText).toContain("current price $5.08");
  });

  it("reads Voilà tiles by their suffixed data-test hooks", () => {
    const p = runExtractor(`
      <div data-test="fop-wrapper:11dc9b2a-aaaa">
        <a href="https://voila.ca/products/123/45678"><h3 data-test="fop-title">Central Dairies 2% Milk 2 L</h3></a>
        <span data-test="fop-size">2 L<span data-test="fop-price-per-unit">$0.27/100ml</span></span>
        <span data-test="fop-price">$5.49</span>
      </div>`);
    expect(p.items).toHaveLength(1);
    expect(p.items[0]).toMatchObject({ itemId: "11dc9b2a-aaaa", priceText: "$5.49", size: "2 L" });
  });

  it("returns a diagnostic, not items, on a page with no products", () => {
    const p = runExtractor("<h1>Your cart</h1>");
    expect(p.items).toBeUndefined();
    expect(p.diagnostic).toBeDefined();
  });
});

describe("lib", () => {
  it("knows only the two capture sites", () => {
    expect(sourceForHost("www.walmart.ca")).toBe("walmart");
    expect(sourceForHost("voila.ca")).toBe("voila");
    expect(sourceForHost("www.voila.ca")).toBe("voila");
    expect(sourceForHost("walmart.ca.evil.test")).toBeNull();
    expect(sourceForHost("www.panion.dev")).toBeNull();
  });

  it("queues a product once per price", () => {
    const a = { name: "Milk", link: "https://www.walmart.ca/en/ip/Milk/1", priceText: "$5.08" };
    const b = { ...a, priceText: "$4.98" };
    const first = freshItems([a, a], {});
    expect(first.fresh).toHaveLength(1);
    const sent = Object.fromEntries(first.keys.map((k: string) => [k, 1000]));
    expect(freshItems([a], sent).fresh).toHaveLength(0);
    // A new price is news.
    expect(freshItems([b], sent).fresh).toHaveLength(1);
    expect(itemKey(a)).not.toBe(itemKey(b));
  });

  it("forgets a queued product after SENT_TTL_MS", () => {
    expect(pruneSent({ k: 0 }, SENT_TTL_MS - 1)).toEqual({ k: 0 });
    expect(pruneSent({ k: 0 }, SENT_TTL_MS)).toEqual({});
  });

  it("keeps under the server's 120 an hour", () => {
    expect(HOURLY_BUDGET).toBeLessThan(120);
    const now = 10 * 3_600_000;
    const recent = Array.from({ length: HOURLY_BUDGET }, (_, i) => now - i * 1000);
    expect(budgetLeft(recent, now)).toBe(0);
    expect(budgetLeft(recent.map((t) => t - 3_600_000), now)).toBe(HOURLY_BUDGET);
  });

  it("recognises a bot check", () => {
    expect(looksLikeBotWall({ hasCaptcha: true })).toBe(true);
    expect(looksLikeBotWall({ title: "Robot or human?" })).toBe(true);
    expect(looksLikeBotWall({ heading: "Verify your identity" })).toBe(true);
    expect(looksLikeBotWall({ url: "https://www.walmart.ca/blocked?url=abc" })).toBe(true);
    expect(
      looksLikeBotWall({ url: "https://www.walmart.ca/en/search?q=milk", title: "milk - Walmart.ca" }),
    ).toBe(false);
  });

  it("steps through the search list and stops at its end", () => {
    const q = { fetchedAt: 0, pos: 0, items: [{ term: "a", url: "u1" }, { term: "b", url: "u2" }] };
    expect(nextSearch(q)).toMatchObject({ term: "a", index: 1, total: 2 });
    expect(nextSearch({ ...q, pos: 1 })).toMatchObject({ term: "b", index: 2 });
    expect(nextSearch({ ...q, pos: 2 })).toBeNull();
    expect(nextSearch(undefined)).toBeNull();
  });
});

describe("what the extension may do", () => {
  const manifest = JSON.parse(ext("manifest.json"));
  const background = ext("background.js");
  const content = ext("content.js");

  it("asks for no more than storage, scripting and cookies, on the two stores and Panion", () => {
    // cookies: only for the owner-pressed Sobeys session refresh (see below).
    expect([...manifest.permissions].sort()).toEqual(["cookies", "scripting", "storage"]);
    const allowedHost = /^https?:\/\/(www\.)?(walmart\.ca|voila\.ca|panion\.dev|localhost:3000)\/\*$/;
    for (const h of manifest.host_permissions as string[]) expect(h).toMatch(allowedHost);
    const retailer = /^https:\/\/(www\.)?(walmart\.ca|voila\.ca)\/\*$/;
    for (const cs of manifest.content_scripts) {
      for (const m of cs.matches as string[]) expect(m).toMatch(retailer);
    }
  });

  it("navigates in one place only, the Next search handler, and never opens tabs", () => {
    expect(background.match(/tabs\.update\(/g)).toHaveLength(1);
    const nextCase = background.slice(
      background.indexOf('case "next"'),
      background.indexOf('case "pause"'),
    );
    expect(nextCase).toContain("tabs.update(");
    const forbidden =
      /tabs\.create|window\.open|location\.(href\s*=|assign|replace)|\.click\(\)|scrollTo|scrollBy/;
    for (const src of [background, content]) {
      expect(src).not.toMatch(forbidden);
      expect(src).not.toMatch(/setInterval|alarms\./);
    }
  });

  it("only queues captures: posts to submit without cookies, never to import", () => {
    expect(background).toContain("/api/capture/submit");
    expect(background).not.toContain("/api/capture/import");
    const submit = background.slice(background.indexOf("${origin}/api/capture/submit"));
    expect(submit.slice(0, 300)).toContain('credentials: "omit"');
  });

  it("keeps the capture key out of the content script", () => {
    // It only learns whether a key is set (`hasToken`), never the key.
    expect(content).not.toMatch(/\btoken\b/i);
    expect(content).not.toContain("storage.");
  });
});

describe("Sobeys session refresh", () => {
  it("sends only the cookies the scraper uses, the same list as the server", () => {
    expect(VOILA_COOKIE_NAMES).toEqual([...SERVER_VOILA_COOKIE_NAMES]);
    const jar = [
      { name: "_ga", value: "GA1" },
      { name: "VISITORID", value: "v-9" },
      { name: "global_sid", value: "abc" },
      { name: "global_sid", value: "second" },
      { name: "language", value: "en-CA" },
    ];
    expect(sessionCookieString(jar)).toBe("global_sid=abc; VISITORID=v-9; language=en-CA");
    expect(sessionCookieString([{ name: "VISITORID", value: "v" }])).toBeNull();
  });

  it("says plainly whether the saved session works", () => {
    const now = Date.parse("2026-12-10T12:00:00Z");
    expect(sessionStatusText({ stored: false, envFallback: true }, now)).toMatch(/set on Vercel/);
    expect(sessionStatusText({ stored: false, envFallback: false }, now)).toMatch(/can't run/);
    expect(
      sessionStatusText(
        { stored: true, setAt: "2026-12-06T12:00:00Z", verifiedAt: "2026-12-10T11:00:00Z", failedAt: null },
        now,
      ),
    ).toBe("Sobeys session saved 4 days ago, last confirmed 60 minutes ago.");
    expect(
      sessionStatusText(
        { stored: true, setAt: "2026-12-06T12:00:00Z", failedAt: "2026-12-10T11:00:00Z", failureReason: "Not scoped to St. John's" },
        now,
      ),
    ).toMatch(/stopped working 60 minutes ago \(Not scoped to St\. John's\)\. Refresh it\./);
  });

  it("reads cookies in one place only, the owner-pressed refresh, and only Voilà's", () => {
    const bg = ext("background.js");
    expect(bg.match(/cookies\.getAll/g)).toHaveLength(1);
    const reader = bg.slice(bg.indexOf("async function readVoilaCookies"), bg.indexOf("async function refreshSession"));
    expect(reader).toContain("cookies.getAll");
    expect([...reader.matchAll(/"(https:\/\/[^"]+)"/g)].map((m) => m[1])).toEqual([
      "https://voila.ca/",
      "https://www.voila.ca/",
    ]);
    expect(ext("content.js")).not.toMatch(/cookies/);
  });
});
