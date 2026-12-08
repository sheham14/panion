/**
 * Panion Capture — menu. Sets the Panion address and capture key, and shows
 * what the worker is doing. The key goes to extension storage and from there
 * only to Panion's submit endpoint.
 */
import { sourceForHost } from "./lib.js";

/** How often the open menu re-reads a running Sobeys refresh. */
const MENU_POLL_MS = 3000;
let menuPoll = null;

const api = globalThis.browser ?? globalThis.chrome;
const DEFAULT_ORIGIN = "https://www.panion.dev";
const $ = (id) => document.getElementById(id);

async function activeSource() {
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    return tab && tab.url ? sourceForHost(new URL(tab.url).hostname) : null;
  } catch {
    return null;
  }
}

async function send(type) {
  const source = await activeSource();
  const v = await api.runtime.sendMessage({ type, source });
  show(v, source);
}

function show(v, source) {
  if (!v || v.error) {
    $("status").textContent = (v && v.error) || "The extension did not answer.";
    return;
  }
  const lines = [];
  lines.push(v.hasToken ? `${v.queuedItems} products queued.` : "No capture key yet.");
  lines.push(`${v.budgetLeft} captures left this hour.`);
  if (v.paused) lines.push(v.pauseText);
  else if (v.last) lines.push(v.last.text);
  if (!source) lines.push("Open walmart.ca or voila.ca to capture.");
  else if (v.queueError) lines.push(v.queueError);
  else if (v.next) lines.push(`Next search: "${v.next.term}" (${v.next.index} of ${v.next.total}).`);
  $("status").textContent = lines.join(" ");
  $("resume").hidden = !v.paused;
  $("restart").disabled = !source;

  $("progressBox").hidden = !v.progress;
  $("progress").textContent = v.progress || "";
  $("progressBar").hidden = !v.progressActive;
  if (typeof v.progressPercent === "number") $("progressBar").value = v.progressPercent;
  if (v.progressActive && !menuPoll) menuPoll = setInterval(() => send("progress"), MENU_POLL_MS);
  if (!v.progressActive && menuPoll) {
    clearInterval(menuPoll);
    menuPoll = null;
  }

  $("session").hidden = !v.session;
  if (v.session) {
    $("sessionStatus").textContent = v.session.status || "";
    const r = v.session.result;
    $("sessionResult").textContent = r ? r.text : "";
    $("sessionResult").className = r ? (r.ok ? "ok" : "bad") : "";
  }
}

async function init() {
  const s = await api.storage.local.get(["origin", "token"]);
  const origin = s.origin || DEFAULT_ORIGIN;
  $("origin").value = origin;
  $("token").placeholder = s.token ? "A key is saved. Paste a new one to replace it." : "Paste a key from /admin/import";
  $("review").href = `${origin.replace(/\/+$/, "")}/admin/import`;
  await send("state");
  await send("progress");
}

$("settings").addEventListener("submit", async (e) => {
  e.preventDefault();
  const origin = ($("origin").value || DEFAULT_ORIGIN).trim().replace(/\/+$/, "");
  const update = { origin };
  const token = $("token").value.trim();
  if (token) update.token = token;
  await api.storage.local.set(update);
  $("token").value = "";
  $("saved").textContent = token ? "Saved, with the new key." : "Saved.";
  if (token) await send("keySaved");
  await init();
});

$("resume").addEventListener("click", () => send("resume"));
$("restart").addEventListener("click", () => send("restartQueue"));
$("reset").addEventListener("click", () => send("resetCounts"));
$("refreshSession").addEventListener("click", async () => {
  $("refreshSession").disabled = true;
  $("sessionResult").className = "";
  $("sessionResult").textContent = "Checking with Panion…";
  try {
    await send("refreshSession");
  } finally {
    $("refreshSession").disabled = false;
  }
});

init();
