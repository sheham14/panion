import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { validateBody, idSchema } from "@/lib/validate";
import { badRequest, forbidden, notFound } from "@/lib/api-error";
import { requireElevatedRole, canWriteStore } from "@/lib/admin/require-role";
import { resolveAndIngest } from "@/lib/admin/ingest-items";
import { parseCapture, matchNameFor } from "@/lib/capture/parse-capture";
import { sourceAllowsChain, requiredChainFor } from "@/lib/capture/source-store";
import { STORE_BRANDS, splitLeadingBrand } from "@/lib/pricing/brands";
import { displayNameFor } from "@/lib/capture/parse-capture";

/**
 * Import a browser capture: parse → resolve → preview or write.
 *
 * The capture arrives as the raw clipboard string from the bookmarklet, and is
 * parsed here rather than in the browser so that a retailer changing their
 * payload shape is a server-side fix instead of a bookmark reinstall.
 *
 * Nothing is fetched. The data came from a page a person opened in their own
 * browser — the distinction that makes this path legitimate where an automated
 * fetcher is not (DATA-SOURCING.md §1.1).
 */

/** Blank means none: a cleared brand or size box sends "". */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((s) => s || null)
    .nullable()
    .optional();

const CreationEditSchema = z.object({
  index: z.number().int().min(0),
  skip: z.boolean().optional(),
  name: z.string().trim().min(2).max(200).optional(),
  brand: optionalText(80),
  size: optionalText(40),
  /** A slug, as every existing group is: `whole-wheat-bread`. */
  group: z
    .string()
    .trim()
    .max(80)
    .regex(/^([a-z0-9]+(-[a-z0-9]+)*)?$/, "Groups are lowercase words joined by hyphens")
    .transform((s) => s || null)
    .nullable()
    .optional(),
});

const BodySchema = z
  .object({
    storeId: idSchema,
    /** Raw clipboard text. Parsed leniently — it is pasted by hand. */
    capture: z.string().min(2).max(8_000_000).optional(),
    /** A queued capture from the bookmarklet, instead of pasted text. */
    batchId: idSchema.optional(),
    dryRun: z.boolean().optional().default(true),
    skipIndexes: z.array(z.number().int().min(0)).max(2000).optional(),
    /** Add products the catalogue lacks, rather than discarding them. */
    createUnmatched: z.boolean().optional().default(false),
    /**
     * Write only the rows matched by the retailer's own id with a small price
     * move ("Apply safe refreshes"). The batch stays queued for the rest.
     */
    onlySafeRefreshes: z.boolean().optional().default(false),
    /** The reviewer's decisions on proposed new products. */
    creationEdits: z.array(CreationEditSchema).max(2000).optional(),
  })
  .refine((b) => Boolean(b.capture) !== Boolean(b.batchId), {
    message: "Provide exactly one of capture or batchId",
    path: ["capture"],
  });

