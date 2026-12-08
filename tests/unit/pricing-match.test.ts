import { describe, it, expect } from "vitest";
import {
  matchProduct,
  parseSize,
  sizesCompatible,
  isMultiProductListing,
  hasConflictingAttribute,
  stripClaims,
  normalizeBarcode,
  matchByBarcode,
  matchProductByBarcodeOrName,
  normalizeName,
  tokenize,
  type CanonicalProduct,
} from "@/lib/pricing/match";

/**
 * Catalogue excerpt mirroring the real seeded products involved in the
 * mismatches these tests pin down.
 */
const CATALOGUE: CanonicalProduct[] = [
  {
    id: "prod_d001",
    name: "Natrel Skim Milk",
    brand: "Natrel",
    unitSize: "2L",
    unitQuantity: 2,
    unitMeasure: "L",
  },
  {
    id: "prod_milk_natrel",
    name: "Central Dairies 2% Milk",
    brand: "Central Dairies",
    unitSize: "2L",
    unitQuantity: 2,
    unitMeasure: "L",
  },
  {
    id: "prod_buns_country_harvest",
    name: "Country Harvest Hamburger Buns",
    brand: "Country Harvest",
    unitSize: "8pk",
    unitQuantity: 8,
    unitMeasure: "unit",
  },
  {
    id: "prod_bread_wonder",
    name: "Wonder White Bread",
    brand: "Wonder",
    unitSize: "675g",
    unitQuantity: 675,
    unitMeasure: "g",
  },
  {
    id: "prod_bread_dempsters",
    name: "Dempster's Whole Wheat Bread",
    brand: "Dempster's",
    unitSize: "600g",
    unitQuantity: 600,
    unitMeasure: "g",
  },
  {
    id: "prod_butter_lactantia",
    name: "Lactantia Butter Salted",
    brand: "Lactantia",
    unitSize: "454g",
    unitQuantity: 454,
    unitMeasure: "g",
  },
];

const matchName = (name: string) => matchProduct(name, CATALOGUE)?.productId ?? null;

describe("matchProduct — real mismatches from the first live Flipp run", () => {
  // Each of these was accepted by the original scoring and is wrong.

  it("does not match a different milk variant on brand + 'milk' alone", () => {
    // Brand and "milk" both matched; "skim" — the identifying token — did not.
    expect(matchName("Natrel lactose free chocolate milk")).toBeNull();
  });

  it("does not match bagels to hamburger buns", () => {
    expect(matchName("Country Harvest bagels 6-pack.")).toBeNull();
  });

  it("rejects multi-product flyer listings", () => {
    expect(matchName("WONDER OR D'ITALIANO BREAD OR BUNS, 420-675 G")).toBeNull();
    expect(matchName("Dempster's Bread or Texas Toast")).toBeNull();
    expect(matchName("DEMPSTER'S Holsum White or Whole Wheat Bread")).toBeNull();
  });

  it("does not match a generic name to a branded product", () => {
    // Powell's "White Bread" is not necessarily Wonder-brand.
    expect(matchName("White Bread")).toBeNull();
  });
});

describe("matchProduct — accepts genuine matches", () => {
  it("matches an exact name", () => {
    expect(matchName("Natrel Skim Milk")).toBe("prod_d001");
  });

  it("tolerates extra flyer wording when the product's tokens are all present", () => {
    expect(matchName("Natrel Skim Milk 2L carton")).toBe("prod_d001");
  });

  it("matches case- and punctuation-insensitively", () => {
    expect(matchName("LACTANTIA BUTTER SALTED, 454 G")).toBe(
      "prod_butter_lactantia",
    );
  });

  it("returns null when nothing is close", () => {
    expect(matchName("Charmin Ultra Soft Toilet Paper")).toBeNull();
  });
});

