/**
 * Match store/flyer item names to canonical products.
 *
 * docs/archive/PRICING-PIPELINE.md §8 is emphatic that **a wrong match is worse than a
 * missing one** — comparing 400g of one brand against 750g of another destroys
 * trust in a way an absent product doesn't. So this is deliberately
 * conservative: deterministic scoring, a high threshold, and a hard unit-size
 * guard. Anything ambiguous is dropped rather than guessed.
 *
 * AI-assisted matching (§8) is the intended follow-up for the ambiguous tail,
 * with human confirmation. It is *not* the first line.
 */

export type CanonicalProduct = {
  id: string;
  name: string;
  brand: string | null;
  unitSize: string | null;
  unitQuantity: number | null;
  unitMeasure: string | null;
  barcode?: string | null;
};

/**
 * Normalize a UPC/EAN for comparison.
 *
 * Retailers pad and trim these inconsistently — the same product can appear as
 * `05749801032`, `5749801032` or `0005749801032`. Strip non-digits and leading
 * zeros so all three compare equal.
 */
export function normalizeBarcode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "").replace(/^0+/, "");
  // Shorter than 8 digits isn't a GS1 identifier; likely a PLU or garbage.
  return digits.length >= 8 ? digits : null;
}

/**
 * Exact match on barcode.
 *
 * This is the reliable path and should always be tried first. A UPC is a
 * manufacturer-assigned GS1 identity, so it is the same number at every
 * retailer for a national brand, and it encodes pack size — which makes the
 * 400g-vs-750g confusion §8 warns about structurally impossible. Name matching
 * is the fallback for loose produce (PLU, not UPC), in-store butcher/bakery
 * items (store-generated barcodes), and store brands.
 */
export function matchByBarcode(
  barcode: string | null | undefined,
  products: CanonicalProduct[],
): MatchResult | null {
  const target = normalizeBarcode(barcode);
  if (!target) return null;

  for (const p of products) {
    if (normalizeBarcode(p.barcode) === target) {
      return { productId: p.id, confidence: 1, reason: `barcode=${target}` };
    }
  }
  return null;
}

/**
 * Barcode first, name matching as fallback.
 *
 * The single entry point adapters should use.
 */
export function matchProductByBarcodeOrName(
  input: { barcode?: string | null; name: string; brand?: string | null },
  products: CanonicalProduct[],
): MatchResult | null {
  return (
    matchByBarcode(input.barcode, products) ??
    matchProduct(input.name, products, { itemBrand: input.brand })
  );
}

export type MatchResult = {
  productId: string;
  confidence: number;
  reason: string;
};

/** Words that carry no identifying signal in grocery item names. */
const STOP_WORDS = new Set([
  "the", "and", "or", "with", "a", "an", "of", "for", "in",
  "select", "selected", "assorted", "varieties", "variety", "sizes",
  "product", "products", "each", "ea", "pack", "pk", "size", "count", "ct",
  "fresh", "frozen", "new", "value", "family", "club", "size",
]);

/** Lowercase, strip punctuation and accents, collapse whitespace. */
export function normalizeName(raw: string): string {
  return (
    raw
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "") // strip diacritics
      .replace(/[®™©]/g, "")
      // Percentages carry identity — milk fat especially. "2%" and "3.25%" must
      // survive tokenization, so fold them into a word before bare numbers get
      // stripped. Without this, "2% Milk" and "3.25% Homogenized Milk"
      // tokenized identically and matched each other.
      .replace(/(\d+(?:\.\d+)?)\s*%/g, "$1pct")
      .replace(/[^a-z0-9\s.]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/** Content tokens, minus stop words and bare numbers. */
export function tokenize(raw: string): string[] {
  return normalizeName(raw)
    .split(" ")
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t) && !/^\d+\.?\d*$/.test(t));
}

/**
 * Pull a size out of a free-text name, normalized to a base unit.
 *
 * "500g" -> { qty: 500, unit: "g" }; "1.5 L" -> { qty: 1500, unit: "ml" }.
 * Weight and volume are normalized separately so they can never compare equal.
 */
