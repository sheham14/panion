"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  Download,
  ExternalLink,
  Inbox,
  Loader2,
  Trash2,
} from "lucide-react";
import { bookmarkletHref as buildBookmarkletHref } from "@/lib/capture/bookmarklet";
import { requiredChainFor } from "@/lib/capture/source-store";

type Store = { id: string; name: string; chain: string };

type PendingBatch = {
  id: string;
  source: string;
  url: string | null;
  itemCount: number;
  capturedAt: string | null;
  createdAt: string;
};

type WorklistRow = {
  category: string;
  missing: number;
  stale: number;
  covered: number;
  links: { term: string; missing: number; stale: number; examples: string[]; url: string }[];
};

type PreviewRow = {
  index: number;
  productId: string;
  matchedName: string | null;
  matchedSize: string | null;
  capturedName: string | null;
  price: number;
  existingPrice: number | null;
  via: string;
  suspicious: boolean;
  verdict?: "same" | "different" | "unsure";
  verdictReason?: string;
  /** Matched by the retailer's own id, small price move: no reading needed. */
  safeRefresh?: boolean;
  /** Already written from this capture by "Apply safe refreshes". */
  alreadyApplied?: boolean;
};

type CreationRow = {
  index: number;
  name: string;
  brand: string | null;
  size: string | null;
  group: string | null;
  category: string | null;
  price: number;
  imageUrl: string | null;
};

/**
 * A proposed new product as the reviewer has it now. Every creation shown is
 * sent back on import, edited or not, so the server writes what was read
 * instead of asking the model to group it a second time.
 */
type Draft = { skip: boolean; name: string; brand: string; size: string; group: string };

const GROUP_RE = /^([a-z0-9]+(-[a-z0-9]+)*)?$/;

function draftFor(c: CreationRow): Draft {
  return { skip: false, name: c.name, brand: c.brand ?? "", size: c.size ?? "", group: c.group ?? "" };
}

function draftProblem(d: Draft): string | null {
  if (d.skip) return null;
  if (d.name.trim().length < 2) return "Name is empty";
  if (!GROUP_RE.test(d.group.trim())) return "Group: lowercase words joined by hyphens";
  return null;
}

type Unresolved = {
  index: number;
  name: string | null;
  barcode: string | null;
  reason?: "no_match" | "duplicate_product";
  collidedWith?: string | null;
};

type PreviewResponse = {
  dryRun: boolean;
  store: { id: string; name: string };
  submitted: number;
  resolved: number;
  preview: PreviewRow[];
  unresolved: Unresolved[];
  creations: CreationRow[];
  /** Groups the catalogue already uses, offered while editing. */
  groups?: string[];
  created?: number;
  accepted?: number;
  updated?: number;
};

/**
 * Paste-and-review import.
 *
 * The review step is not ceremony. Captures from Walmart and Voilà carry no
 * barcode, so every match is name-and-size — the same path that once matched a
 * bag of chicken nuggets to a pack of chicken breasts and showed it as a 2.7x
 * saving. Nothing is written until a human has looked at what it matched to.
 */