describe("size guard", () => {
  it("normalizes weight and volume to base units", () => {
    expect(parseSize("1.5 L")).toEqual({ qty: 1500, unit: "ml" });
    expect(parseSize("500g")).toEqual({ qty: 500, unit: "g" });
    expect(parseSize("2kg")).toEqual({ qty: 2000, unit: "g" });
    expect(parseSize("12 pack")).toEqual({ qty: 12, unit: "unit" });
    expect(parseSize("no size here")).toBeNull();
  });

  it("multiplies multipack sizes out", () => {
    // Voilà states a pack as count x each-weight. Reading only the second
    // number treated a 410 g box of cheese slices as 18.6 g, which priced it
    // at $37.51/100g; a Vachon butter tart came out at $1090.70/100g the same
    // way. These strings are real, from production.
    // The stated per-unit weight is itself rounded, so the product lands a
    // hair off the label figure — well inside the size guard's tolerance.
    expect(parseSize("22 x 18.636g")?.qty).toBeCloseTo(410, 1);
    expect(parseSize("22 x 18.636g")?.unit).toBe("g");
    expect(parseSize("600 x 0.43g")).toEqual({ qty: 258, unit: "g" });
    expect(parseSize("12x355 ml")).toEqual({ qty: 4260, unit: "ml" });
    expect(parseSize("4 x 1.5 l")).toEqual({ qty: 6000, unit: "ml" });
    expect(parseSize("2 x 1kg")).toEqual({ qty: 2000, unit: "g" });
  });

  it("does not mistake a plain size for a multipack", () => {
    expect(parseSize("410 g")).toEqual({ qty: 410, unit: "g" });
    expect(parseSize("1.5 L")).toEqual({ qty: 1500, unit: "ml" });
  });

  it("parses count-sold sizes, which eggs are priced in", () => {
    // PC Express sizes an egg carton "12 ea". That matched nothing, so eggs
    // parsed as sizeless, scored below anything measurable during catalogue
    // selection, and no egg made it into a 357-product catalogue. It also left
    // the size guard skipped for count-sold goods entirely.
    expect(parseSize("12 ea")).toEqual({ qty: 12, unit: "unit" });
    expect(parseSize("30 ea")).toEqual({ qty: 30, unit: "unit" });
    expect(parseSize("6 each")).toEqual({ qty: 6, unit: "unit" });
    expect(parseSize("1 dozen")).toEqual({ qty: 1, unit: "unit" });
  });

  it("does not read 'ea' out of an ordinary word", () => {
    // A digit must immediately precede it, and the unit must end on a word
    // boundary, so "Easter" and "Tea" cannot be mistaken for a count.
    expect(parseSize("12 Easter Treats")).toBeNull();
    expect(parseSize("Earl Grey Tea")).toBeNull();
  });

  it("separates carton sizes now that counts parse", () => {
    // A 12-pack of eggs is not a 30-pack; before this the guard saw no size on
    // either side and waved both through.
    expect(sizesCompatible(parseSize("12 ea"), parseSize("30 ea"))).toBe(false);
    expect(sizesCompatible(parseSize("12 ea"), parseSize("12 pack"))).toBe(true);
  });

  it("never compares weight against volume", () => {
    expect(sizesCompatible({ qty: 500, unit: "g" }, { qty: 500, unit: "ml" })).toBe(
      false,
    );
  });

  it("allows a 10% tolerance but not more", () => {
    expect(sizesCompatible({ qty: 500, unit: "g" }, { qty: 540, unit: "g" })).toBe(true);
    expect(sizesCompatible({ qty: 400, unit: "g" }, { qty: 750, unit: "g" })).toBe(false);
  });

  it("permits an unknown size on either side", () => {
    expect(sizesCompatible(null, { qty: 500, unit: "g" })).toBe(true);
    expect(sizesCompatible({ qty: 500, unit: "g" }, null)).toBe(true);
  });

  it("rejects a size mismatch even when the names agree", () => {
    // Same product name, wrong pack size — the §8 trust-killer.
    expect(matchName("Lactantia Butter Salted 1kg")).toBeNull();
  });
});

describe("text helpers", () => {
  it("strips diacritics, symbols and case", () => {
    expect(normalizeName("Liberté Greek Yogurt®")).toBe("liberte greek yogurt");
  });

  it("drops stop words and bare numbers", () => {
    expect(tokenize("Selected varieties of 500 Fresh Bread")).toEqual(["bread"]);
  });

  it("detects multi-product listings", () => {
    expect(isMultiProductListing("Bread or Buns")).toBe(true);
    expect(isMultiProductListing("Orange Juice")).toBe(false); // 'or' inside a word
  });
});