export function parseSize(
  raw: string,
): { qty: number; unit: "g" | "ml" | "unit" } | null {
  const s = raw.toLowerCase().replace(/,/g, "");

  /*
   * Multipacks, before any single-measure rule can grab the wrong number.
   *
   * Voilà states a pack as "22 x 18.636g" — the per-slice weight times the
   * count, totalling the 410 g on the label. Reading only the second number
   * treats a 410 g pack as 18.6 g, and the unit price it produces is wrong by
   * the size of the pack: that Kraft cheese came out at $37.51/100g, and a
   * Vachon butter tart at $1090.70/100g.
   *
   * `parseQuantity` in `unit-price.ts` has always handled this. The damage
   * arrived through `unitQuantity`/`unitMeasure`, which are filled from *this*
   * function and which `getUnitPrice` prefers over re-parsing the string — so
   * a correct size on the label became a wrong number in the column.
   */
  const multi = s.match(/(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)\s*(kg|g|l|ml)\b/);
  if (multi) {
    const count = parseFloat(multi[1]);
    const each = parseFloat(multi[2]);
    const measure = multi[3];
    const factor = measure === "kg" || measure === "l" ? 1000 : 1;
    const unit = measure === "kg" || measure === "g" ? "g" : "ml";
    return { qty: count * each * factor, unit };
  }

  const kg = s.match(/(\d+(?:\.\d+)?)\s*kg\b/);
  if (kg) return { qty: parseFloat(kg[1]) * 1000, unit: "g" };

  const g = s.match(/(\d+(?:\.\d+)?)\s*g\b/);
  if (g) return { qty: parseFloat(g[1]), unit: "g" };

  const l = s.match(/(\d+(?:\.\d+)?)\s*l\b/);
  if (l) return { qty: parseFloat(l[1]) * 1000, unit: "ml" };

  const ml = s.match(/(\d+(?:\.\d+)?)\s*ml\b/);
  if (ml) return { qty: parseFloat(ml[1]), unit: "ml" };

  // Count-sold goods. "ea"/"each" matter as much as "pk": PC Express sizes an
  // egg carton "12 ea", which matched nothing here — so eggs parsed as having
  // no size at all, scored below anything measurable during catalogue
  // selection, and no egg reached a 357-product catalogue. It also meant the
  // size guard was skipped outright for count-sold goods, letting a 12-pack
  // match a 30-pack.
  const pk = s.match(/(\d+)\s*(?:pk|pack|count|ct|ea|each|dozen)\b/);
  if (pk) return { qty: parseFloat(pk[1]), unit: "unit" };

  return null;
}

/**
 * Are two sizes compatible?
 *
 * Unknown on either side is permitted — many flyer items omit size — but two
 * *known* sizes that disagree is a hard reject. That's the guard §8 asks for.
 */
export function sizesCompatible(
  a: ReturnType<typeof parseSize>,
  b: ReturnType<typeof parseSize>,
): boolean {
  if (!a || !b) return true;
  if (a.unit !== b.unit) return false;
  // 10% tolerance absorbs rounding and "approx" weights.
  const ratio = a.qty / b.qty;
  return ratio >= 0.9 && ratio <= 1.1;
}

/** Jaccard overlap of two token sets. */
function tokenOverlap(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let shared = 0;
  for (const t of setA) if (setB.has(t)) shared += 1;
  return shared / new Set([...setA, ...setB]).size;
}

/**
 * Fraction of the canonical product's tokens present in the item name.
 *
 * This is the load-bearing check. Jaccard alone accepted
 * "Natrel lactose free chocolate milk" for "Natrel Skim Milk" — the brand and
 * "milk" matched while "skim", the token that actually identifies the product,
 * was missing. Requiring the *product's* words to be present catches that.
 */
function productCoverage(itemTokens: string[], productTokens: string[]): number {
  if (productTokens.length === 0) return 0;
  const items = new Set(itemTokens);
  let shared = 0;
  for (const t of new Set(productTokens)) if (items.has(t)) shared += 1;
  return shared / new Set(productTokens).size;
}

/**
 * Attributes that are mutually exclusive within a group.
 *
 * If the item and the product each name a *different* member of the same group,
 * they are different products no matter how well the rest of the words line up.
 * "Maple Leaf Prime Chicken Wings" scored 0.75 coverage against "Maple Leaf
 * Chicken Breast" purely on brand + "chicken".
 */
