/**
 * Panion Capture — content script on walmart.ca and voila.ca.
 *
 * Tells the background worker when the page the owner is looking at has
 * finished rendering, and draws a small panel. It reads no prices itself (the
 * worker runs the shared extractor) and never holds the capture key.
 *
 * It never scrolls, clicks, paginates or navigates. The wait below is for the
 * page to finish drawing what the owner asked for, not a schedule: with no
 * change on the page, nothing is sent. "Next search" asks the worker, which
 * moves this tab only because the owner pressed the button.
 */
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  if (window.top !== window) return; // top frame only

  /** Quiet time before a page counts as drawn, and the longest wait for it. */
  const SETTLE_MS = 1500;
  const MAX_WAIT_MS = 6000;
  /** The tile selectors the extractor's DOM tier reads (bookmarklet.ts). */
  const TILE = '[data-item-id], [data-test^="fop-wrapper"]';

  let timer = null;
  let firstChangeAt = 0;
  let sentUrl = null;
  let sentCount = -1;
  let sentCaptcha = false;

  function signals() {
    const h1 = document.querySelector("h1");
    return {
      url: location.href,
      title: document.title,
      heading: h1 ? (h1.textContent || "").trim().slice(0, 120) : "",
      hasCaptcha: Boolean(
        document.querySelector('#px-captcha, [id^="px-captcha"], iframe[src*="captcha"]'),
      ),
    };
  }

  function send(msg) {
    return api.runtime
      .sendMessage(msg)
      .then((v) => {
        if (v && !v.error) render(v);
        return v;
      })
      .catch(() => null);
  }

  function settled() {
    timer = null;
    firstChangeAt = 0;
    const sig = signals();
    const count = document.querySelectorAll(TILE).length;
    // Coalesce: the same page with nothing new drawn is not sent again.
    if (sig.url === sentUrl && count <= sentCount && sig.hasCaptcha === sentCaptcha) return;
    sentUrl = sig.url;
    sentCount = count;
    sentCaptcha = sig.hasCaptcha;
    send({ type: "page", signals: sig, tileCount: count });
  }

  function onChange(mutations) {
    // Ignore our own panel redrawing.
    if (mutations && mutations.every((m) => host && (m.target === host || host.contains(m.target)))) return;
    const now = Date.now();
    if (!firstChangeAt) firstChangeAt = now;
    if (timer) clearTimeout(timer);
    // A page that never stops changing (carousels, ads) still settles.
    const wait = now - firstChangeAt > MAX_WAIT_MS ? 0 : SETTLE_MS;
    timer = setTimeout(settled, wait);
  }

  // ── Panel ────────────────────────────────────────────────────────────
  // Styled through the CSSOM, one property at a time: a retailer CSP without
  // 'unsafe-inline' strips style attributes (the bookmarklet's toast lesson).
  let host = null;
  let el = {};

  function css(node, props) {
    for (const [k, v] of Object.entries(props)) node.style.setProperty(k, v);
    return node;
  }

  function button(label, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    css(b, {
      font: "600 12px system-ui,-apple-system,sans-serif",
      padding: "6px 10px",
      "border-radius": "8px",
      border: "1px solid rgba(255,255,255,.35)",
      background: "transparent",
      color: "#fff",
      cursor: "pointer",
    });
    b.addEventListener("click", onClick);
    return b;
  }

  function build() {
    host = document.createElement("div");
    css(host, { position: "fixed", right: "16px", bottom: "16px", "z-index": "2147483647" });
    const root = host.attachShadow({ mode: "closed" });
    const box = css(document.createElement("div"), {
      font: "13px system-ui,-apple-system,sans-serif",
      color: "#fff",
      background: "#12312c",
      "border-radius": "12px",
      padding: "10px 12px",
      "box-shadow": "0 4px 20px rgba(0,0,0,.35)",
      "max-width": "320px",
      display: "flex",
      "flex-direction": "column",
      gap: "8px",
    });

    const head = css(document.createElement("div"), {
      display: "flex",
      "justify-content": "space-between",
      "align-items": "center",
      gap: "8px",
    });
    const title = css(document.createElement("strong"), { color: "#00E5C3" });
    title.textContent = "Panion";
    el.count = css(document.createElement("span"), { opacity: ".8", "font-size": "12px" });
    el.toggle = button("–", () => send({ type: "collapse", collapsed: !collapsed }));
    head.append(title, el.count, el.toggle);

    el.body = css(document.createElement("div"), {
      display: "flex",
      "flex-direction": "column",
      gap: "8px",
    });
    el.status = css(document.createElement("div"), { "font-size": "12px", "line-height": "1.35" });
    el.next = css(document.createElement("div"), { "font-size": "12px", opacity: ".9" });
    const row = css(document.createElement("div"), { display: "flex", gap: "6px", "flex-wrap": "wrap" });
    el.nextBtn = button("Next search", () => send({ type: "next" }));
    el.captureBtn = button("Capture page", () => send({ type: "capture" }));
    el.pauseBtn = button("Pause", () => send({ type: paused ? "resume" : "pause" }));
    row.append(el.nextBtn, el.captureBtn, el.pauseBtn);
    el.body.append(el.status, el.next, row);

    box.append(head, el.body);
    root.append(box);
    document.documentElement.append(host);
  }

  let paused = false;
  let collapsed = false;

  function render(v) {
    if (!host) build();
    paused = v.paused;
    collapsed = v.collapsed;
    el.body.style.setProperty("display", collapsed ? "none" : "flex");
    el.toggle.textContent = collapsed ? "+" : "–";
    el.count.textContent = `${v.queuedItems} queued`;

    let status;
    if (!v.hasToken) status = "No capture key yet. Add it in the extension's menu.";
    else if (v.paused) status = v.pauseText;
    else if (v.last) status = v.last.text;
    else status = "Captures each results page you open.";
    el.status.textContent = status;
    el.status.style.setProperty("color", v.paused || (v.last && !v.last.ok) ? "#ffb4a8" : "#fff");

    if (v.queueError) el.next.textContent = v.queueError;
    else if (v.next) {
      const why = [v.next.missing ? `${v.next.missing} missing` : "", v.next.stale ? `${v.next.stale} out of date` : ""]
        .filter(Boolean)
        .join(", ");
      el.next.textContent = `Next: "${v.next.term}" (${v.next.index} of ${v.next.total}${why ? ` · ${why}` : ""})`;
    } else el.next.textContent = "No searches left. Restart the list from the extension's menu.";

    el.nextBtn.disabled = v.paused || !v.next;
    el.nextBtn.style.setProperty("opacity", el.nextBtn.disabled ? ".4" : "1");
    el.captureBtn.disabled = v.paused || !v.hasToken;
    el.captureBtn.style.setProperty("opacity", el.captureBtn.disabled ? ".4" : "1");
    el.pauseBtn.textContent = v.paused ? "Resume" : "Pause";
  }

  new MutationObserver(onChange).observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
  onChange(null);
})();
