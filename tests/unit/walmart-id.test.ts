import { describe, expect, it } from "vitest";
import { canonicalStoreSku, walmartIdFromLink } from "@/lib/capture/walmart-id";
import { normalizeCaptured, parseCapture } from "@/lib/capture/parse-capture";

/**
 * Fixtures are tiles from two real captures on 2026-12-06 ("milk",
 * "cream cheese"), trimmed to the fields that matter.
 */

const plain =
  "https://www.walmart.ca/en/ip/Central-Dairies-Partly-Skimmed-2-Milk/6000189665862?classType=REGULAR&from=/search";
const alnum =
  "https://www.walmart.ca/en/ip/Central-Dairies-Ultra-Filtered-Lactose-Free-2-Milk/550ZV2UAYBYC?classType=REGULAR&from=/search";
const short =
  "https://www.walmart.ca/en/ip/Natrel-Organic-Fine-filtered-2-Milk-2L/10220493?classType=REGULAR&from=/search";
const sponsored =
  "https://www.walmart.ca/wapcrs/track?bt=1&eventST=click&plmt=sp-search-bottom~desktop~&pos=1&rdf=1&rd=https%3A%2F%2Fwww.walmart.ca%2Fen%2Fip%2FArmstrong-Swirls-Real-Cheese-Snacks%2F6000206455526&adUid=3ef6&storeId=3196&/en/ip/Armstrong-Swirls-Real-Cheese-Snacks/6000206455526";

describe("walmartIdFromLink", () => {
  it("reads the product id at the end of the link", () => {
    expect(walmartIdFromLink(plain)).toBe("6000189665862");
    expect(walmartIdFromLink(alnum)).toBe("550ZV2UAYBYC");
    expect(walmartIdFromLink(short)).toBe("10220493");
  });

  it("unwraps a sponsored tile's ad tracker", () => {
    expect(walmartIdFromLink(sponsored)).toBe("6000206455526");
  });

  it("returns null for anything that is not a product link", () => {
    expect(walmartIdFromLink(null)).toBeNull();
    expect(walmartIdFromLink("")).toBeNull();
    expect(walmartIdFromLink("https://www.walmart.ca/en/search?q=milk")).toBeNull();
    expect(walmartIdFromLink("https://voila.ca/products/123-milk/45678")).toBeNull();
  });
});

describe("canonicalStoreSku", () => {
  it("drops the PRD prefix older captures stored", () => {
    expect(canonicalStoreSku("PRD6000189665862")).toBe("6000189665862");
    expect(canonicalStoreSku("PRD550ZV2UAYBYC")).toBe("550ZV2UAYBYC");
    expect(canonicalStoreSku("6000206454706")).toBe("6000206454706");
  });

  it("is case- and whitespace-insensitive, and empty is null", () => {
    expect(canonicalStoreSku(" prd10220493 ")).toBe("10220493");
    expect(canonicalStoreSku("")).toBeNull();
    expect(canonicalStoreSku(null)).toBeNull();
  });
});

describe("a Walmart DOM tile's storeSku is the link id, not itemId", () => {
  // itemId changes between visits: this product was 6TR2B11PN5XK in August.
  const tile = {
    name: "Central Dairies Homogenized 3.25% Milk",
    priceText: "$508current price $5.0825.0 ¢/100ml",
    size: null,
    itemId: "6Y57R2FI1XL5",
    link: "https://www.walmart.ca/en/ip/Central-Dairies-Homogenized-3-25-Milk/6000189665856?classType=REGULAR&from=/search",
  };

  it("takes the id from the link", () => {
    expect(normalizeCaptured(tile)?.storeSku).toBe("6000189665856");
  });

  it("falls back to the old keys when there is no product link", () => {
    expect(normalizeCaptured({ ...tile, link: null })?.storeSku).toBe("6Y57R2FI1XL5");
  });

  it("dedupes a sponsored copy of an organic tile by that id", () => {
    const organic = {
      name: "Armstrong Swirls Real Cheese Snacks",
      priceText: "$7.47current price $7.47$2.64/100g",
      itemId: "AAAAAAAAAAAA",
      link: "https://www.walmart.ca/en/ip/Armstrong-Swirls-Real-Cheese-Snacks/6000206455526",
    };
    const ad = { ...organic, itemId: "6RB642LN5DGO", link: sponsored };
    const r = parseCapture({ source: "walmart", items: [organic, ad] });
    expect(r.items).toHaveLength(1);
    expect(r.items[0].storeSku).toBe("6000206455526");
  });
});