export async function POST(req: NextRequest) {
  const { user, role, managedStoreId, error } = await requireElevatedRole();
  if (error) return error;

  const { data, error: invalid } = await validateBody(req, BodySchema);
  if (invalid) return invalid;

  if (!canWriteStore(role, managedStoreId, data.storeId)) {
    return forbidden("You may not write prices for this store");
  }

  const store = await prisma.store.findUnique({
    where: { id: data.storeId },
    select: { id: true, name: true, chain: true, isActive: true },
  });
  if (!store) return notFound("Store not found");
  if (!store.isActive) return badRequest("Store is not active");

  let payload: unknown;
  // When a queued capture was taken in, so a safe refresh already applied
  // from it is not written to price history a second time.
  let appliedSince: Date | null = null;
  if (data.batchId) {
    // Scoped to the caller's own pending batches: an id from anywhere else is
    // indistinguishable from one that does not exist.
    const batch = await prisma.captureBatch.findFirst({
      where: { id: data.batchId, userId: user.id, status: "pending" },
      select: { payload: true, source: true, createdAt: true },
    });
    if (!batch) return notFound("Capture not found");

    // A capture knows which site it came from, and the store dropdown is a
    // single value applied to whichever batch is open — so reviewing a Walmart
    // capture with Sobeys selected would write Walmart's prices to Sobeys and
    // look entirely plausible doing it. Refuse instead.
    if (!sourceAllowsChain(batch.source, store.chain)) {
      const required = requiredChainFor(batch.source);
      return badRequest(
        `This capture came from ${batch.source}, so it can only be imported ` +
          `into a ${required} store — not ${store.name}. Pick the right store ` +
          `and review it again.`,
      );
    }

    payload = batch.payload;
    appliedSince = batch.createdAt;
  } else {
    try {
      payload = JSON.parse(data.capture as string);
    } catch {
      return badRequest(
        "That doesn't look like a capture. Click the bookmarklet on a store " +
          "search page, then paste the whole clipboard here.",
      );
    }
  }

  const parsed = parseCapture(payload);

  if (parsed.items.length === 0) {
    // The bookmarklet copies a diagnostic when it finds no products, so say so
    // rather than reporting a generic empty result.
    const hasDiagnostic =
      typeof payload === "object" &&
      payload !== null &&
      "diagnostic" in (payload as Record<string, unknown>);

    return badRequest(
      hasDiagnostic
        ? "The capture found no products on that page — it copied a diagnostic " +
            "instead. Paste it in a message so the extractor can be fixed."
        : "No usable products in that capture.",
    );
  }

  // DOM-tier captures carry no brand field, so the brand sits inside the
  // title. Split a known one off the front before matching: it gives the
  // matcher's brand gates something to check, and a product created from the
  // capture gets a brand instead of `brand: null`. The match string and the
  // displayed name come out the same, since both are brand + name.
  let items = parsed.items;
  if (items.some((i) => !i.brand)) {
    const catalogueBrands = await prisma.product.findMany({
      where: { isActive: true, brand: { not: null } },
      select: { brand: true },
      distinct: ["brand"],
    });
    const known = [
      ...STORE_BRANDS.flatMap((s) => s.brands),
      ...catalogueBrands.map((r) => r.brand as string),
    ];
    items = items.map((i) => {
      if (i.brand) return i;
      const split = splitLeadingBrand(i.name, known);
      return split ? { ...i, brand: split.brand, name: split.name } : i;
    });
  }

  const now = new Date();
  const result = await resolveAndIngest({
    storeId: store.id,
    // Brand and size are folded into the name here: with no barcode from
    // either Walmart or Voilà, that string is the only identity a capture has,
    // and omitting size bypasses the size guard entirely.
    items: items.map((i) => ({
      name: matchNameFor(i),
      price: i.price,
      isSale: i.isSale,
      regularPrice: i.regularPrice,
      storeSku: i.storeSku,
      // Kept apart from the match string: a catalogue entry wants the brand,
      // size and image as fields, not folded into one line.
      create: {
        displayName: displayNameFor(i.brand, i.name),
        brand: i.brand,
        size: i.size,
        imageUrl: i.imageUrl,
      },
    })),
    submittedBy: user.id,
    observedAt: now,
    now,
    dryRun: data.dryRun,
    skipIndexes: data.skipIndexes,
    // Captures are name-and-size matches with no barcode, so every proposal
    // gets read back before it is accepted.
    verify: true,
    // A capture that can only price products the catalogue already holds is
    // capped at one chain's assortment — see resolveAndIngest.
    createUnmatched: data.createUnmatched ?? false,
    onlySafeRefreshes: data.onlySafeRefreshes ?? false,
    appliedSince,
    creationEdits: data.creationEdits,
  });

  // A real import drains the batch; a dry run leaves it queued so the reviewer
  // can change the store or come back to it.
  // Applying only the safe refreshes leaves the rest of the batch to review.
  if (data.batchId && !data.dryRun && !data.onlySafeRefreshes) {
    await prisma.captureBatch.updateMany({
      where: { id: data.batchId, userId: user.id, status: "pending" },
      data: { status: "imported", storeId: store.id, reviewedAt: new Date() },
    });
  }

  return NextResponse.json({
    dryRun: data.dryRun,
    store: { id: store.id, name: store.name },
    source: parsed.source,
    capturedFrom: parsed.url,
    skippedUnusable: parsed.skipped,
    batchId: data.batchId ?? null,
    ...result,
  });
}
