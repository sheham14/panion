/**
 * Walmart product identity.
 *
 * Settled from two real captures on 2026-12-06 ("milk", "cream cheese")
 * compared against every Walmart row on production:
 *
 * - **The product link's last path segment is the stable id**:
 *   `/en/ip/Central-Dairies-Partly-Skimmed-2-Milk/6000189665862`. It is a
 *   13-digit `6000…`, an 8-digit `102…`, or a 12-character code like
 *   `550ZV2UAYBYC`. All 24 stored rows that matched were this id, either bare
 *   (`6000206454706`) or behind a `PRD` prefix (`PRD6000189665862`).
 * - **The tile's `itemId` attribute is not stable.** The same 2 L Central
 *   Dairies Homogenized milk was `6TR2B11PN5XK` in August and `6Y57R2FI1XL5`
 *   in December. Rows keyed on it can never be found by id again.
 * - Sponsored tiles link through `walmart.ca/wapcrs/track?…&rd=<encoded url>`;
 *   the real product url is inside `rd`.
 */

/** The stable Walmart id in a product link, or null when there is none. */
export function walmartIdFromLink(link: string | null | undefined): string | null {
  if (!link) return null;

  let target = link;
  // Unwrap the ad tracker. `rd` holds the real url, percent-encoded.
  try {
    const url = new URL(link, "https://www.walmart.ca");
    const rd = url.searchParams.get("rd");
    if (rd) target = rd;
  } catch {
    // Not a parseable url; fall through and read the path as given.
  }

  const m = target.match(/\/ip\/(?:[^/?#]+\/)?([0-9A-Za-z]{6,20})(?:[/?#&]|$)/);
  return m ? m[1].toUpperCase() : null;
}

/**
 * Ids that may name the same Walmart product as `id`, besides `id` itself.
 *
 * Walmart's 13-digit `6000…` ids come in adjacent pairs. The first
 * extension captures (2026-12-06, search pages loaded whole, read from the
 * page's data) showed `canonicalUrl` / `usItemId` one above the stored id for
 * 49 products. All 49 were the same product by name (Villaggio Thick Slice
 * stored `6000198179601`, page `6000198179602`), and none was one below.
 * Only 20 matched exactly. So the stored id is sometimes the lower of the
 * pair and the page now shows the upper one.
 *
 * Callers must prefer an exact match, and use a neighbour only when exactly
 * one of the two is known.
 */
export function walmartIdNeighbours(id: string | null | undefined): string[] {
  if (!id || !/^6000\d{9}$/.test(id)) return [];
  const n = Number(id);
  return [String(n - 1), String(n + 1)];
}

/**
 * A stored or captured store SKU in comparable form.
 *
 * Older Walmart captures stored the same id behind a `PRD` prefix. Applied on
 * both sides of a comparison, so nothing stored has to be rewritten.
 */
export function canonicalStoreSku(sku: string | null | undefined): string | null {
  if (!sku) return null;
  const s = sku.trim().toUpperCase();
  if (!s) return null;
  return s.replace(/^PRD(?=[0-9A-Z]{6,})/, "");
}
