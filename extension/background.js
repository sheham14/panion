/**
 * Panion Capture — background worker.
 *
 * Holds the capture key; the content script and the retailer's page never see
 * it. When a store page settles, it runs the shared extractor in that page
 * (the same code as the bookmarklet), drops products already queued at the
 * same price, and posts the rest to `/api/capture/submit`, which can only
 * queue them for review. Nothing is written to a price here.
 *
 * It fetches no retailer page and opens no tab. The only navigation is in the
 * "next" handler, which runs when the owner presses "Next search".
 *
 * It also refreshes the Sobeys session the weekly scraper uses, when the owner
 * presses "Refresh Sobeys session" on voila.ca: it reads Voilà's session
 * cookies (only those) and hands them to Panion, which checks they give St.
 * John's prices before keeping them, then refreshes Sobeys prices with them.
 * While that runs, it shows progress on its icon and in the menu, read from
 * Panion every 10 seconds (an alarm wakes it if Chrome put it to sleep).
 */
import {
  BADGE_SHOWN_MS,
  PROGRESS_POLL_MS,
  badgeFor,
  budgetLeft,
  freshItems,
  looksLikeBotWall,
  nextSearch,
  pauseText,
  progressActive,
  progressPercent,
  progressText,
  pruneSent,
  queueIsFresh,
  recentSubmits,
  sessionCookieString,
  sessionStatusText,
  sourceForHost,
} from "./lib.js";

const api = globalThis.browser ?? globalThis.chrome;
const DEFAULT_ORIGIN = "https://www.panion.dev";

async function settings() {
  const s = await api.storage.local.get(["origin", "token"]);
  return {
    origin: String(s.origin || DEFAULT_ORIGIN).replace(/\/+$/, ""),
    token: s.token || null,
  };
}

const EMPTY_STATE = {
  paused: false,
  pauseReason: null,
  pauseDetail: null,
  sent: {},
  submits: [],
  queuedItems: 0,
  last: null,
  queues: {},
  collapsed: false,
  // The Sobeys session: Panion's status for it, and the last refresh's result.
  // Never the cookie itself.
  sessionStatus: null,
  sessionResult: null,
  // The Sobeys price refresh's progress, as Panion last reported it.
  progress: null,
};

async function loadState() {
  const s = await api.storage.local.get("state");
  return { ...EMPTY_STATE, ...(s.state || {}) };
}

async function saveState(state) {
  await api.storage.local.set({ state });
}

// Messages from two tabs can arrive together; handle them one at a time so
// neither overwrites the other's state.
let lock = Promise.resolve();
function serial(fn) {
  const run = lock.then(fn, fn);
  lock = run.catch(() => {});
  return run;
}

function pause(state, reason, detail) {
  state.paused = true;
  state.pauseReason = reason;
  state.pauseDetail = detail || null;
}

async function view(state, source) {
  const { token } = await settings();
  const q = source ? state.queues[source] : null;
  return {
    source,
    hasToken: Boolean(token),
    paused: state.paused,
    pauseReason: state.pauseReason,
    pauseText: state.paused ? pauseText(state.pauseReason, state.pauseDetail) : null,
    last: state.last,
    queuedItems: state.queuedItems,
    budgetLeft: budgetLeft(state.submits, Date.now()),
    collapsed: state.collapsed,
    next: nextSearch(q),
    queueError: q && q.error ? q.error : null,
    storeName: q && q.storeName ? q.storeName : null,
    session: source === "voila" ? sessionView(state) : null,
    progress: progressText(state.progress, Date.now()),
    progressActive: progressActive(state.progress, Date.now()),
    progressPercent: progressPercent(state.progress),
  };
}

// ── Sobeys refresh progress: the icon badge and the polling behind it ──────

const PROGRESS_ALARM = "panion-progress";
const BADGE_ALARM = "panion-badge";
let pollTimer = null;

async function updateBadge(state) {
  const b = badgeFor(state.progress, Date.now());
  await api.action.setBadgeText({ text: b ? b.text : "" });
  if (b) await api.action.setBadgeBackgroundColor({ color: b.color });
}

/**
 * Keep checking while a refresh runs: a 10 s timer while the worker is
 * awake, and a 30 s alarm that wakes it if Chrome stopped it. Once it ends,
 * one alarm clears the ✓ or ! later.
 */
async function schedule(state) {
  const now = Date.now();
  if (progressActive(state.progress, now)) {
    if (!pollTimer) {
      pollTimer = setTimeout(() => {
        pollTimer = null;
        poll();
      }, PROGRESS_POLL_MS);
    }
    if (!(await api.alarms.get(PROGRESS_ALARM))) {
      await api.alarms.create(PROGRESS_ALARM, { periodInMinutes: 0.5 });
    }
    return;
  }
  await api.alarms.clear(PROGRESS_ALARM);
  const finished = state.progress && state.progress.finishedAt;
  if (finished) {
    const when = new Date(finished).getTime() + BADGE_SHOWN_MS + 1000;
    if (when > now) await api.alarms.create(BADGE_ALARM, { when });
  }
}