describe("matchProduct — second round of live mismatches", () => {
  const WIDER: CanonicalProduct[] = [
    ...CATALOGUE,
    { id: "prod_broccoli", name: "Broccoli", brand: null, unitSize: null, unitQuantity: null, unitMeasure: null },
    { id: "prod_garlic", name: "Garlic", brand: null, unitSize: null, unitQuantity: null, unitMeasure: null },
    { id: "prod_carrots", name: "Carrots", brand: null, unitSize: null, unitQuantity: null, unitMeasure: null },
    { id: "prod_chicken_breast", name: "Maple Leaf Chicken Breast", brand: "Maple Leaf", unitSize: null, unitQuantity: null, unitMeasure: null },
    { id: "prod_coke", name: "Coca-Cola", brand: null, unitSize: null, unitQuantity: null, unitMeasure: null },
  ];
  const m = (n: string) => matchProduct(n, WIDER)?.productId ?? null;

  it("does not match a single-token product merely mentioned in a longer item", () => {
    expect(m("Swanson cheesy rice with broccoli & chicken frozen entrees")).toBeNull();
    expect(m("Golden Crust Garlic Bread")).toBeNull();
  });

  it("does not match a different cut of the same brand", () => {
    expect(m("Maple Leaf Prime Chicken Wings")).toBeNull();
  });

  it("does not match diet to regular", () => {
    expect(m("Diet Coca-Cola Pop")).toBeNull();
  });

  it("still accepts a benign qualifier on a single-token product", () => {
    expect(m("Jumbo Carrots")).toBe("prod_carrots");
  });
});

describe("hasConflictingAttribute", () => {
  it("flags mutually exclusive attributes", () => {
    expect(hasConflictingAttribute(["chicken", "wings"], ["chicken", "breast"])).toBe(true);
    expect(hasConflictingAttribute(["chocolate", "milk"], ["skim", "milk"])).toBe(true);
  });

  it("allows agreement or absence", () => {
    expect(hasConflictingAttribute(["chicken", "breast"], ["chicken", "breast"])).toBe(false);
    expect(hasConflictingAttribute(["chicken"], ["chicken", "breast"])).toBe(false);
  });
});

describe("matchProduct — bugs found building the Dominion adapter", () => {
  const DAIRY: CanonicalProduct[] = [
    { id: "milk_2pct_2l", name: "Central Dairies 2% Milk", brand: "Central Dairies", unitSize: "2L", unitQuantity: 2, unitMeasure: "L" },
    { id: "butter_lactantia", name: "Lactantia Butter Salted", brand: "Lactantia", unitSize: "454g", unitQuantity: 454, unitMeasure: "g" },
  ];
  const m = (n: string) => matchProduct(n, DAIRY)?.productId ?? null;

  it("does not match a different fat percentage", () => {
    // 05749801031 is 3.25% homogenized; tokenizing dropped the bare number so
    // it looked identical to the 2% product.
    expect(m("Central Dairies 3.25% Homogenized Milk 2 l")).toBeNull();
    expect(m("Central Dairies 1% Milk 2 l")).toBeNull();
    expect(m("Central Dairies 2% Milk 2 l")).toBe("milk_2pct_2l");
  });

  it("does not match a different pack size of the same product", () => {
    // 05749801042 is the 1L. Only caught when packageSize is part of the name
    // passed to the matcher.
    expect(m("Central Dairies 2% Milk 1 l")).toBeNull();
    expect(m("Central Dairies 2% Milk 473 ml")).toBeNull();
  });

  it("does not match a different format at the same weight", () => {
    // Sea Salted Butter Sticks 454g vs a 454g block.
    expect(m("Lactantia Sea Salted Butter Sticks 454 g")).toBeNull();
    expect(m("Lactantia Salted Butter 454 g")).toBe("butter_lactantia");
  });
});

describe("barcode matching", () => {
  const WITH_BARCODES: CanonicalProduct[] = [
    { id: "p1", name: "Central Dairies 2% Milk", brand: "Central Dairies", unitSize: "2L", unitQuantity: 2, unitMeasure: "L", barcode: "05749801032" },
  ];

  it("normalizes padding so retailer variants compare equal", () => {
    expect(normalizeBarcode("05749801032")).toBe("5749801032");
    expect(normalizeBarcode("5749801032")).toBe("5749801032");
    expect(normalizeBarcode("0005749801032")).toBe("5749801032");
  });

  it("rejects PLU codes and junk as barcodes", () => {
    expect(normalizeBarcode("4011")).toBeNull(); // loose-produce PLU
    expect(normalizeBarcode("")).toBeNull();
    expect(normalizeBarcode(null)).toBeNull();
  });

  it("matches exactly on barcode regardless of name", () => {
    const r = matchByBarcode("5749801032", WITH_BARCODES);
    expect(r?.productId).toBe("p1");
    expect(r?.confidence).toBe(1);
  });

  it("prefers barcode over name when both could match", () => {
    const r = matchProductByBarcodeOrName(
      { barcode: "05749801032", name: "something else entirely" },
      WITH_BARCODES,
    );
    expect(r?.productId).toBe("p1");
    expect(r?.reason).toContain("barcode=");
  });

  it("falls back to name matching when there is no barcode", () => {
    const r = matchProductByBarcodeOrName(
      { barcode: null, name: "Central Dairies 2% Milk 2 l" },
      WITH_BARCODES,
    );
    expect(r?.productId).toBe("p1");
    expect(r?.reason).not.toContain("barcode=");
  });
});

