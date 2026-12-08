/**
 * The capture extension's decisions, kept free of browser APIs so the tests in
 * `tests/unit/capture-extension.test.ts` can run them.
 *
 * Nothing here fetches a retailer page. The extension only reads pages the
 * owner opened, and only moves to the next search when the owner presses
 * "Next search" (CLAUDE.md rule 7).
 */

/**
 * Submits per rolling hour. The server allows 120 per token
 * (`/api/capture/submit`); this leaves room for the bookmarklet on the same key.
 */
export const HOURLY_BUDGET = 100;

/** How long a product at a given price counts as already queued. */
export const SENT_TTL_MS = 12 * 60 * 60 * 1000;

/** How long a fetched search list is reused before it is fetched again. */
export const QUEUE_TTL_MS = 6 * 60 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;

/** Which capture source a hostname is, or null for anything else. */
export function sourceForHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^www\./, "");
  if (h === "walmart.ca") return "walmart";
  if (h === "voila.ca") return "voila";
  return null;
}

/**
 * Identity of a captured product at one price. A product seen again at the
 * same price is not queued twice; at a new price it is.
 */
export function itemKey(item) {
  const id = item.link || item.itemId || item.name || "";
  const price =
    item.priceText != null
      ? String(item.priceText)
      : JSON.stringify(item.price ?? item.currentPrice ?? item.priceInfo ?? null);
  return `${id}|${price}`;
}

/** Drop sent-keys older than SENT_TTL_MS. */
export function pruneSent(sent, now) {
  const out = {};
  for (const [k, at] of Object.entries(sent || {})) {
    if (now - at < SENT_TTL_MS) out[k] = at;
  }
  return out;
}

/** The items not already queued, and their keys. */
export function freshItems(items, sent) {
  const fresh = [];
  const keys = [];
  const seen = new Set();
  for (const item of items || []) {
    const k = itemKey(item);
    if (seen.has(k) || (sent && sent[k])) continue;
    seen.add(k);
    fresh.push(item);
    keys.push(k);
  }
  return { fresh, keys };
}

/** Submit timestamps still inside the last hour. */
export function recentSubmits(submits, now) {
  return (submits || []).filter((t) => now - t < HOUR_MS);
}

export function budgetLeft(submits, now) {
  return Math.max(0, HOURLY_BUDGET - recentSubmits(submits, now).length);
}

/**
 * Whether the page is a bot check rather than a store page: Walmart's
 * PerimeterX "Robot or human?" / "Verify your identity", or a Cloudflare-style
 * interstitial. On one, the extension stops and does nothing until the owner
 * presses Resume; it never touches the check itself.
 */
export function looksLikeBotWall(signals) {
  const s = signals || {};
  if (s.hasCaptcha) return true;
  let path = "";
  try {
    path = new URL(s.url).pathname;
  } catch {
    // Not a url; judge by the text alone.
  }
  if (/^\/blocked\/?$/i.test(path)) return true;
  const text = `${s.title || ""} ${s.heading || ""}`;
  return /robot or human|verify your identity|are you a (human|robot)|just a moment|access denied|attention required/i.test(
    text,
  );
}

/** Whether a fetched search list is still worth using. */
export function queueIsFresh(q, now) {
  return Boolean(q && Array.isArray(q.items) && now - q.fetchedAt < QUEUE_TTL_MS);
}

/**
 * The next search to open, from position `pos` (0-based), or null at the end.
 */
export function nextSearch(q) {
  if (!q || !Array.isArray(q.items)) return null;
  const pos = q.pos || 0;
  if (pos >= q.items.length) return null;
  return { ...q.items[pos], index: pos + 1, total: q.items.length };
}

/** Plain-language reason for a pause, as the panel shows it. */
export function pauseText(reason, detail) {
  switch (reason) {
    case "botwall":
      return "The store is asking you to prove you're human. Panion stopped. If you continue, press Resume after you're through.";
    case "budget":
      return "Hourly limit reached. Panion stopped so the store sees a normal pace. Resume later.";
    case "token":
      return "Panion rejected the capture key. Set a new one in the extension's menu.";
    case "queueFull":
      return detail || "The review queue is full. Review some captures in Panion first.";
    case "owner":
      return "Paused.";
    default:
      return detail || "Paused.";
  }
}

/**
 * The Voilà cookies Panion's Sobeys scraper sends (`VOILA_COOKIE_NAMES` in
 * `src/lib/pricing/scraper-credentials.ts`). Only these leave the browser;
 * the server drops anything else too.
 */
export const VOILA_COOKIE_NAMES = ["global_sid", "VISITORID", "language"];

/**
 * A `Cookie` header from `cookies.getAll()` results, keeping only `names`, in
 * that order, first one of each name. Null when `required` is missing.
 */
export function sessionCookieString(cookies, names = VOILA_COOKIE_NAMES, required = "global_sid") {
  const found = new Map();
  for (const c of cookies || []) {
    if (!c || !names.includes(c.name) || !c.value || found.has(c.name)) continue;
    found.set(c.name, c.value);
  }
  if (!found.has(required)) return null;
  return names
    .filter((n) => found.has(n))
    .map((n) => `${n}=${found.get(n)}`)
    .join("; ");
}