function poll() {
  return serial(async () => {
    const state = await loadState();
    await loadSessionStatus(state);
    await saveState(state);
    await updateBadge(state);
    await schedule(state);
  }).catch(() => {});
}

api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === PROGRESS_ALARM) poll();
  if (alarm.name === BADGE_ALARM) {
    serial(async () => updateBadge(await loadState())).catch(() => {});
  }
});

function sessionView(state) {
  const st = state.sessionStatus;
  return {
    status: st ? st.error || sessionStatusText(st.voila, Date.now()) : null,
    // A result is news for a few minutes, not every time the menu opens.
    result:
      state.sessionResult && Date.now() - (state.sessionResult.at || 0) < 10 * 60 * 1000
        ? state.sessionResult
        : null,
  };
}

/** Panion's error text, whichever shape the route answered with. */
function errorText(body, status) {
  const e = body && body.error;
  return (e && (e.message || (typeof e === "string" ? e : null))) || `Panion answered ${status}.`;
}

/** Panion's record of the saved Sobeys session (never the cookie). */
async function loadSessionStatus(state) {
  const { origin } = await settings();
  try {
    const res = await fetch(`${origin}/api/scraper-credentials`, { credentials: "include" });
    if (res.status === 401 || res.status === 403) {
      state.sessionStatus = { error: `Sign in to Panion at ${origin} as the owner to manage the Sobeys session.` };
      return;
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(errorText(body, res.status));
    state.sessionStatus = {
      voila: (body.credentials || []).find((c) => c.source === "voila") || null,
    };
    state.progress = (body.progress && body.progress.sobeys) || null;
  } catch (e) {
    state.sessionStatus = {
      error: `Could not load the Sobeys session status (${e && e.message ? e.message : e}).`,
    };
  }
}

/** Voilà's session cookies as the browser would send them to voila.ca. */
async function readVoilaCookies() {
  for (const url of ["https://voila.ca/", "https://www.voila.ca/"]) {
    const value = sessionCookieString(await api.cookies.getAll({ url }));
    if (value) return value;
  }
  return null;
}

/**
 * Hand the Sobeys session to Panion. Panion runs one test search with it and
 * keeps it only if the prices are St. John's ones, so a wrong-region session
 * never replaces a working one.
 */
async function refreshSession(state) {
  const value = await readVoilaCookies();
  if (!value) {
    state.sessionResult = {
      ok: false,
      text: "No Voilà session found in this browser. Load voila.ca, choose the St. John's store, then try again.",
    };
    return;
  }
  const { origin } = await settings();
  let res;
  let body = {};
  try {
    res = await fetch(`${origin}/api/scraper-credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "voila", value }),
      credentials: "include",
    });
    body = await res.json().catch(() => ({}));
  } catch {
    state.sessionResult = { ok: false, text: `Could not reach Panion at ${origin}.` };
    return;
  }
  if (res.status === 401 || res.status === 403) {
    state.sessionResult = {
      ok: false,
      text: `Sign in to Panion at ${origin} as the owner in this browser, then try again.`,
    };
    return;
  }
  state.sessionResult = res.ok
    ? { ok: true, text: body.message || "Sobeys session saved." }
    : { ok: false, text: errorText(body, res.status) };
  await loadSessionStatus(state);
}

/** Run the extractor in the page, exactly as the bookmarklet would. */
async function extract(tabId) {
  const results = await api.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    world: "MAIN",
    files: ["extractor.js"],
  });
  return results && results[0] ? results[0].result : null;
}

async function capture(state, tabId, manual) {
  const { origin, token } = await settings();
  if (!token) {
    state.last = { ok: false, text: "No capture key set. Add one in the extension's menu." };
    return;
  }

  let payload;
  try {
    payload = await extract(tabId);
  } catch (e) {
    state.last = { ok: false, text: `Could not read this page (${e && e.message ? e.message : e}).` };
    return;
  }
  if (!payload) {
    state.last = { ok: false, text: "Could not read this page." };
    return;
  }

  const now = Date.now();
  let body;
  if (payload.items && payload.items.length) {
    state.sent = pruneSent(state.sent, now);
    const { fresh, keys } = freshItems(payload.items, state.sent);
    if (!fresh.length) {
      if (manual) state.last = { ok: true, text: "Everything on this page is already queued." };
      return;
    }
    body = { token, capture: { ...payload, items: fresh } };
    body.keys = keys;
  } else {
    // A page with no products is only sent when the owner asks: its diagnostic
    // is how a broken extractor gets fixed (CLAUDE.md rule 9). Sent passively,
    // every home page and cart would land in the review queue.
    if (!manual) return;
    body = { token, capture: payload };
  }

  if (budgetLeft(state.submits, now) <= 0) {
    pause(state, "budget");
    return;
  }

  const keys = body.keys || [];
  delete body.keys;

  let res;
  let resBody = {};
  try {
    res = await fetch(`${origin}/api/capture/submit`, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify(body),
      credentials: "omit",
    });
    resBody = await res.json().catch(() => ({}));
  } catch {
    state.last = { ok: false, text: `Could not reach Panion at ${origin}.` };
    return;
  }

  if (res.status === 401) return pause(state, "token");
  if (res.status === 409) return pause(state, "queueFull", resBody.error);
  if (res.status === 429) return pause(state, "budget");
  if (!res.ok) {
    state.last = { ok: false, text: resBody.error || `Panion answered ${res.status}.` };
    return;
  }

  state.submits = [...recentSubmits(state.submits, now), now];
  if (resBody.diagnostic) {
    state.last = { ok: false, text: "No products found. A diagnostic was queued for review." };
    return;
  }
  for (const k of keys) state.sent[k] = now;
  state.queuedItems += resBody.items || 0;
  state.last = {
    ok: true,
    text: `Queued ${resBody.items} products (${resBody.pending} waiting for review).`,
  };
}

/**
 * The search list for a source, from Panion's worklist. Authenticated by the
 * owner's Panion sign-in in this browser, not by the capture key, which can
 * only queue captures.
 */
async function loadQueue(state, source, refresh) {
  const now = Date.now();
  const have = state.queues[source];
  if (!refresh && queueIsFresh(have, now)) return;

  const { origin } = await settings();
  try {
    const res = await fetch(
      `${origin}/api/capture/worklist?source=${encodeURIComponent(source)}&view=queue`,
      { credentials: "include" },
    );
    if (res.status === 401 || res.status === 403) {
      state.queues[source] = {
        fetchedAt: now,
        items: [],
        pos: 0,
        error: `Sign in to Panion at ${origin} in this browser to load the search list.`,
      };
      return;
    }
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    state.queues[source] = {
      fetchedAt: now,
      items: (body.queue || []).map((l) => ({
        term: l.term,
        url: l.url,
        missing: l.missing,
        stale: l.stale,
      })),
      // A refresh restarts the list; a re-fetch after it went old keeps place.
      pos: refresh || !have ? 0 : Math.min(have.pos || 0, (body.queue || []).length),
      storeName: body.storeName || null,
      error: null,
    };
  } catch (e) {
    state.queues[source] = {
      ...(have || { items: [], pos: 0 }),
      fetchedAt: have ? have.fetchedAt : 0,
      error: `Could not load the search list (${e && e.message ? e.message : e}).`,
    };
  }
}

async function handle(msg, sender) {
  const tabId = sender.tab ? sender.tab.id : null;
  const url = sender.tab ? sender.tab.url : msg.url;
  let source = msg.source || null;
  if (!source && url) {
    try {
      source = sourceForHost(new URL(url).hostname);
    } catch {
      source = null;
    }
  }

  const state = await loadState();

  switch (msg.type) {
    case "page": {
      if (looksLikeBotWall(msg.signals)) {
        if (state.pauseReason !== "botwall") pause(state, "botwall");
      } else if (!state.paused && tabId != null && msg.tileCount > 0) {
        await capture(state, tabId, false);
      }
      if (source) await loadQueue(state, source, false);
      break;
    }
    case "capture": {
      if (!state.paused && tabId != null) await capture(state, tabId, true);
      break;
    }
    case "next": {
      // The one navigation the extension makes, and only on the owner's press.
      if (state.paused || tabId == null || !source) break;
      await loadQueue(state, source, false);
      const q = state.queues[source];
      const n = nextSearch(q);
      if (n) {
        q.pos = n.index;
        await api.tabs.update(tabId, { url: n.url });
      }
      break;
    }
    case "pause":
      pause(state, "owner");
      break;
    case "resume":
      state.paused = false;
      state.pauseReason = null;
      state.pauseDetail = null;
      break;
    case "keySaved":
      // A new key lifts only the pause the old key caused.
      if (state.pauseReason === "token") {
        state.paused = false;
        state.pauseReason = null;
        state.pauseDetail = null;
      }
      break;
    case "collapse":
      state.collapsed = Boolean(msg.collapsed);
      break;
    case "restartQueue":
      if (source) await loadQueue(state, source, true);
      break;
    case "sessionStatus":
      if (source === "voila") await loadSessionStatus(state);
      break;
    case "progress":
      // From the menu while it is open, on any tab.
      await loadSessionStatus(state);
      break;
    case "refreshSession":
      // Only from the menu, on the owner's press, on a voila.ca tab.
      if (source === "voila") {
        await refreshSession(state);
        if (state.sessionResult) state.sessionResult.at = Date.now();
      }
      break;
    case "resetCounts":
      state.queuedItems = 0;
      state.last = null;
      break;
    case "state":
    default:
      if (source) await loadQueue(state, source, false);
      break;
  }

  await saveState(state);
  await updateBadge(state);
  await schedule(state);
  return view(state, source);
}

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Only this extension's own pages and content scripts.
  if (sender.id !== api.runtime.id) return false;
  serial(() => handle(msg || {}, sender))
    .then(sendResponse)
    .catch((e) => sendResponse({ error: String(e && e.message ? e.message : e) }));
  return true;
});