describe("matchProduct — mismatch found on the first live Sobeys run", () => {
  const POULTRY: CanonicalProduct[] = [
    {
      id: "prod_wr_breasts",
      name: "Watson Ridge Chicken Breasts",
      brand: "Watson Ridge",
      unitSize: "800g",
      unitQuantity: 800,
      unitMeasure: "g",
    },
  ];
  const m = (n: string) => matchProduct(n, POULTRY)?.productId ?? null;

  it("does not match nuggets to breasts", () => {
    // Live: a $5.97 Walmart flyer bag of "Watson Ridge chicken nuggets" was
    // priced against the $16.00 800g pack of breasts — a 2.7x spread that read
    // as a bargain rather than as the bad match it was. "breasts" (plural) was
    // absent from the cuts group, so nothing conflicted.
    expect(m("Watson Ridge chicken nuggets")).toBeNull();
  });

  it("does not match other prepared forms to a raw cut", () => {
    expect(m("Watson Ridge Chicken Strips 800g")).toBeNull();
    expect(m("Watson Ridge Chicken Tenders 800g")).toBeNull();
    expect(m("Watson Ridge Chicken Patties 800g")).toBeNull();
  });

  it("still matches the same cut", () => {
    expect(m("Watson Ridge Chicken Breasts 800g")).toBe("prod_wr_breasts");
  });

  it("treats singular and plural cuts as the same attribute", () => {
    expect(hasConflictingAttribute(["chicken", "breasts"], ["chicken", "breast"])).toBe(false);
    expect(hasConflictingAttribute(["chicken", "nuggets"], ["chicken", "breasts"])).toBe(true);
  });
});

describe("matchProduct — mismatch found on the first live Voilà bread capture", () => {
  const BREAD: CanonicalProduct[] = [
    {
      id: "prod_dempsters_ww",
      name: "Dempster's 100% Whole Wheat Bread",
      brand: "Dempster's",
      unitSize: "570 g",
      unitQuantity: 570,
      unitMeasure: "g",
    },
  ];
  const m = (n: string) => matchProduct(n, BREAD)?.productId ?? null;

  it("does not match other grains to whole wheat", () => {
    // Live: FOUR distinct Dempster's loaves each scored 0.72–0.75 against the
    // one Whole Wheat row. "dempsters", "100pct", "whole" and "bread" covered
    // 4 of its 5 tokens, so the grain naming the loaf carried no weight. All
    // four cost $4.49, so the >=1.8x check could not see it either — they
    // collapsed onto one product and the preview read "1 of 12 matched".
    expect(m("Dempster's 100% Whole Grains Bread 12 Grain 600 g")).toBeNull();
    expect(m("Dempster's 100% Whole Grains Bread Ancient Grains With Quinoa 600 g")).toBeNull();
    expect(m("Dempster's 100% Whole Grains Bread Honey & Oatmeal 600 g")).toBeNull();
    expect(m("Dempster's Sandwich Bread 100% Whole Grains Multigrain 600 g")).toBeNull();
  });

  it("still matches whole wheat to whole wheat", () => {
    expect(m("Dempster's 100% Whole Wheat Bread 570 g")).toBe("prod_dempsters_ww");
  });

  it("separates loaves that share the word 'grain' but name different grains", () => {
    // After the catalogue gained the 12 Grain loaf, three other Dempster's
    // "100% Whole Grains" breads collapsed onto it: every one says "grain", so
    // the exclusive group overlaps and passes, and coverage cannot see the
    // extra word because it only measures the product's own tokens.
    const TWELVE: CanonicalProduct[] = [
      {
        id: "prod_dempsters_12",
        name: "Dempster's 100% Whole Grains 12 Grain Bread",
        brand: "Dempster's",
        unitSize: "600 g",
        unitQuantity: 600,
        unitMeasure: "g",
      },
    ];
    const t = (n: string) => matchProduct(n, TWELVE)?.productId ?? null;

    expect(t("Dempster's 100% Whole Grains Bread 12 Grain 600 g")).toBe("prod_dempsters_12");
    expect(t("Dempster's 100% Whole Grains Bread Ancient Grains With Quinoa 600 g")).toBeNull();
    expect(t("Dempster's 100% Whole Grains Bread Honey & Oatmeal 600 g")).toBeNull();
    expect(t("Dempster's Sandwich Bread 100% Whole Grains Multigrain 600 g")).toBeNull();
  });

  it("treats grain styles as mutually exclusive", () => {
    expect(hasConflictingAttribute(["bread", "wheat"], ["bread", "grain"])).toBe(true);
    expect(hasConflictingAttribute(["bread", "multigrain"], ["bread", "wheat"])).toBe(true);
    expect(hasConflictingAttribute(["bread", "wheat"], ["bread", "wheat"])).toBe(false);
    // A loaf naming both still matches the one naming a shared grain.
    expect(hasConflictingAttribute(["whole", "grain", "wheat", "bread"], ["whole", "wheat", "bread"])).toBe(false);
  });
});

