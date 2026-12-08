-- CreateTable
CREATE TABLE "scraper_credentials" (
    "source" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "set_at" TIMESTAMP(3) NOT NULL,
    "verified_at" TIMESTAMP(3),
    "failed_at" TIMESTAMP(3),
    "failure_reason" TEXT,
    "set_by_id" TEXT,

    CONSTRAINT "scraper_credentials_pkey" PRIMARY KEY ("source")
);

-- AddForeignKey
ALTER TABLE "scraper_credentials" ADD CONSTRAINT "scraper_credentials_set_by_id_fkey" FOREIGN KEY ("set_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
