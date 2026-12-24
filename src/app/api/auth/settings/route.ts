import { NextRequest, NextResponse } from "next/server";
import { authenticateRequest } from "@/lib/api-auth";
import { getUserSettings, updateUserSettings, type UserSettings } from "@/lib/auth";
import { parseVmColumns } from "@/lib/vm-columns";

export async function GET(request: NextRequest) {
  const payload = authenticateRequest(request);
  if (!payload) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }
  const settings = getUserSettings(payload.sub);
  return NextResponse.json(settings);
}

export async function PATCH(request: NextRequest) {
  const payload = authenticateRequest(request);
  if (!payload) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }
  const body = await request.json();
  const patch: Partial<UserSettings> = {};
  if (typeof body.autoRefresh === "boolean") patch.autoRefresh = body.autoRefresh;
  // null goes back to the default columns.
  if (body.vmColumns === null) patch.vmColumns = undefined;
  else if (body.vmColumns !== undefined) {
    const columns = parseVmColumns(body.vmColumns);
    if (!columns) return NextResponse.json({ error: "Unknown column" }, { status: 400 });
    patch.vmColumns = columns;
  }

  const result = updateUserSettings(payload.sub, patch);
  if (!result.success) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }
  return NextResponse.json({ ok: true });
}