describe("matchProduct — another brand onto a brandless product (Great Value at Sobeys)", () => {
  /**
   * Browser captures of Walmart create catalogue products with `brand: null`:
   * the bookmarklet's DOM tier reads title, price and size but no brand, so the
   * brand words stay in the name. The brand gate is `if (product.brand)`, so it
   * never ran for these, and "value" is a stop word, leaving "great" as the only
   * trace of the brand. On the 2026-08-28 scrapes, Sobeys and Dominion own-brand
   * items with no catalogue twin landed on Great Value products this way.
   */
  const capturedGreatValue: CanonicalProduct = {
    id: "prod_gv_eggs",
    name: "Great Value Large White Eggs, 12 Count",
    brand: null,
    unitSize: "12 count",
    unitQuantity: null,
    unitMeasure: null,
  };

  it("rejects an item that states a different brand", () => {
    expect(
      matchProduct("Compliments Large White Eggs 12 ea", [capturedGreatValue], {
        itemBrand: "Compliments",
      }),
    ).toBeNull();
  });

  it("still matches an item from the brand the product's name carries", () => {
    expect(
      matchProduct("Great Value Large White Eggs 12 ea", [capturedGreatValue], {
        itemBrand: "Great Value",
      })?.productId,
    ).toBe("prod_gv_eggs");
  });

  it("is unchanged when the item states no brand", () => {
    // A capture with no brand of its own has nothing to check against.
    expect(
      matchProduct("Great Value Large White Eggs 12 Count", [capturedGreatValue])?.productId,
    ).toBe("prod_gv_eggs");
  });

  it("matches the brand on word boundaries, not inside another word", () => {
    // "PC" must not count as named just because "pcs" appears.
    const brandless: CanonicalProduct = {
      id: "prod_napkins",
      name: "Dinner Napkins 100 pcs",
      brand: null,
      unitSize: null,
      unitQuantity: null,
      unitMeasure: null,
    };
    expect(
      matchProduct("PC Dinner Napkins 100 pcs", [brandless], { itemBrand: "PC" }),
    ).toBeNull();
  });

  it("passes the brand through the barcode-or-name entry point", () => {
    expect(
      matchProductByBarcodeOrName(
        { barcode: null, name: "Compliments Large White Eggs 12 ea", brand: "Compliments" },
        [capturedGreatValue],
      ),
    ).toBeNull();
  });
});

