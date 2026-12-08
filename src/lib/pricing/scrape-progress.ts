import { prisma } from "@/lib/prisma";

/**
 * Live progress of a scrape, for the capture extension's progress line and
 * icon badge (`ScrapeProgress`, one row per job). Only the Sobeys job reports
 * today, because it is the one the owner starts and watches.
 *
 * Every write sets absolute values, never increments, so a step Inngest
 * replays writes the same thing again. None of these throws: progress is a
 * courtesy, and a failed write must not fail the scrape it describes.
 */

export type ScrapeJob = "sobeys";

/**
 * A run that has written no progress for this long is not treated as still
 * running (a step takes 8-13 s; matching about a minute). The extension uses
 * the same figure (`PROGRESS_STALE_MS` in extension/lib.js).
 */
export const PROGRESS_STALE_MS = 15 * 60 * 1000;
export type ProgressPhase = "queued" | "searching" | "matching" | "done" | "failed";

export type ProgressResult = {
  /** Observations written: prices checked against the catalogue. */
  checked: number;
  /** Of those, current prices that actually changed. */
  changed: number;
  /** Retailer products that matched nothing in the catalogue. */
  unmatched: number;
};

export type ProgressView = {
  job: ScrapeJob;
  phase: ProgressPhase;
  searchesDone: number;
  searchesTotal: number;
  startedAt: string;
  finishedAt: string | null;
  updatedAt: string;
  result: ProgressResult | null;
  error: string | null;
};

async function write(job: ScrapeJob, data: Record<string, unknown>, label: string) {
  try {
    await prisma.scrapeProgress.upsert({
      where: { job },
      create: { job, phase: "queued", startedAt: new Date(), ...data },
      update: data,
    });
  } catch (err) {
    console.error(`[scrape-progress] ${job} ${label} not recorded:`, err);
  }
}

/** The owner asked for a run; the job hasn't started yet. */
export function progressQueued(job: ScrapeJob, now = new Date()) {
  return write(
    job,
    { phase: "queued", searchesDone: 0, searchesTotal: 0, startedAt: now, finishedAt: null, result: null, error: null },
    "queued",
  );
}

/** The run has started; `total` searches in all. */
export function progressStarted(job: ScrapeJob, total: number, now = new Date()) {
  return write(
    job,
    { phase: "searching", searchesDone: 0, searchesTotal: total, startedAt: now, finishedAt: null, result: null, error: null },
    "start",
  );
}

/** `done` searches finished so far (absolute, so a replay rewrites it). */
export function progressSearched(job: ScrapeJob, done: number) {
  return write(job, { phase: "searching", searchesDone: done }, "searches");
}

export function progressMatching(job: ScrapeJob) {
  return write(job, { phase: "matching" }, "matching");
}

export function progressDone(job: ScrapeJob, result: ProgressResult, now = new Date()) {
  return write(job, { phase: "done", finishedAt: now, result, error: null }, "done");
}

export function progressFailed(job: ScrapeJob, error: string, now = new Date()) {
  return write(job, { phase: "failed", finishedAt: now, error: error.slice(0, 500) }, "failure");
}

export async function getProgress(job: ScrapeJob): Promise<ProgressView | null> {
  const r = await prisma.scrapeProgress.findUnique({ where: { job } });
  if (!r) return null;
  return {
    job,
    phase: r.phase as ProgressPhase,
    searchesDone: r.searchesDone,
    searchesTotal: r.searchesTotal,
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt?.toISOString() ?? null,
    updatedAt: r.updatedAt.toISOString(),
    result: (r.result as ProgressResult | null) ?? null,
    error: r.error,
  };
}