const EXCLUSIVE_ATTRIBUTES: string[][] = [
  // Cuts / forms — singular only; membership is tested after `singularize()`.
  //
  // Listing both "breast" and "breasts" here would make them conflict with each
  // other, which is why the plurals that used to sit alongside "thigh" and
  // "wing" were a latent bug. The gap this closes: "breasts" was absent
  // entirely, so "Watson Ridge chicken nuggets" matched "Watson Ridge Chicken
  // Breasts" on brand + "chicken" alone and priced a $5.97 bag of nuggets as a
  // $16.00 pack of breasts.
  [
    "breast", "thigh", "wing", "drumstick", "patty", "ground",
    "nugget", "strip", "tender", "fillet", "cutlet", "roast",
  ],
  // milk fat / flavour
  ["skim", "whole", "chocolate", "buttermilk", "cream"],
  // diet vs regular
  ["diet", "zero", "regular"],
  // Bread styles and grains.
  //
  // The grain terms were added after a Voilà bread capture matched FOUR
  // distinct Dempster's loaves — 12 Grain, Ancient Grains With Quinoa,
  // Honey & Oatmeal, and Sandwich Multigrain — all onto the single
  // catalogue row "Dempster's 100% Whole Wheat Bread". Coverage was 0.80
  // for each: "dempsters", "100pct", "whole" and "bread" all lined up, and
  // "wheat" was the only product token missing. The grain that actually
  // names the loaf carried no weight at all. Prices were identical ($4.49),
  // so the ≥1.8× suspicious check could not see it either.
  [
    "white", "rye", "sourdough", "pumpernickel",
    "wheat", "grain", "multigrain", "oatmeal", "oat", "sprouted",
  ],
  // preparation
  ["smoked", "raw", "cooked", "breaded"],
];

/**
 * Marked variants: words whose *presence* signals a different product from the
 * plain form, even though the plain form never says so.
 *
 * "Coca-Cola" doesn't contain the word "regular", so a symmetric group check
 * can't tell that "Diet Coca-Cola" is a different product. If the item carries
 * one of these and the canonical product doesn't, it's a variant — reject.
 */
const VARIANT_MARKERS = [
  "diet", "zero", "light", "lite", "decaf", "decaffeinated",
  "unsalted", "lactose", "gluten", "organic", "vegan",
  "chocolate", "strawberry", "vanilla",
  "mini", "jumbo pack", "bites",
  // format variants: a stick pack is not a block
  "sticks", "spread", "whipped", "powder", "concentrate",
  // Bakery grains, seeds and flavours.
  //
  // The exclusive-attribute group cannot separate these, because every loaf in
  // the family says "grain": "100% Whole Grains Ancient Grains With Quinoa"
  // and "100% Whole Grains 12 Grain" overlap on `grain`, so the group check
  // passes and coverage never notices "quinoa" — extra words in the *item* are
  // free, since coverage only measures the product's own tokens. Three
  // Dempster's loaves collapsed onto the 12 Grain row this way even after the
  // grain styles were made exclusive. The asymmetric check is the right tool:
  // a loaf naming a grain the catalogue row does not name is a different loaf.
  "quinoa", "multigrain", "oatmeal", "ancient", "sprouted", "flax",
  "sunflower", "sesame", "poppy", "raisin", "cinnamon", "everything",
  "brioche", "sourdough", "pumpernickel",
];

/**
 * Crude singularizer, used only for exclusive-attribute membership.
 *
 * Deliberately not applied in `tokenize()`: stemming the whole name would
 * collapse distinctions elsewhere. Here it only has to make "breasts" and
 * "breast" the same attribute so a group can list each cut once.
 */
function singularize(token: string): string {
  if (token.endsWith("ies") && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith("ss") || token.length <= 3) return token;
  return token.endsWith("s") ? token.slice(0, -1) : token;
}

