import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/api-auth";
import { auditRequest } from "@/lib/audit";
import { isAppliance, updatesEnabled } from "@/lib/appliance-update";
import { requestPending } from "@/lib/os-update";
import { postOsRequest } from "@/lib/os-update-route";
import {
  CHANNEL_LABEL,
  CHANNELS,
  Channel,
  readSettings,
  releaseOffer,
  releaseRequest,
  writeSettings,
} from "@/lib/release-channel";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TAG_RE = /^v\d{1,4}\.\d{1,4}\.\d{1,4}(?:-rc\.\d{1,4})?$/;

/** The channel, the last look at GitHub and what it offers. Admins only, appliance only. */
export async function GET(request: NextRequest) {
  const auth = requireRole(request, "admin");
  if (auth.error) return auth.error;
  if (!isAppliance() || !updatesEnabled()) return NextResponse.json({ appliance: false });

  const offer = releaseOffer();
  return NextResponse.json({
    appliance: true,
    installed: offer.installed,
    settings: offer.settings,
    checkedAt: offer.check?.checkedAt ?? null,
    checkError: offer.check?.error ?? null,
    unverified: offer.check?.unverified ?? null,
    newest: offer.newest,
    available: offer.available,
    request: releaseRequest(),
    requestPending: requestPending(),
  });
}

/** Check Now, or download the release on offer. The root side connects; this only asks. */
export async function POST(request: NextRequest) {
  const auth = requireRole(request, "admin");
  if (auth.error) return auth.error;
  const body = (await request.json().catch(() => null)) as { action?: unknown; tag?: unknown } | null;
  if (body?.action === "check") {
    return postOsRequest(request, "release-check", { action: "appliance_release_check", target: "GitHub" });
  }
  if (body?.action === "download") {
    const tag = typeof body.tag === "string" ? body.tag : "";
    if (!TAG_RE.test(tag)) return NextResponse.json({ error: "Not a XenMan release" }, { status: 400 });
    return postOsRequest(request, "release-fetch", { action: "appliance_release_download", target: tag }, { tag });
  }
  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}

/** The channel and the daily check. */
export async function PATCH(request: NextRequest) {
  const auth = requireRole(request, "admin");
  if (auth.error) return auth.error;
  if (!isAppliance() || !updatesEnabled()) {
    return NextResponse.json({ error: "Only available on the appliance" }, { status: 404 });
  }

  const body = (await request.json().catch(() => null)) as { channel?: unknown; autoCheck?: unknown } | null;
  const before = readSettings();
  const next = { ...before };
  if (body?.channel !== undefined) {
    if (!CHANNELS.includes(body.channel as Channel)) {
      return NextResponse.json({ error: "Unknown update channel" }, { status: 400 });
    }
    next.channel = body.channel as Channel;
  }
  if (body?.autoCheck !== undefined) {
    if (typeof body.autoCheck !== "boolean") {
      return NextResponse.json({ error: "Invalid check setting" }, { status: 400 });
    }
    next.autoCheck = body.autoCheck;
  }

  const changes: string[] = [];
  if (next.channel !== before.channel) changes.push(`channel ${CHANNEL_LABEL[before.channel]} -> ${CHANNEL_LABEL[next.channel]}`);
  if (next.autoCheck !== before.autoCheck) changes.push(`daily check ${next.autoCheck ? "on" : "off"}`);

  // Written even without a change: a default the admin confirmed is a choice,
  // and stays when a later release changes the default.
  writeSettings(next);
  if (changes.length) {
    auditRequest(request, {
      category: "system",
      action: "appliance_release_settings_changed",
      target: CHANNEL_LABEL[next.channel],
      outcome: "success",
      detail: changes.join(", "),
    });
  }
  return NextResponse.json({ settings: next });
}
