import { NextRequest, NextResponse } from "next/server";
import { badRequest, notFound } from "@/lib/api-error";
import { requireElevatedRole, canWriteStore } from "@/lib/admin/require-role";
import { prisma } from "@/lib/prisma";
import { buildWorklist, searchQueue, worklistView } from "@/lib/capture/worklist";
import { requiredChainFor } from "@/lib/capture/source-store";

/**
 * What is worth capturing next at one store.
 *
 * Served per store rather than rendered once with the page: the worklist is
 * only meaningful for the store being captured, and the page cannot know which
 * that is until the dropdown is set. Rendering it for whichever store happened
 * to sort first produced a panel for Colemans — a store with no prices and no
 * search path — on every visit.
 *
 * The capture extension asks by `source` instead (`walmart`, `voila`): it
 * knows which site it is on, not a store id. With `view=queue` it gets every
 * search in one ordered list for its "Next search" button.
 *
 * Authenticated by the signed-in session, like the review page — never by the
 * capture token, which stays able to do one thing: queue a capture.
 */
export async function GET(req: NextRequest) {
  const { role, managedStoreId, error } = await requireElevatedRole();
  if (error) return error;

  const params = req.nextUrl.searchParams;
  let storeId = params.get("storeId");
  const source = params.get("source");

  if (!storeId && source) {
    const chain = requiredChainFor(source);
    if (!chain) return badRequest("Unknown capture source");
    const store = await prisma.store.findFirst({
      where: { chain: { equals: chain, mode: "insensitive" } },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    if (!store) return notFound("No store for that source");
    storeId = store.id;
  }

  if (!storeId) return badRequest("storeId or source is required");
  if (!canWriteStore(role, managedStoreId, storeId)) {
    return NextResponse.json({ rows: [], queue: [], storeName: null });
  }

  const worklist = await buildWorklist(storeId);
  if (!worklist) return notFound("Store not found");

  if (params.get("view") === "queue") {
    return NextResponse.json({
      storeId: worklist.storeId,
      storeName: worklist.storeName,
      chain: worklist.chain,
      totalMissing: worklist.totalMissing,
      totalStale: worklist.totalStale,
      queue: searchQueue(worklist),
    });
  }

  return NextResponse.json({
    storeName: worklist.storeName,
    chain: worklist.chain,
    rows: worklistView(worklist),
  });
}
