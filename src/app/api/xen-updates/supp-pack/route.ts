import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/api-auth";
import { auditRequest } from "@/lib/audit";
import { mayAccessHost } from "@/lib/pool-access";
import { loadHostsFromDisk } from "@/lib/host-storage";
import { suppPacksInUse } from "@/lib/xen-update-jobs";
import { getSuppPack, removeSuppPack, storeSuppPack, SuppPackRefused } from "@/lib/supp-pack-store";

// The supplemental pack a rolling pool upgrade is to install after upgrading
// the hosts (lib/supp-pack-store.ts). Left out of proxy.ts like /api/update:
// Next.js would buffer the body there and cut it at 10 MB. The route requires
// an admin itself, which is stricter than the session proxy.ts checks.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** ?hostId=<pool>&name=<file name>, the file as the request body. */
export async function POST(request: NextRequest) {
  const auth = requireRole(request, "admin");
  if (auth.error) return auth.error;
  const q = request.nextUrl.searchParams;
  const hostId = q.get("hostId") ?? "";
  // The name only labels the pack: no path, no control characters.
  const name = (q.get("name") ?? "").split(/[\\/]/).pop()!.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 255);
  if (!mayAccessHost(auth.payload, hostId)) return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
  const pool = loadHostsFromDisk().find((h) => h.id === hostId);
  if (!pool) return NextResponse.json({ error: "Pool not found" }, { status: 404 });
  if (!request.body) return NextResponse.json({ error: "No file in the request" }, { status: 400 });
  const announced = Number(request.headers.get("content-length"));
  try {
    const pack = await storeSuppPack(
      request.body,
      Number.isFinite(announced) && announced > 0 ? announced : null,
      name,
      auth.payload.sub,
      hostId,
      suppPacksInUse(),
    );
    auditRequest(request, {
      category: "pool",
      action: "xen_upgrade_supp_pack_uploaded",
      target: `pool ${pool.name}`,
      outcome: "success",
      detail: `${pack.name}, ${pack.size} bytes`,
    });
    return NextResponse.json({ pack: { id: pack.id, name: pack.name, size: pack.size } });
  } catch (err) {
    const message = err instanceof SuppPackRefused ? err.message : "The upload failed.";
    auditRequest(request, {
      category: "pool",
      action: "xen_upgrade_supp_pack_uploaded",
      target: `pool ${pool.name}`,
      outcome: "failure",
      detail: `${name || "?"}: ${message}`,
    });
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

/** ?id=<pack>: a pack no upgrade took up, discarded when the wizard is closed. */
export async function DELETE(request: NextRequest) {
  const auth = requireRole(request, "admin");
  if (auth.error) return auth.error;
  const id = request.nextUrl.searchParams.get("id") ?? "";
  const pack = getSuppPack(id);
  if (!pack || !mayAccessHost(auth.payload, pack.hostId)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (suppPacksInUse().has(id)) return NextResponse.json({ error: "An upgrade is using this file" }, { status: 409 });
  await removeSuppPack(id);
  return NextResponse.json({ success: true });
}