describe("matchProduct — Walmart claim clauses (bread capture, 2026-12-06)", () => {
  // Real catalogue rows (production, brand in the brand field) and real
  // Walmart titles from capture cmxc85psn000a08jka5zkfv3n. Every one of these
  // titles was thrown out as an "X or Y" flyer listing because of the "or" in
  // "No Artificial Flavours or Colours".
  const wonder = (id: string, name: string, g: number): CanonicalProduct => ({
    id,
    name,
    brand: "Wonder",
    unitSize: null,
    unitQuantity: g,
    unitMeasure: "g",
  });
  const WONDER = [
    wonder("ww", "100% Whole Wheat Bread, No Artificial Flavours or Colours, 570 g", 570),
    wonder("white", "White Sliced Bread, No Artificial Flavours or Colours, 570 g", 570),
    wonder("fibre", "White + Fibre Sliced Bread, No Artificial Flavours or Colours, 570 g", 570),
    wonder("texas", "White Texas Toast Bread, No Artificial Flavours or Colours, 600 g", 600),
  ];
  const COUNTRY_HARVEST: CanonicalProduct = {
    id: "ch_multigrain",
    name: "Multigrain Sliced Bread, No Artificial Preservatives, Flavours or Colours, 600 g",
    brand: "Country Harvest",
    unitSize: null,
    unitQuantity: 600,
    unitMeasure: "g",
  };

  it("drops only the claim clauses, never the product's own name", () => {
    expect(
      stripClaims("Wonder White Sliced Bread, No Artificial Flavours or Colours, Baked in Canada, 570 g"),
    ).toBe("Wonder White Sliced Bread, 570 g");
    expect(
      stripClaims("Country Harvest Multigrain Sliced Bread, No Artificial Preservatives, Flavours or Colours, 600 g"),
    ).toBe("Country Harvest Multigrain Sliced Bread, 600 g");
    expect(
      stripClaims("Philadelphia Whipped Cream Cheese Product, 1 Tub, for Dipping or Spreading, Chipotle Flavour, 227 g"),
    ).toBe("Philadelphia Whipped Cream Cheese Product, 1 Tub, Chipotle Flavour, 227 g");
    expect(stripClaims("Great Value Whole Wheat Bread, Source of 9 Essential Nutrients, 570 g")).toBe(
      "Great Value Whole Wheat Bread, 570 g",
    );
    // Claims that name the product stay.
    expect(stripClaims("Peanut Butter, No Sugar Added, 1 kg")).toBe("Peanut Butter, No Sugar Added, 1 kg");
    expect(stripClaims("Oat Beverage, Dairy Free, 1.75 L")).toBe("Oat Beverage, Dairy Free, 1.75 L");
    expect(stripClaims("No Artificial Colours Bread")).toBe("No Artificial Colours Bread"); // first clause is the name
  });

  it("matches each Wonder loaf to its own row", () => {
    const cases: [string, string][] = [
      ["Wonder 100% Whole Wheat Bread, No Artificial Flavours or Colours, Baked in Canada, 570 g", "ww"],
      ["Wonder White Sliced Bread, No Artificial Flavours or Colours, Baked in Canada, 570 g", "white"],
      ["Wonder White + Fibre Sliced Bread, No Artificial Flavours or Colours, Baked in Canada, 570 g", "fibre"],
      ["Wonder White Texas Toast Bread, Baked in Canada,  No Artificial Flavours or Colours, 600 g", "texas"],
    ];
    for (const [item, id] of cases) {
      expect(matchProduct(item, WONDER, { itemBrand: "Wonder" })?.productId, item).toBe(id);
    }
  });

  it("matches a no-list split across two clauses", () => {
    expect(
      matchProduct(
        "Country Harvest Multigrain Sliced Bread, No Artificial Preservatives, Flavours or Colours, 600 g",
        [COUNTRY_HARVEST],
        { itemBrand: "Country Harvest" },
      )?.productId,
    ).toBe("ch_multigrain");
  });

  it("doesn't let the shared claim words make two loaves look alike", () => {
    // Without its own row, Texas Toast must not land on White Sliced: the
    // claims' words used to be most of what the two names had in common.
    const withoutTexas = WONDER.filter((p) => p.id !== "texas" && p.id !== "fibre");
    expect(
      matchProduct("Wonder White Texas Toast Bread, Baked in Canada, No Artificial Flavours or Colours, 570 g", withoutTexas, {
        itemBrand: "Wonder",
      }),
    ).toBeNull();
  });

  it("still rejects real 'X or Y' listings", () => {
    const products: CanonicalProduct[] = [
      { id: "w", name: "Wonder White Bread", brand: "Wonder", unitSize: null, unitQuantity: null, unitMeasure: null },
      { id: "nn", name: "White Bread", brand: "No Name", unitSize: null, unitQuantity: null, unitMeasure: null },
    ];
    expect(matchProduct("WONDER OR D'ITALIANO BREAD OR BUNS", products)).toBeNull();
    expect(matchProduct("No Name White Bread or Buns", products)).toBeNull();
    expect(matchProduct("Wonder White Bread, Bread or Buns, 570 g", products)).toBeNull();
  });
});