export default function ImportClient({
  stores,
  bookmarkletHref,
  origin,
  hasToken,
  tokenHint,
  tokenLastUsedAt,
  pendingBatches,
  worklist,
  worklistStoreName,
}: {
  stores: Store[];
  bookmarkletHref: string;
  origin: string | null;
  hasToken: boolean;
  tokenHint: string | null;
  tokenLastUsedAt: string | null;
  pendingBatches: PendingBatch[];
  worklist: WorklistRow[];
  worklistStoreName: string | null;
}) {
  const [storeId, setStoreId] = useState(stores[0]?.id ?? "");
  const [rows, setRows] = useState<WorklistRow[]>(worklist);
  const [rowsStoreName, setRowsStoreName] = useState<string | null>(
    worklistStoreName,
  );

  /*
   * The worklist belongs to the store being captured, and only the dropdown
   * knows which that is. Rendering it once on the server used whichever store
   * sorted first — which is Colemans, a store with no prices and no search
   * path, so the panel was empty of meaning on every visit.
   */
  useEffect(() => {
    if (!storeId) return;
    let cancelled = false;
    fetch(`/api/capture/worklist?storeId=${encodeURIComponent(storeId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d) return;
        setRows(d.rows ?? []);
        setRowsStoreName(d.storeName ?? null);
      })
      .catch(() => {
        /* leave the last good worklist in place */
      });
    return () => {
      cancelled = true;
    };
  }, [storeId]);
  const [batches, setBatches] = useState<PendingBatch[]>(pendingBatches);
  const [activeBatch, setActiveBatch] = useState<string | null>(null);
  const [freshToken, setFreshToken] = useState<string | null>(null);
  const [keyCopied, setKeyCopied] = useState(false);
  // On by default: a capture that can only price what the catalogue already
  // holds is capped at one chain's assortment.
  // Off until the reviewer asks: adding products is the one step here that
  // can't be undone by the next capture, and a duplicate splits a product's
  // prices across two rows.
  const [addNew, setAddNew] = useState(false);

  // Only the hash is stored server-side, so an armed href can only be built
  // here, in the moment a token is minted.
  const armedHref = useMemo(
    () =>
      freshToken && origin
        ? buildBookmarkletHref({ token: freshToken, origin })
        : bookmarkletHref,
    [freshToken, origin, bookmarkletHref],
  );

  /*
   * React DOM sanitizes any `javascript:` href it renders, replacing it with a
   * URL that throws "React has blocked a javascript: URL as a security
   * precaution" — which would silently break the dragged bookmark. Setting the
   * attribute imperatively, with no `href` prop in the JSX, keeps React's hands
   * off it.
   */
  const bookmarkletRef = useCallback(
    (el: HTMLAnchorElement | null) => {
      el?.setAttribute("href", armedHref);
    },
    [armedHref],
  );
  const [raw, setRaw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [imported, setImported] = useState<PreviewResponse | null>(null);
  const [skipped, setSkipped] = useState<number[]>([]);
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
  /** Result of the last "Apply safe refreshes", shown above the preview. */
  const [safeApplied, setSafeApplied] = useState<{ updated: number; accepted: number } | null>(null);

  async function generateToken() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/capture/token", { method: "POST" });
      const body = await res.json();
      if (!res.ok) {
        setError(body?.error ?? `Request failed (${res.status})`);
        return;
      }
      setFreshToken(body.token);
      setKeyCopied(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  }

  async function refreshBatches() {
    const res = await fetch("/api/capture/batches");
    if (!res.ok) return;
    const body = await res.json();
    setBatches(body.batches ?? []);
  }

  async function discardBatch(batchId: string) {
    setBusy(true);
    try {
      const res = await fetch("/api/capture/batches", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batchId }),
      });
      if (res.ok) {
        setBatches((b) => b.filter((x) => x.id !== batchId));
        if (activeBatch === batchId) {
          setActiveBatch(null);
          setPreview(null);
        }
      }
    } finally {
      setBusy(false);
    }
  }

  /**
   * The store a batch must be imported into, when its source pins one.
   * Returns null when the source is unconstrained or no such store is available
   * to this user.
   */
  function storeForBatch(batch: PendingBatch): string | null {
    const chain = requiredChainFor(batch.source);
    if (!chain) return null;
    return (
      stores.find((s) => s.chain.toLowerCase() === chain.toLowerCase())?.id ??
      null
    );
  }

  /** Open a queued capture for review, with its store already selected. */
  function reviewBatch(batch: PendingBatch) {
    const pinned = storeForBatch(batch);
    if (pinned) setStoreId(pinned);
    // Passed explicitly rather than read back from state, which has not
    // updated yet in this tick.
    send(true, batch.id, pinned ?? storeId);
  }

  async function send(
    dryRun: boolean,
    batchId?: string | null,
    storeIdOverride?: string,
    onlySafeRefreshes = false,
  ) {
    setBusy(true);
    setError(null);
    const useBatch = batchId ?? activeBatch;
    try {
      const res = await fetch("/api/capture/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storeId: storeIdOverride ?? storeId,
          dryRun,
          // A queued capture and pasted text are mutually exclusive.
          ...(useBatch ? { batchId: useBatch } : { capture: raw }),
          // Rows the reviewer unticked never reach the writer.
          skipIndexes: dryRun ? [] : skipped,
          createUnmatched: addNew,
          onlySafeRefreshes,
          ...(!dryRun && addNew && preview
            ? {
                creationEdits: preview.creations.map((c) => {
                  const d = drafts[c.index] ?? draftFor(c);
                  return {
                    index: c.index,
                    skip: d.skip,
                    name: d.name.trim(),
                    brand: d.brand,
                    size: d.size,
                    group: d.group.trim(),
                  };
                }),
              }
            : {}),
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        setError(body?.error ?? `Request failed (${res.status})`);
        return;
      }
      if (onlySafeRefreshes) {
        // The batch stays queued: re-preview it, so the applied rows show as
        // done and the rest are left for review.
        setSafeApplied({ updated: body.updated ?? 0, accepted: body.accepted ?? 0 });
        await send(true, useBatch, storeIdOverride);
        return;
      }
      if (dryRun) {
        setPreview(body);
        setImported(null);
        if (useBatch) setActiveBatch(useBatch);
        // Suspicious rows start unticked — opt in to writing them, not out.
        // That now includes anything the verifier called different or unsure,
        // which is where a plausible-looking wrong match shows up.
        // Rows already applied from this capture are never written again.
        const auto = (body.preview as PreviewRow[])
          .filter(
            (r) =>
              r.alreadyApplied ||
              r.suspicious ||
              (r.verdict && r.verdict !== "same"),
          )
          .map((r) => r.index);
        // Re-previewing the same capture (after "Apply safe refreshes", or
        // Review pressed again) keeps the rows the reviewer unticked. Losing
        // them re-ticked rows a person had already rejected.
        const sameCapture = Boolean(useBatch) && useBatch === activeBatch;
        setSkipped((prev) => [...new Set([...(sameCapture ? prev : []), ...auto])]);
        // Same rule for edits to proposed products: kept across a re-preview
        // of the same capture, fresh for a different one.
        setDrafts((prev) =>
          Object.fromEntries(
            (body.creations as CreationRow[]).map((c) => [
              c.index,
              (sameCapture ? prev[c.index] : undefined) ?? draftFor(c),
            ]),
          ),
        );
      } else {
        setImported(body);
        setSafeApplied(null);
        setPreview(null);
        setRaw("");
        // An imported batch has left the queue.
        if (useBatch) {
          setBatches((b) => b.filter((x) => x.id !== useBatch));
          setActiveBatch(null);
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  }

  const toggle = (index: number) =>
    setSkipped((s) =>
      s.includes(index) ? s.filter((i) => i !== index) : [...s, index],
    );

  const willWrite = preview
    ? preview.preview.filter((r) => !skipped.includes(r.index)).length
    : 0;

  // Safe refreshes still to apply. Only offered for a queued capture: the
  // batch is what lets the rest wait for review afterwards.
  const safePending = preview
    ? preview.preview.filter(
        (r) => r.safeRefresh && !r.alreadyApplied && !skipped.includes(r.index),
      ).length
    : 0;

  /*
   * Unticking a match now says "different product" rather than "discard", so
   * each unticked row becomes a new catalogue entry on top of the ones the
   * preview already listed. Counted here so the button tells the truth before
   * it is pressed.
   */
  // Nothing is created unless the box is ticked, and a row already applied
  // is the live product, never a new one.
  const willCreate = preview && addNew
    ? preview.creations.filter((c) => !drafts[c.index]?.skip).length +
      preview.preview.filter(
        (r) =>
          skipped.includes(r.index) &&
          !r.alreadyApplied &&
          !preview.creations.some((c) => c.index === r.index),
      ).length
    : 0;

  const draftProblems = preview
    ? preview.creations.filter((c) => drafts[c.index] && draftProblem(drafts[c.index])).length
    : 0;
  const knownGroups = useMemo(() => new Set(preview?.groups ?? []), [preview]);
  const editDraft = (index: number, patch: Partial<Draft>) =>
    setDrafts((d) => ({ ...d, [index]: { ...d[index], ...patch } }));

  // Rows that found nothing are routine; rows that collided with an already
  // claimed product are a warning about the match that won.
  const unresolved = preview?.unresolved ?? [];
  const collided = unresolved.filter((u) => u.reason === "duplicate_product");
  const noMatch = unresolved.filter((u) => u.reason !== "duplicate_product");

  return (
    <div className="max-w-3xl mx-auto px-4 py-8">
      <h1 className="text-[22px] font-semibold text-[#111] dark:text-[#e0e0e0]">
        Import prices
      </h1>
      <p className="text-[13px] text-[#888] mt-1">
        Capture a store&apos;s search results in your browser, review what each row
        matched to, import.
      </p>

      {/* ── Step 1: the bookmarklet ─────────────────────────────── */}
      <section className="mt-6 p-4 rounded-[12px] border border-[#ebebeb] dark:border-[#2e3538]">
        <p className="text-[13px] font-medium text-[#111] dark:text-[#e0e0e0]">
          1. Install the capture button
        </p>
        <p className="text-[12px] text-[#888] mt-1">
          {freshToken
            ? "Drag this to your bookmarks bar now — it carries the key generated below."
            : "Drag this to your bookmarks bar. Generate a key first if you want captures to arrive here automatically."}
        </p>
        <a
          ref={bookmarkletRef}
          onClick={(e) => e.preventDefault()}
          draggable
          className="inline-flex items-center gap-2 mt-3 px-3.5 py-2 rounded-[10px] bg-[#00E5C3] text-[#004d40] text-[13px] font-semibold cursor-grab active:cursor-grabbing"
        >
          <Download size={14} />
          Capture → Panion
        </a>

        {/*
          Auto-submit removes the copy/paste round trip, not the review step.
          Captures land in the queue below and still need a human to confirm
          what each row matched to.
        */}
        <div className="mt-4 pt-3 border-t border-[#ebebeb] dark:border-[#2e3538]">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-[12px] font-medium text-[#111] dark:text-[#e0e0e0]">
                Auto-submit key
              </p>
              <p className="text-[11px] text-[#aaa] mt-0.5">
                {hasToken && !freshToken
                  ? `A key ending ${tokenHint} is active${
                      tokenLastUsedAt
                        ? `, last used ${new Date(tokenLastUsedAt).toLocaleString()}`
                        : " and has never been used"
                    }. Generating a new one revokes it.`
                  : "Lets the button send captures straight here. It can only queue captures for review — never write a price."}
              </p>
            </div>
            <button
              onClick={generateToken}
              disabled={busy}
              className="flex-shrink-0 px-3 py-1.5 rounded-[8px] border border-[#ebebeb] dark:border-[#2e3538] text-[12px] text-[#111] dark:text-[#e0e0e0] disabled:opacity-40"
            >
              {hasToken ? "Regenerate" : "Generate"}
            </button>
          </div>

          {freshToken && (
            <p className="mt-2 text-[11px] text-[#0a7a62] dark:text-[#00E5C3]">
              New key generated and baked into the button above.{" "}
              <strong>Re-drag it to your bookmarks bar now</strong> — the old
              bookmark no longer works, and the key is not shown again.
            </p>
          )}

          {/* The capture extension takes the same key, pasted into its menu. */}
          {freshToken && (
            <button
              onClick={() => {
                void navigator.clipboard
                  .writeText(freshToken)
                  .then(() => setKeyCopied(true))
                  .catch(() => window.prompt("Copy this key into the extension:", freshToken));
              }}
              className="mt-2 px-3 py-1.5 rounded-[8px] border border-[#ebebeb] dark:border-[#2e3538] text-[12px] text-[#111] dark:text-[#e0e0e0]"
            >
              {keyCopied ? "Key copied" : "Copy key for the extension"}
            </button>
          )}

          {/*
            The endpoint is worth showing: it comes from the host you loaded
            this page on, and a capture posted at the wrong one fails in a way
            the retailer's page cannot report back.
          */}
          <p className="mt-2 text-[11px] text-[#aaa]">
            Captures post to{" "}
            <code className="font-mono">{origin ?? "(unknown)"}</code>. Load this
            page on the address you actually use, so the bookmark is armed with
            it.
          </p>
        </div>

        <p className="text-[11px] text-[#aaa] mt-3">
          Then: search on walmart.ca or voila.ca and click the button. With a key
          it queues below; without one it copies to your clipboard to paste.
        </p>
      </section>

      {/* ── The review queue ────────────────────────────────────── */}
      {batches.length > 0 && (
        <section className="mt-4 p-4 rounded-[12px] border border-[#00E5C3] dark:border-[#00E5C3]/40">
          <div className="flex items-center justify-between">
            <p className="text-[13px] font-medium text-[#111] dark:text-[#e0e0e0] flex items-center gap-2">
              <Inbox size={14} />
              {batches.length} capture{batches.length === 1 ? "" : "s"} waiting
              for review
            </p>
            <button
              onClick={refreshBatches}
              className="text-[11px] text-[#888] underline"
            >
              Refresh
            </button>
          </div>
          <div className="mt-3 flex flex-col gap-1.5">
            {batches.map((b) => (
              <div
                key={b.id}
                className={`flex items-center gap-3 px-3 py-2 rounded-[10px] border ${
                  activeBatch === b.id
                    ? "border-[#00E5C3] bg-[#00E5C3]/5"
                    : "border-[#ebebeb] dark:border-[#2e3538]"
                }`}
              >
                <div className="min-w-0 flex-1">
                  <p className="text-[12px] text-[#111] dark:text-[#e0e0e0] truncate">
                    {b.source} — {b.itemCount} product
                    {b.itemCount === 1 ? "" : "s"}
                    {b.itemCount === 0 ? " (diagnostic)" : ""}
                    {(() => {
                      const pinned = storeForBatch(b);
                      const name = stores.find((s) => s.id === pinned)?.name;
                      return name ? (
                        <span className="text-[#0a7a62] dark:text-[#00E5C3]">
                          {" → "}
                          {name}
                        </span>
                      ) : null;
                    })()}
                  </p>
                  <p className="text-[11px] text-[#aaa] truncate">
                    {b.url ?? "unknown page"} ·{" "}
                    {new Date(b.capturedAt ?? b.createdAt).toLocaleString()}
                  </p>
                </div>
                <button
                  onClick={() => reviewBatch(b)}
                  disabled={busy || b.itemCount === 0}
                  className="flex-shrink-0 px-3 py-1.5 rounded-[8px] bg-[#00E5C3] text-[#004d40] text-[12px] font-semibold disabled:opacity-40"
                >
                  Review
                </button>
                <button
                  onClick={() => discardBatch(b.id)}
                  disabled={busy}
                  title="Discard"
                  className="flex-shrink-0 p-1.5 rounded-[8px] text-[#888] hover:text-[#b91c1c] disabled:opacity-40"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* ── What to capture next ────────────────────────────────── */}
      {rows.length > 0 && (
        <section className="mt-4 p-4 rounded-[12px] border border-[#ebebeb] dark:border-[#2e3538]">
          <p className="text-[13px] font-medium text-[#111] dark:text-[#e0e0e0]">
            What to capture next
            {rowsStoreName ? ` for ${rowsStoreName}` : ""}
          </p>
          <p className="text-[12px] text-[#888] mt-1">
            Searches are built from the products actually missing a price here,
            or priced more than a week ago, not from generic category terms — so
            each one has something to match against. Other chains&apos; store brands are excluded; they cannot be
            stocked here.
          </p>
          <div className="mt-3 flex flex-col gap-2">
            {rows.map((row) => (
              <details
                key={row.category}
                className="rounded-[10px] border border-[#ebebeb] dark:border-[#2e3538] px-3 py-2"
              >
                <summary className="text-[12px] text-[#111] dark:text-[#e0e0e0] cursor-pointer">
                  {row.category.replace(/_/g, " ")} —{" "}
                  <strong>{row.missing}</strong> missing, <strong>{row.stale}</strong>{" "}
                  out of date, {row.covered} covered
                </summary>
                <div className="mt-2 flex flex-col gap-1">
                  {row.links.map((l) => (
                    <a
                      key={l.term}
                      href={l.url}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="flex items-center gap-2 px-2 py-1.5 rounded-[8px] border border-[#ebebeb] dark:border-[#2e3538] hover:border-[#00E5C3]"
                    >
                      <span className="text-[11px] font-medium text-[#111] dark:text-[#e0e0e0] flex-shrink-0">
                        {l.term}
                      </span>
                      <span className="text-[10px] text-[#aaa] truncate flex-1">
                        {[
                          l.missing ? `${l.missing} missing` : null,
                          l.stale ? `${l.stale} out of date` : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}{" "}
                        · e.g. {l.examples.join("; ")}
                      </span>
                      <ExternalLink size={10} className="flex-shrink-0 text-[#888]" />
                    </a>
                  ))}
                  {row.links.length === 0 && (
                    <span className="text-[11px] text-[#aaa]">
                      No search link for this chain — search manually.
                    </span>
                  )}
                </div>
              </details>
            ))}
          </div>
        </section>
      )}

      {/* ── Step 2: paste ───────────────────────────────────────── */}
      <section className="mt-4 p-4 rounded-[12px] border border-[#ebebeb] dark:border-[#2e3538]">
        <p className="text-[13px] font-medium text-[#111] dark:text-[#e0e0e0]">
          2. Choose the store{batches.length > 0 ? "" : ", or paste a capture"}
        </p>
        <p className="text-[12px] text-[#888] mt-1">
          The store applies to whichever capture you review — a page cannot know
          which shop you were browsing.
        </p>

        <label className="block mt-3 text-[12px] text-[#888]">
          Store
          <select
            value={storeId}
            onChange={(e) => setStoreId(e.target.value)}
            className="block w-full mt-1 px-3 py-2 rounded-[10px] border border-[#ebebeb] dark:border-[#2e3538] bg-white dark:bg-[#1e2528] text-[13px] text-[#111] dark:text-[#e0e0e0]"
          >
            {stores.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>

        <textarea
          value={raw}
          onChange={(e) => {
            setRaw(e.target.value);
            // Pasting means reviewing the pasted text, not a queued batch.
            if (e.target.value.trim()) setActiveBatch(null);
          }}
          placeholder="Paste here (Ctrl+V) — only needed without an auto-submit key"
          rows={5}
          className="w-full mt-3 px-3 py-2 rounded-[10px] border border-[#ebebeb] dark:border-[#2e3538] bg-white dark:bg-[#1e2528] text-[12px] font-mono text-[#111] dark:text-[#e0e0e0]"
        />

        <button
          onClick={() => send(true, null)}
          disabled={busy || !raw.trim() || !storeId}
          className="inline-flex items-center gap-2 mt-3 px-4 py-2 rounded-[10px] bg-[#111] dark:bg-[#e0e0e0] text-white dark:text-[#111] text-[13px] font-semibold disabled:opacity-40"
        >
          {busy && <Loader2 size={14} className="animate-spin" />}
          Preview
        </button>
      </section>

      {error && (
        <div className="mt-4 px-3 py-2 rounded-[10px] bg-[#fef2f2] dark:bg-[#3a1e1e] border border-[#fecaca] dark:border-[#5a2a2a] text-[12px] text-[#b91c1c] dark:text-[#fca5a5]">
          {error}
        </div>
      )}

      {imported && (
        <div className="mt-4 px-3 py-2.5 rounded-[10px] bg-[#f0fdf9] dark:bg-[#1a2e2a] border border-[#c9f2e6] dark:border-[#1e4a3a] text-[13px] text-[#0a7a62] dark:text-[#6ee7c7] flex items-center gap-2">
          <Check size={15} />
          Imported {imported.accepted} prices to {imported.store.name}
          {imported.updated !== undefined && ` (${imported.updated} changed)`}
          {imported.created ? `, added ${imported.created} new products` : ""}.
        </div>
      )}

      {/* ── Step 3: review ──────────────────────────────────────── */}
      {preview && (
        <section className="mt-4 p-4 rounded-[12px] border border-[#ebebeb] dark:border-[#2e3538]">
          <p className="text-[13px] font-medium text-[#111] dark:text-[#e0e0e0]">
            3. Review — {preview.resolved} of {preview.submitted} matched
          </p>
          <p className="text-[12px] text-[#888] mt-1">
            Every match was read back and checked. Anything questioned is
            unticked already — you only need to judge those.
          </p>
          <p className="text-[12px] text-[#888] mt-1">
            <strong className="text-[#111] dark:text-[#e0e0e0]">
              Tick only if it is the same product
            </strong>{" "}
            — same brand, same variety, same size. A different brand of the same
            thing is <em>not</em> a match: untick it and it becomes its own
            product, which is what puts the two side by side as alternatives.
          </p>

          {/*
            Only rows the checker could not settle need a person. Pulling them
            out means the reviewer reads three explanations instead of scanning
            forty raw pairs, which is where attention actually runs out.
          */}
          {safeApplied && (
            <p className="mt-3 text-[12px] text-[#0a7a62] dark:text-[#00E5C3]">
              Applied {safeApplied.accepted} safe refresh
              {safeApplied.accepted === 1 ? "" : "es"} ({safeApplied.updated} price
              {safeApplied.updated === 1 ? "" : "s"} changed). The rest of this
              capture is below.
            </p>
          )}

          {/*
            Safe refreshes: the retailer's own product id already sits on one
            catalogue product at this store, and the price moved by 50% or
            less. Identity came from the retailer and was approved by a person
            when the link was first made, so these need no reading. Anything
            else (new links, bigger moves, new products) stays in the review
            below.
          */}
          {activeBatch && safePending > 0 && (
            <div className="mt-3 px-3 py-2.5 rounded-[10px] bg-[#ecfdf5] dark:bg-[#12302a] border border-[#a7f3d0] dark:border-[#1f5c4d] flex items-center gap-3">
              <p className="flex-1 text-[12px] text-[#065f46] dark:text-[#6ee7b7]">
                {safePending} price{safePending === 1 ? "" : "s"} matched by
                Walmart&apos;s own product id, each within 50% of the price we
                hold.
              </p>
              <button
                onClick={() => send(false, activeBatch, undefined, true)}
                disabled={busy}
                className="flex-shrink-0 px-3 py-1.5 rounded-[8px] bg-[#00E5C3] text-[#004d40] text-[12px] font-semibold disabled:opacity-40"
              >
                Apply {safePending} safe refresh{safePending === 1 ? "" : "es"}
              </button>
            </div>
          )}

          {preview.preview.some((r) => r.verdict && r.verdict !== "same") && (
            <div className="mt-3 px-3 py-2.5 rounded-[10px] bg-[#fffbeb] dark:bg-[#2e2a1e] border border-[#fde68a] dark:border-[#4a3f1e]">
              <p className="text-[12px] font-medium text-[#92400e] dark:text-[#fcd34d]">
                {preview.preview.filter((r) => r.verdict && r.verdict !== "same").length}{" "}
                match
                {preview.preview.filter((r) => r.verdict && r.verdict !== "same")
                  .length === 1
                  ? ""
                  : "es"}{" "}
                need your judgement
              </p>
              <div className="mt-2 flex flex-col gap-1.5">
                {preview.preview
                  .filter((r) => r.verdict && r.verdict !== "same")
                  .slice(0, 12)
                  .map((r) => (
                    <p
                      key={r.index}
                      className="text-[11px] text-[#92400e] dark:text-[#fcd34d]"
                    >
                      <span className="font-medium">{r.capturedName}</span>
                      {" → "}
                      {r.matchedName}
                      {r.verdictReason ? (
                        <span className="text-[#a16207] dark:text-[#d4a72c]">
                          {" — "}
                          {r.verdictReason}
                        </span>
                      ) : null}
                    </p>
                  ))}
              </div>
            </div>
          )}

          <div className="mt-3 flex flex-col gap-1.5 max-h-[420px] overflow-y-auto">
            {preview.preview.map((r) => {
              const on = !skipped.includes(r.index);
              return (
                <label
                  key={r.index}
                  className={[
                    "flex items-start gap-2.5 px-3 py-2 rounded-[10px] border cursor-pointer",
                    r.suspicious
                      ? "border-[#fbbf24] bg-[#fffbeb] dark:bg-[#2e2717] dark:border-[#5a4a1e]"
                      : "border-[#ebebeb] dark:border-[#2e3538]",
                  ].join(" ")}
                >
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={r.alreadyApplied}
                    onChange={() => toggle(r.index)}
                    className="mt-0.5"
                  />
                  <div className="flex-1 min-w-0">
                    <p className="text-[12px] text-[#111] dark:text-[#e0e0e0] truncate">
                      {r.capturedName}
                    </p>
                    <p className="text-[11px] text-[#888] truncate">
                      → {r.matchedName}
                      {r.matchedSize ? ` · ${r.matchedSize}` : ""}
                    </p>
                    {(r.alreadyApplied || r.via === "store_sku") && (
                      <p className="text-[10px] text-[#0a7a62] dark:text-[#00E5C3]">
                        {r.alreadyApplied
                          ? "Applied"
                          : r.safeRefresh
                            ? "Matched by product id · safe refresh"
                            : "Matched by product id · price moved more than 50%"}
                      </p>
                    )}
                  </div>
                  <div className="text-right flex-shrink-0">
                    <p className="text-[12px] font-semibold text-[#111] dark:text-[#e0e0e0]">
                      ${r.price.toFixed(2)}
                    </p>
                    {r.existingPrice !== null && (
                      <p className="text-[11px] text-[#aaa]">
                        was ${r.existingPrice.toFixed(2)}
                      </p>
                    )}
                  </div>
                  {r.suspicious && (
                    <AlertTriangle
                      size={14}
                      className="text-[#b45309] flex-shrink-0 mt-0.5"
                    />
                  )}
                </label>
              );
            })}
          </div>

          {noMatch.length > 0 && (
            <details className="mt-3">
              <summary className="text-[12px] text-[#888] cursor-pointer">
                {noMatch.length} not in the catalogue — ignored
              </summary>
              <div className="mt-2 flex flex-col gap-1">
                {noMatch.slice(0, 40).map((u) => (
                  <p key={u.index} className="text-[11px] text-[#aaa] truncate">
                    {u.name}
                  </p>
                ))}
              </div>
            </details>
          )}

          {/*
            Collisions are shown open and in warning colour, not folded away
            with the ignored rows. Several distinct captures landing on one
            catalogue product is the signature of a bad match — it is how four
            different Dempster's loaves once resolved to a single Whole Wheat
            row — so the row above is suspect even though nothing flagged it.
          */}
          {collided.length > 0 && (
            <details open className="mt-3">
              <summary className="text-[12px] text-[#b45309] cursor-pointer">
                {collided.length} matched a product another row already claimed
                — check the match above
              </summary>
              <div className="mt-2 flex flex-col gap-1">
                {collided.slice(0, 40).map((u) => (
                  <p key={u.index} className="text-[11px] text-[#aaa] truncate">
                    {u.name}
                    {u.collidedWith ? ` → ${u.collidedWith}` : ""}
                  </p>
                ))}
              </div>
            </details>
          )}

          {/*
            New catalogue entries. Shown grouped, because the group is what
            makes them useful: a Walmart egg added to `large-white-eggs` is
            immediately comparable against the Dominion one already there.
          */}
          {preview.creations.length > 0 && (
            <details open className="mt-3">
              <summary className="text-[12px] text-[#0a7a62] dark:text-[#00E5C3] cursor-pointer">
                {preview.creations.length} new product
                {preview.creations.length === 1 ? "" : "s"} to add to the
                catalogue · untick to leave one out, edit before importing
              </summary>
              <datalist id="import-groups">
                {(preview.groups ?? []).map((g) => (
                  <option key={g} value={g} />
                ))}
              </datalist>
              <div className="mt-2 flex flex-col gap-1.5 max-h-[520px] overflow-y-auto">
                {preview.creations.map((c) => {
                  const d = drafts[c.index] ?? draftFor(c);
                  const problem = draftProblem(d);
                  const group = d.group.trim();
                  const field =
                    "min-w-0 px-2 py-1 rounded-[8px] border border-[#ebebeb] dark:border-[#2e3538] bg-transparent text-[11px] text-[#111] dark:text-[#e0e0e0] disabled:opacity-60";
                  return (
                    <div
                      key={c.index}
                      className={[
                        "px-3 py-2 rounded-[10px] border",
                        problem
                          ? "border-[#fbbf24] bg-[#fffbeb] dark:bg-[#2e2717] dark:border-[#5a4a1e]"
                          : "border-[#ebebeb] dark:border-[#2e3538]",
                        d.skip ? "opacity-50" : "",
                      ].join(" ")}
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={!d.skip}
                          onChange={() => editDraft(c.index, { skip: !d.skip })}
                          aria-label={`Add ${d.name}`}
                        />
                        <input
                          value={d.name}
                          disabled={d.skip}
                          onChange={(e) => editDraft(c.index, { name: e.target.value })}
                          aria-label="Product name"
                          className={`${field} flex-1 text-[12px]`}
                        />
                        <span className="flex-shrink-0 text-[12px] font-semibold text-[#111] dark:text-[#e0e0e0]">
                          ${c.price.toFixed(2)}
                        </span>
                      </div>
                      <div className="grid grid-cols-[1fr_1fr_1.4fr] gap-1.5 mt-1.5 pl-6">
                        <input
                          value={d.brand}
                          disabled={d.skip}
                          placeholder="Brand"
                          onChange={(e) => editDraft(c.index, { brand: e.target.value })}
                          aria-label="Brand"
                          className={field}
                        />
                        <input
                          value={d.size}
                          disabled={d.skip}
                          placeholder="Size, e.g. 675 g"
                          onChange={(e) => editDraft(c.index, { size: e.target.value })}
                          aria-label="Size"
                          className={field}
                        />
                        <input
                          value={d.group}
                          disabled={d.skip}
                          placeholder="group, e.g. white-bread"
                          list="import-groups"
                          onChange={(e) => editDraft(c.index, { group: e.target.value })}
                          aria-label="Group"
                          className={`${field} text-[#0a7a62] dark:text-[#00E5C3]`}
                        />
                      </div>
                      {!d.skip && (problem || (group && !knownGroups.has(group)) || !group) && (
                        <p
                          className={[
                            "mt-1 pl-6 text-[10px]",
                            problem ? "text-[#b45309]" : "text-[#888]",
                          ].join(" ")}
                        >
                          {problem ??
                            (group
                              ? "New group: nothing to compare against yet"
                              : "Ungrouped: won't appear as an alternative to anything")}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </details>
          )}

          <label className="flex items-center gap-2 mt-4 text-[12px] text-[#888] cursor-pointer">
            <input
              type="checkbox"
              checked={addNew}
              onChange={(e) => {
                setAddNew(e.target.checked);
                setPreview(null);
              }}
            />
            Add products the catalogue doesn&apos;t have (re-preview to apply)
          </label>

          <button
            onClick={() => send(false)}
            disabled={busy || draftProblems > 0 || (willWrite === 0 && willCreate === 0)}
            className="inline-flex items-center gap-2 mt-3 px-4 py-2 rounded-[10px] bg-[#00E5C3] text-[#004d40] text-[13px] font-semibold disabled:opacity-40"
          >
            {busy && <Loader2 size={14} className="animate-spin" />}
            Import {willWrite} price{willWrite === 1 ? "" : "s"}
            {willCreate > 0 ? ` + ${willCreate} new product${willCreate === 1 ? "" : "s"}` : ""}
          </button>
          {draftProblems > 0 && (
            <p className="mt-1.5 text-[11px] text-[#b45309]">
              Fix the {draftProblems} highlighted new product{draftProblems === 1 ? "" : "s"} first.
            </p>
          )}
        </section>
      )}
    </div>
  );
}