/** True when the two names disagree on a mutually-exclusive attribute. */
export function hasConflictingAttribute(
  itemTokens: string[],
  productTokens: string[],
): boolean {
  const items = new Set(itemTokens);
  const products = new Set(productTokens);
  const itemStems = new Set(itemTokens.map(singularize));
  const productStems = new Set(productTokens.map(singularize));

  for (const group of EXCLUSIVE_ATTRIBUTES) {
    const inItem = group.filter((g) => itemStems.has(g));
    const inProduct = group.filter((g) => productStems.has(g));
    if (inItem.length === 0 || inProduct.length === 0) continue;
    // Both name an attribute from this group — they must overlap.
    if (!inItem.some((a) => inProduct.includes(a))) return true;
  }

  // Asymmetric case: a variant marker on the item but not the product.
  for (const marker of VARIANT_MARKERS) {
    if (items.has(marker) && !products.has(marker)) return true;
  }

  // Percentages (milk fat, cream, ground beef lean) identify the variant. If
  // both sides state one and they differ, it's a different product — 2% milk
  // is not 3.25% homogenized.
  const pct = (set: Set<string>) =>
    [...set].filter((t) => /^\d+(\.\d+)?pct$/.test(t));
  const itemPct = pct(items);
  const productPct = pct(products);
  if (itemPct.length && productPct.length) {
    if (!itemPct.some((p) => productPct.includes(p))) return true;
  }

  return false;
}

/**
 * Walmart product titles end in marketing claims, comma-separated after the
 * name: "Wonder White Sliced Bread, No Artificial Flavours or Colours, Baked
 * in Canada, 570 g". Found in December 2026, in two ways at once:
 *
 *  - The "or" in "Flavours or Colours" tripped `isMultiProductListing`, so
 *    every such title was thrown out as a flyer's "X or Y" listing before
 *    any other rule ran. All four Wonder loaves and three D'Italiano loaves
 *    in a bread capture missed products already in the catalogue, and
 *    "add new products" would have made duplicates of them.
 *  - The claims' words are shared filler. Letting the "or" through alone
 *    would have let "Wonder White Texas Toast" pass every gate against
 *    "White Sliced Bread, No Artificial Flavours or Colours": "no artificial
 *    flavours colours" covered most of what the product name says.
 *
 * So these clauses are dropped from both the item and the catalogue name
 * before matching. Only clauses after the first comma, and only the patterns
 * seen in real titles: a claim that names the product ("No Sugar Added",
 * "Dairy Free", "100% Whole Grains") stays.
 */
const CLAIM_CLAUSES: RegExp[] = [
  // "No Artificial Flavours or Colours", "No Artificial Preservatives".
  /^no (artificial|preservatives)\b/,
  // The rest of a no-list split by its own comma: "No Artificial
  // Preservatives, Flavours or Colours".
  /^(artificial )?(preservatives|flavou?rs|colou?rs)( (or|and) (artificial )?(preservatives|flavou?rs|colou?rs))*$/,
  // "Baked in Canada".
  /^(baked|made|prepared) in canada$/,
  // "Source of 11 Essential Nutrients".
  /^source of \d+ essential nutrients$/,
  // "for Dipping or Spreading".
  /^for \w+ or \w+$/,
];

/** A name with its marketing claim clauses removed (see CLAIM_CLAUSES). */
export function stripClaims(name: string): string {
  const parts = name.split(",");
  if (parts.length < 2) return name;
  const kept = parts.slice(1).filter((seg) => {
    const s = seg.trim().toLowerCase().replace(/\s+/g, " ");
    return !CLAIM_CLAUSES.some((re) => re.test(s));
  });
  return [parts[0], ...kept].join(",");
}

/**
 * Flyer entries that advertise several products at once, e.g.
 * "WONDER OR D'ITALIANO BREAD OR BUNS" or "Dempster's Bread or Texas Toast".
 * The price applies to whichever the shopper picks, so it can't be attributed
 * to one canonical product. Discard rather than guess.
 */
export function isMultiProductListing(name: string): boolean {
  return /\bor\b/i.test(name);
}

/** Minimum score to accept. Tuned to prefer misses over mismatches. */
export const MATCH_THRESHOLD = 0.5;

/**
 * Minimum share of the product's own tokens that must appear in the item name.
 * 0.75 rejects the bagels/buns and chocolate/skim confusions above while still
 * allowing benign extra words in the flyer's wording.
 */
export const MIN_PRODUCT_COVERAGE = 0.75;