function ago(iso, now) {
  const ms = now - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "at an unknown time";
  const mins = Math.round(ms / 60000);
  if (mins < 2) return "just now";
  if (mins < 120) return `${mins} minutes ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} hours ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** One line about the saved Sobeys session, from `/api/scraper-credentials`. */
export function sessionStatusText(status, now) {
  if (!status) return null;
  if (!status.stored) {
    return status.envFallback
      ? "No Sobeys session saved from here yet. The weekly scrape uses the one set on Vercel."
      : "No Sobeys session saved. The weekly Sobeys scrape can't run until you refresh it.";
  }
  if (status.failedAt) {
    return `The Sobeys session stopped working ${ago(status.failedAt, now)}${
      status.failureReason ? ` (${status.failureReason})` : ""
    }. Refresh it.`;
  }
  const checked = status.verifiedAt ? `, last confirmed ${ago(status.verifiedAt, now)}` : "";
  return `Sobeys session saved ${ago(status.setAt, now)}${checked}.`;
}

/**
 * A Sobeys refresh that has reported nothing for this long is no longer shown
 * as running. Same figure as `PROGRESS_STALE_MS` in
 * `src/lib/pricing/scrape-progress.ts`.
 */
export const PROGRESS_STALE_MS = 15 * 60 * 1000;

/** How long a finished refresh keeps its line in the menu. */
export const PROGRESS_SHOWN_MS = 24 * 60 * 60 * 1000;

/** How long a finished refresh keeps its ✓ or ! on the icon. */
export const BADGE_SHOWN_MS = 30 * 60 * 1000;

/** How often the worker checks a running refresh. */
export const PROGRESS_POLL_MS = 10 * 1000;

const RUNNING = ["queued", "searching", "matching"];

/** Whether a refresh is under way and still reporting. */
export function progressActive(p, now) {
  return Boolean(
    p && RUNNING.includes(p.phase) && now - new Date(p.updatedAt).getTime() < PROGRESS_STALE_MS,
  );
}

function stalled(p, now) {
  return Boolean(p && RUNNING.includes(p.phase) && !progressActive(p, now));
}

function finishedWithin(p, ms, now) {
  return Boolean(p && p.finishedAt && now - new Date(p.finishedAt).getTime() < ms);
}

/** Share of the refresh done, 0-100. Matching counts as the last few percent. */
export function progressPercent(p) {
  if (!p || p.phase === "queued" || !p.searchesTotal) return 0;
  if (p.phase === "matching") return 99;
  if (p.phase === "done") return 100;
  return Math.min(98, Math.floor((p.searchesDone / p.searchesTotal) * 98));
}

/** The menu's progress line, or null when there is nothing recent to say. */
export function progressText(p, now) {
  if (!p) return null;
  if (stalled(p, now)) {
    return "The Sobeys price refresh hasn't reported for 15 minutes. Check its run in the Inngest dashboard.";
  }
  switch (p.phase) {
    case "queued":
      return "Sobeys price refresh: starting…";
    case "searching":
      return `Refreshing Sobeys prices: ${p.searchesDone} of ${p.searchesTotal} searches (${progressPercent(p)}%), started ${ago(p.startedAt, now)}.`;
    case "matching":
      return `Refreshing Sobeys prices: all ${p.searchesTotal} searches done, matching them to the catalogue…`;
    case "done": {
      if (!finishedWithin(p, PROGRESS_SHOWN_MS, now)) return null;
      const r = p.result || {};
      return `Sobeys prices refreshed ${ago(p.finishedAt, now)}: ${r.checked ?? 0} prices checked, ${r.changed ?? 0} changed, ${r.unmatched ?? 0} products not matched.`;
    }
    case "failed":
      if (!finishedWithin(p, PROGRESS_SHOWN_MS, now)) return null;
      return /^Skipped:/.test(p.error || "")
        ? `Sobeys price refresh skipped ${ago(p.finishedAt, now)}. ${p.error.replace(/^Skipped:\s*/, "")}`
        : `The Sobeys price refresh failed ${ago(p.finishedAt, now)}: ${p.error || "no reason given"}`;
    default:
      return null;
  }
}

/** What the extension icon shows: `{ text, color }`, or null to clear it. */
export function badgeFor(p, now) {
  if (progressActive(p, now)) {
    return p.phase === "queued"
      ? { text: "…", color: "#607d8b" }
      : { text: `${progressPercent(p)}%`, color: "#00897b" };
  }
  if (p && p.phase === "done" && finishedWithin(p, BADGE_SHOWN_MS, now)) {
    return { text: "✓", color: "#00897b" };
  }
  if (p && p.phase === "failed" && finishedWithin(p, BADGE_SHOWN_MS, now)) {
    return /^Skipped:/.test(p.error || "") ? null : { text: "!", color: "#b00020" };
  }
  // A stall is worth a look for a day, not forever.
  if (stalled(p, now) && now - new Date(p.updatedAt).getTime() < PROGRESS_SHOWN_MS) {
    return { text: "?", color: "#b26a00" };
  }
  return null;
}
