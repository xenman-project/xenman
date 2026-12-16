import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/api-auth";
import { audit, auditRequest } from "@/lib/audit";
import { mayAccessHost } from "@/lib/pool-access";
import { loadHostsFromDisk } from "@/lib/host-storage";
import { friendlyXapiError } from "@/lib/xen-updates";
import { mailStatus } from "@/lib/os-alerts";
import { mailBaseUrl } from "@/lib/public-url";
import type { TokenPayload } from "@/lib/auth";
import {
  answerAttention,
  confirmCoordinatorRestart,
  getJob,
  listJobs,
  planJob,
  planUpgrade,
  requestStop,
  startJob,
  startUpgrade,
  type JobOptions,
  type UpgradeOptions,
} from "@/lib/xen-update-jobs";
import { INSTALL_METHODS, installUrl, maskUrl, type InstallMethod } from "@/lib/xen-upgrade";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** ?id=<job> for one job, ?hostId=<pool> for the latest of a pool. */
export async function GET(request: NextRequest) {
  const auth = requireRole(request, "admin", "operator", "viewer");
  if (auth.error) return auth.error;
  const params = request.nextUrl.searchParams;
  const id = params.get("id");
  if (id) {
    const job = getJob(id);
    if (!job || !mayAccessHost(auth.payload, job.hostId)) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    return NextResponse.json({ job });
  }
  const hostId = params.get("hostId") || "";
  if (!mayAccessHost(auth.payload, hostId)) {
    return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
  }
  return NextResponse.json({ jobs: listJobs(hostId).slice(0, 5) });
}

/**
 * { hostId, target: "pool" | <host ref>, automatic, moveVmsBack, dryRun? }
 * With dryRun: the plan and what stands in its way, nothing changed.
 * Without: checks again and starts.
 * { action: "stop", id }: asks a running job to stop at the next safe point.
 * { action: "restart-coordinator", id }: a job waiting for it (attention) goes on.
 */
export async function POST(request: NextRequest) {
  const auth = requireRole(request, "admin");
  if (auth.error) return auth.error;
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }
  if (body.action === "stop") {
    const job = typeof body.id === "string" ? getJob(body.id) : null;
    if (!job || !mayAccessHost(auth.payload, job.hostId)) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    const stopping = requestStop(job.id, auth.payload.sub);
    if (!stopping) return NextResponse.json({ error: "This update is not running" }, { status: 409 });
    auditRequest(request, { category: "pool", action: "xen_update_stop_requested", target: `pool ${job.poolName}`, outcome: "success" });
    return NextResponse.json({ job: stopping });
  }
  if (body.action === "restart-coordinator") {
    // The update waits for this (Job.attention): its coordinator's toolstack restarted, then on.
    const job = typeof body.id === "string" ? getJob(body.id) : null;
    if (!job || !mayAccessHost(auth.payload, job.hostId)) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    const confirmed = confirmCoordinatorRestart(job.id, auth.payload.sub);
    if (!confirmed) return NextResponse.json({ error: "This update is not waiting for that" }, { status: 409 });
    auditRequest(request, {
      category: "pool",
      action: "xen_update_coordinator_restart_confirmed",
      target: `pool ${job.poolName}`,
      outcome: "success",
      detail: `toolstack of ${confirmed.attention?.coordinatorName} to be restarted: ${confirmed.attention?.hostNames.join(", ")} stayed marked as being evacuated`,
    });
    return NextResponse.json({ job: confirmed });
  }
  if (body.action === "answer") {
    // A rolling upgrade waits for this (Job.attention): restart the host, skip it, or go on.
    const job = typeof body.id === "string" ? getJob(body.id) : null;
    if (!job || !mayAccessHost(auth.payload, job.hostId)) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    const choice = body.choice === "skip" ? "skip" : body.choice === "restart" ? "restart" : null;
    const kind = job.attention?.kind;
    const answered = choice ? answerAttention(job.id, auth.payload.sub, choice) : null;
    if (!answered) return NextResponse.json({ error: "This upgrade is not waiting for that" }, { status: 409 });
    auditRequest(request, {
      category: "pool",
      action: "xen_upgrade_answered",
      target: `host ${job.attention?.hostNames.join(", ") ?? ""}`,
      outcome: "success",
      detail: `${kind}: ${choice === "skip" ? "skip host" : kind === "certificate" ? "continue" : "restart host"}`,
    });
    return NextResponse.json({ job: answered });
  }
  const hostId = typeof body.hostId === "string" ? body.hostId : "";
  if (body.type === "upgrade") return upgrade(request, auth.payload, hostId, body);
  const target = body.target === "pool" ? "pool" : typeof body.target === "string" && /^OpaqueRef:[\w-]+$/.test(body.target) ? body.target : null;
  if (!target) return NextResponse.json({ error: "Invalid target" }, { status: 400 });
  if (!mayAccessHost(auth.payload, hostId)) {
    return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
  }
  const pool = loadHostsFromDisk().find((h) => h.id === hostId);
  if (!pool) return NextResponse.json({ error: "Pool not found" }, { status: 404 });
  const options: JobOptions = {
    automatic: body.automatic !== false,
    moveVmsBack: body.moveVmsBack !== false,
    // Off unless asked for, as in XenCenter: VMs move only when a host restarts.
    evacuateAlways: body.evacuateAlways === true,
    // Off unless chosen: VMs with a vGPU are live-migrated as XenCenter does
    // (one that fails is restarted instead, never tried live again).
    vgpuShutdown: body.vgpuShutdown === true,
    // Off unless asked for: each such VM goes down briefly.
    noToolsRestart: body.noToolsRestart === true,
    // A pool of one host only, and only when asked: its running VMs shut down and started again.
    shutdownVms: body.shutdownVms === true,
    // Off unless chosen: XenServer counts these tasks as optional.
    fullEffectiveness: body.fullEffectiveness === true,
    // On unless switched off: one failing host does not end the whole pool's update.
    skipFailingHosts: body.skipFailingHosts !== false,
    mail: body.mail !== false,
  };

  try {
    if (body.dryRun === true) {
      const p = await planJob(hostId, target, options);
      return NextResponse.json({
        plan: {
          hosts: p.hosts,
          finalSteps: p.finalSteps,
          blockers: p.blockers,
          warnings: p.warnings,
          hash: p.hash,
          poolName: p.poolName,
          vgpuVms: p.vgpuVms,
          noToolsVms: p.noToolsVms,
          singleHostVms: p.singleHostVms ?? [],
          fullTasks: p.fullTasks ?? [],
          // Whether a mail at the end can reach anyone.
          mail: mailStatus(),
        },
      });
    }
    const by = auth.payload.sub;
    const result = await startJob(
      hostId,
      target,
      options,
      by,
      (action, outcome, what, detail) =>
        audit({ actor: by, role: auth.payload.role, ip: "-", category: "pool", action, target: what, outcome, ...(detail ? { detail } : {}) }),
      // For the link in the mail at the end: the set address, or where this admin is.
      `${mailBaseUrl(request)}/`,
    );
    if (result.blockers) {
      auditRequest(request, { category: "pool", action: "xen_update_requested", target: `pool ${pool.name}`, outcome: "failure", detail: result.blockers.join(" ") });
      return NextResponse.json({ error: "The update cannot start", blockers: result.blockers }, { status: 409 });
    }
    auditRequest(request, {
      category: "pool",
      action: "xen_update_requested",
      target: target === "pool" ? `pool ${pool.name}` : `host ${result.job!.steps[0]?.hostName ?? target}`,
      outcome: "success",
      detail: `restarts ${options.automatic ? "automatic" : "by hand"}, VMs away first: ${options.evacuateAlways ? "always" : "when needed"}, VMs back: ${options.moveVmsBack ? "yes" : "no"}, vGPU VMs: ${options.vgpuShutdown ? "shut down" : "migrated"}, full-effectiveness tasks: ${options.automatic && options.fullEffectiveness ? "yes" : "no"}, VMs shut down for the update: ${options.shutdownVms ? "yes" : "no"}, mail at the end: ${options.mail ? "yes" : "no"}`,
    });
    return NextResponse.json({ job: result.job });
  } catch (err) {
    return NextResponse.json({ error: friendlyXapiError(err) }, { status: 502 });
  }
}

