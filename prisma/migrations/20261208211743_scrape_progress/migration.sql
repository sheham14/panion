-- CreateTable
CREATE TABLE "scrape_progress" (
    "job" TEXT NOT NULL,
    "phase" TEXT NOT NULL,
    "searches_done" INTEGER NOT NULL DEFAULT 0,
    "searches_total" INTEGER NOT NULL DEFAULT 0,
    "started_at" TIMESTAMP(3) NOT NULL,
    "finished_at" TIMESTAMP(3),
    "result" JSONB,
    "error" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scrape_progress_pkey" PRIMARY KEY ("job")
);