/**
 * Minimum share of the *item's* tokens that must belong to the product.
 *
 * Coverage in one direction only isn't enough: a single-token product like
 * "Broccoli" is 100% covered by "Swanson cheesy rice with broccoli & chicken
 * frozen entrees". Requiring the item to be mostly *about* the product rejects
 * that, while still tolerating a qualifier or two ("Jumbo Carrots").
 */
export const MIN_ITEM_COVERAGE = 0.5;

/**
 * Best canonical product for a free-text item name, or null.
 *
 * Scoring, highest first:
 *   1. Brand agreement is worth a lot — "Great Value Butter" must never match
 *      "Lactantia Butter" (§ the doc's own normalisation prompt makes the same
 *      point about store brands vs national brands).
 *   2. Token overlap on the remaining words.
 *   3. Hard reject on incompatible known sizes.
 */
export function matchProduct(
  itemName: string,
  products: CanonicalProduct[],
  /**
   * The brand the source states for this item, kept separate from the name.
   * PC Express and Voilà both supply one; Flipp and DOM-tier captures do not.
   */
  opts: { itemBrand?: string | null } = {},
): MatchResult | null {
  // Marketing claims first: their "or" is not an "X or Y" listing, and their
  // words are not the product's (see CLAIM_CLAUSES).
  itemName = stripClaims(itemName);

  // "X or Y" advertises multiple products under one price — unattributable.
  if (isMultiProductListing(itemName)) return null;

  const itemTokens = tokenize(itemName);
  if (itemTokens.length === 0) return null;

  const itemSize = parseSize(itemName);
  const itemNorm = normalizeName(itemName);
  const itemBrandNorm = opts.itemBrand ? normalizeName(opts.itemBrand) : "";

  let best: MatchResult | null = null;

  for (const product of products) {
    const productSize =
      parseSize(product.unitSize ?? "") ??
      (product.unitQuantity && product.unitMeasure
        ? parseSize(`${product.unitQuantity}${product.unitMeasure}`)
        : null);

    if (!sizesCompatible(itemSize, productSize)) continue;

    const productName = stripClaims(product.name);
    const productTokens = tokenize(productName);

    // Hard gate: the product's own identifying words must be present. Without
    // this, brand + one generic noun ("Natrel … milk") is enough to match the
    // wrong variant.
    const coverage = productCoverage(itemTokens, productTokens);
    if (coverage < MIN_PRODUCT_COVERAGE) continue;

    // …and the item must be mostly about this product, not merely mention it.
    const itemCov = productCoverage(productTokens, itemTokens);
    if (itemCov < MIN_ITEM_COVERAGE) continue;

    // Different cut, fat content, or diet/regular means a different product.
    if (hasConflictingAttribute(itemTokens, productTokens)) continue;

    // A branded product must have its brand named. Store brands and national
    // brands are different products — "Great Value Butter" is not "Lactantia
    // Butter" — so an unnamed brand is a reject, not a small penalty.
    if (product.brand) {
      const brandNorm = normalizeName(product.brand);
      if (brandNorm && !itemNorm.includes(brandNorm)) continue;
    }

    // The converse, for a product with no brand: the gate above has nothing
    // to check, and capture-created products often have none — the
    // bookmarklet's DOM tier reads no brand, so "Great Value Large White Eggs"
    // was stored brandless with the brand left in its name. A Sobeys
    // "Compliments Large White Eggs" then scored 0.775 against it and Great
    // Value carried Sobeys prices. When the item states its brand, a brandless
    // product has to name that brand. Matched on word boundaries, so "PC" is
    // not found inside "pcs".
    if (
      !product.brand &&
      itemBrandNorm &&
      !` ${normalizeName(productName)} `.includes(` ${itemBrandNorm} `)
    ) {
      continue;
    }

    let score = tokenOverlap(itemTokens, productTokens) * 0.5 + coverage * 0.5;

    // Both sides state a size and they agree — corroborating evidence.
    if (itemSize && productSize) score += 0.1;

    if (score > (best?.confidence ?? 0)) {
      best = {
        productId: product.id,
        confidence: Math.min(1, score),
        reason: `coverage=${coverage.toFixed(2)} score=${score.toFixed(2)}`,
      };
    }
  }

  return best && best.confidence >= MATCH_THRESHOLD ? best : null;
}