/**
 * Rolling pool upgrade: { type: "upgrade", hostId, mode: "automatic" | "manual",
 * method, location, user, password, euaAccepted, mail, suppPack?, dryRun }. With
 * dryRun the pre-checks; without, checks again and starts. suppPack: the id of a
 * supplemental pack uploaded to /api/xen-updates/supp-pack.
 */
async function upgrade(
  request: NextRequest,
  payload: TokenPayload,
  hostId: string,
  body: Record<string, unknown>,
) {
  if (!mayAccessHost(payload, hostId)) {
    return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
  }
  const pool = loadHostsFromDisk().find((h) => h.id === hostId);
  if (!pool) return NextResponse.json({ error: "Pool not found" }, { status: 404 });
  const mode = body.mode === "manual" ? "manual" : "automatic";
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const method = INSTALL_METHODS.includes(body.method as InstallMethod) ? (body.method as InstallMethod) : "http";
  const location = str(body.location).trim();
  const o: UpgradeOptions = {
    mode,
    ...(mode === "automatic" && location ? { url: installUrl(method, location, str(body.user), str(body.password)) } : {}),
    mail: body.mail !== false,
    ...(typeof body.suppPack === "string" && /^[a-f0-9]{32}$/.test(body.suppPack) ? { suppPack: body.suppPack } : {}),
  };
  try {
    if (body.dryRun === true) {
      const p = await planUpgrade(hostId, o);
      return NextResponse.json({
        plan: {
          hosts: p.hosts,
          finalSteps: [],
          blockers: p.blockers,
          warnings: p.warnings,
          poolName: p.poolName,
          target: p.target,
          eua: p.eua,
          mail: mailStatus(),
        },
      });
    }
    const by = payload.sub;
    const result = await startUpgrade(
      hostId,
      o,
      body.euaAccepted === true,
      by,
      (action, outcome, what, detail) =>
        audit({ actor: by, role: payload.role, ip: "-", category: "pool", action, target: what, outcome, ...(detail ? { detail } : {}) }),
      `${mailBaseUrl(request)}/`,
    );
    const where = o.url ? `from ${maskUrl(o.url)}` : "manual";
    if (result.blockers) {
      auditRequest(request, { category: "pool", action: "xen_upgrade_requested", target: `pool ${pool.name}`, outcome: "failure", detail: result.blockers.join(" ") });
      return NextResponse.json({ error: "The upgrade cannot start", blockers: result.blockers }, { status: 409 });
    }
    auditRequest(request, {
      category: "pool",
      action: "xen_upgrade_requested",
      target: `pool ${pool.name}`,
      outcome: "success",
      detail: `${mode}, ${where}${result.job?.upgrade?.suppPack ? `, supplemental pack ${result.job.upgrade.suppPack.name}` : ""}, mail at the end: ${o.mail ? "yes" : "no"}`,
    });
    return NextResponse.json({ job: result.job });
  } catch (err) {
    return NextResponse.json({ error: friendlyXapiError(err) }, { status: 502 });
  }
}
