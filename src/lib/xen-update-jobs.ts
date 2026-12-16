// Installing XenServer updates on a pool or a host, as XenCenter does it:
// host by host, the coordinator first, and per host
//
//   maintenance mode -> move VMs away (when it will restart) -> install ->
//   restart the toolstack / the host (when the update asks and the admin let
//   XenMan do it) -> leave maintenance mode -> move the VMs back
//
// A job runs inside the XenMan process with its own XAPI session, so closing
// the browser does not stop it. Its progress is written to DATA_DIR after
// every step; a job found "running" after XenMan restarted was cut short and
// is marked so, with the step it reached -- nothing tries to carry on blindly.

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { writeFileAtomic } from "./atomic-write";
import { mailJobAttention, mailJobEnded } from "./xen-update-mail";
import { rememberRefNames } from "./ref-names";
import { formatTime } from "./date-format";
import { markInternalTask } from "./task-registry";
import { serverDateFormat } from "./display-settings";
import { XenApiError } from "./xen-client";
import { CertMismatchError } from "./host-trust";
import { xenPutStream } from "./xen-tls";
import { reachableAt } from "./nat";
import { getSuppPack, removeSuppPack, suppPackFile } from "./supp-pack-store";
import {
  atLeast,
  CLOUD_PLATFORM,
  dom0MemoryAfterUpgrade,
  installEua,
  installVersion,
  maskUrl,
  NILE_PLATFORM,
  prepareHost,
  testSafe,
  testUrl,
  versionKey,
  versionText,
} from "./xen-upgrade";
import {
  anyDate,
  awaitTask,
  call,
  closePoolSession,
  friendlyXapiError,
  openPoolSession,
  readPoolUpdates,
  SETTLED,
  StopRequested,
  TaskTimeout,
  type Guidance,
  type HostUpdateState,
  type PoolSession,
  type PoolUpdates,
} from "./xen-updates";

const DATA_DIR = process.env.DATA_DIR || "/app/data";
const JOB_DIR = path.join(DATA_DIR, "xen-update-jobs");
const KEEP = 20;

// Waits, generous on purpose: a host with a lot of memory takes its time.
const EVACUATE_MS = Number(process.env.XENMAN_XU_EVACUATE_MS) || 60 * 60 * 1000;
const APPLY_MS = 60 * 60 * 1000;
const MIGRATE_MS = Number(process.env.XENMAN_XU_MIGRATE_MS) || 30 * 60 * 1000;
// A clean shutdown gets this long, then the VM is switched off (the admin's
// choice: an update should not hang on a VM stuck in its own update).
const SHUTDOWN_MS = Number(process.env.XENMAN_XU_SHUTDOWN_MS) || 10 * 60 * 1000;
const HARD_SHUTDOWN_MS = 5 * 60 * 1000;
const START_MS = 10 * 60 * 1000;
// Moving VMs fails now and then for reasons that pass -- a migration that
// times out, memory not yet freed by the previous one. XenCenter then asks
// for "Retry"; this tries again by itself, waiting longer each time.
const RETRY_DELAYS_MS = (process.env.XENMAN_XU_RETRY_DELAYS_MS || "30000,60000,120000").split(",").map(Number);

/** "Another operation is running on the pool": what a lock the coordinator's toolstack keeps looks like. */
function poolBusy(err: unknown): boolean {
  const m = err instanceof Error ? err.message : "";
  return /OTHER_OPERATION_IN_PROGRESS|Another operation is running on the pool/.test(m);
}

/** Errors worth another attempt for steps that otherwise should not be repeated. */
function transient(err: unknown): boolean {
  if (err instanceof TaskTimeout) return true;
  const m = err instanceof Error ? err.message : "";
  return /OTHER_OPERATION_IN_PROGRESS|TOO_BUSY|fetch .*failed|ECONNREFUSED|ECONNRESET|socket hang up/i.test(m);
}
/**
 * Reasons a VM cannot be moved that no waiting changes: a passed-through PCI
 * device or GPU, a vGPU type the other host lacks, storage or a network only
 * this host has. Moving such a VM is not tried again.
 */
const PERMANENT_MOVE_ERRORS = new Set([
  "VM_HAS_PCI_ATTACHED",
  "VM_HAS_SRIOV_VIF",
  "VM_REQUIRES_SR",
  "VM_REQUIRES_NETWORK",
  "VM_REQUIRES_GPU",
  "VM_REQUIRES_VGPU",
  "VGPU_TYPE_NOT_SUPPORTED",
  "VGPU_TYPE_NOT_COMPATIBLE",
  "VGPU_DESTINATION_INCOMPATIBLE",
  "VGPU_GUEST_DRIVER_LIMIT",
  "VM_LACKS_FEATURE",
  "VM_IS_TEMPLATE",
  "VM_BAD_POWER_STATE",
  "OPERATION_NOT_ALLOWED",
  "LICENCE_RESTRICTION",
  "LICENSE_RESTRICTION",
]);

/** For moving VMs: anything is worth another try except what will not pass. */
function movable(err: unknown): boolean {
  const code = err instanceof Error ? err.message : "";
  // A vGPU that failed to move once is left in a state that does not move
  // the next time either (seen in the field: VM_HAS_PCI_ATTACHED afterwards).
  const detail = err instanceof XenApiError ? (err.data ?? []).map(String).join(" ") : "";
  if (/emu-manager|vgpu/i.test(detail)) return false;
  return !PERMANENT_MOVE_ERRORS.has(code) && !code.startsWith("VM_LACKS_FEATURE");
}

/**
 * XenServer's evacuation plans every VM at once and fails as a whole when it
 * finds no room for one -- HOST_NOT_ENOUGH_FREE_MEMORY naming that VM -- even
 * with memory free on the hosts. Not worth asking again: the VMs are moved
 * one by one instead (moveOneByOne).
 */
function noRoom(err: unknown): boolean {
  return err instanceof XenApiError && err.message === "HOST_NOT_ENOUGH_FREE_MEMORY";
}

const GiB = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GiB`;

/** How long GPUs may take to report their migration data again after a toolstack start. */
const GPU_WAIT_MS = Number(process.env.XENMAN_XU_GPU_WAIT_MS) || 3 * 60 * 1000;

/** Pause before VMs move back, for a freshly restarted toolstack to settle. */
const SETTLE_MS = process.env.XENMAN_XU_SETTLE_MS !== undefined ? Number(process.env.XENMAN_XU_SETTLE_MS) : 60_000;
const DOWN_MS = Number(process.env.XENMAN_XU_DOWN_MS) || 10 * 60 * 1000;
const UP_MS = Number(process.env.XENMAN_XU_UP_MS) || 30 * 60 * 1000;
const POLL_MS = Number(process.env.XENMAN_XU_POLL_MS) || 10_000;
/** VMs busy -- starting, migrating -- when their host is to be emptied: waited for this long. */
const BUSY_WAIT_MS = Number(process.env.XENMAN_XU_BUSY_WAIT_MS) || 30 * 60 * 1000;
const BUSY_POLL_MS = Number(process.env.XENMAN_XU_BUSY_POLL_MS) || 30_000;
/** A host's step that failed is tried again after these pauses, before the host is skipped. */
/**
 * VMs moved back at once, as XenServer's own evacuation moves several at a
 * time. VMs with a vGPU still go one by one: theirs is the heavy, fragile part.
 */
const MOVE_BACK_PARALLEL = Math.max(1, Number(process.env.XENMAN_XU_MOVE_BACK_PARALLEL) || 4);
const HOST_RETRY_DELAYS_MS = (process.env.XENMAN_XU_HOST_RETRY_MS || "120000,300000").split(",").map(Number);
/**
 * XenServer's evacuation can hang with the host already empty -- seen in the
 * field at 97 % for an hour after one migration failed. Empty this long while
 * the task still runs, it is cancelled and the step goes on.
 */
const EVAC_EMPTY_MS = Number(process.env.XENMAN_XU_EVAC_EMPTY_MS) || 5 * 60 * 1000;
/**
 * A cancelled evacuation XenServer does not let go of leaves the host marked
 * as being evacuated, and every migration to it is refused -- through the
 * host's own restart; only restarting the coordinator's toolstack cleared it.
 * Given this long to clear by itself before an administrator is asked.
 */
const STUCK_CLEAR_MS = Number(process.env.XENMAN_XU_STUCK_CLEAR_MS) || 30_000;

export type StepState = "todo" | "running" | "done" | "failed" | "skipped";

export interface JobStep {
  id: string;
  host: string | null;
  hostName: string | null;
  kind:
    | "maintenance"
    | "vgpu-off"
    | "evacuate"
    | "apply"
    | "toolstack"
    | "reboot"
    | "enable"
    | "vgpu-on"
    | "vms-back"
    | "refresh"
    // A rolling pool upgrade: XenServer installed anew, then the host's storage plugged again.
    | "upgrade"
    | "pbds"
    // ...and a supplemental pack installed after it, its VMs rebooted if the pack asks.
    | "supp-pack"
    | "vm-reboot";
  label: string;
  state: StepState;
  detail?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface JobOptions {
  /** Restart toolstack/host when the update asks for it. */
  automatic: boolean;
  /** Move VMs that were moved away back afterwards. */
  moveVmsBack: boolean;
  /**
   * Move VMs away from every host before updating it, also when no restart
   * is foreseen -- as XenCenter's maintenance mode does, and in case the host
   * turns out to need one after all.
   */
  evacuateAlways: boolean;
  /**
   * VMs with a vGPU on a host that is emptied are shut down and started again
   * on it afterwards instead of being live-migrated. Off by default: they are
   * live-migrated as XenCenter does, and one whose migration fails is not
   * tried live again but shut down and started cold (see coldMove).
   */
  vgpuShutdown: boolean;
  /**
   * VMs without the XenServer VM Tools cannot be live-migrated: when their
   * host is emptied they are shut down and started again on another host --
   * a short outage each -- and moved back the same way afterwards.
   */
  noToolsRestart?: boolean;
  /**
   * A pool of one host only: its running VMs are shut down before the update
   * and started on it again afterwards, as there is nowhere to move them.
   */
  shutdownVms?: boolean;
  /**
   * Also do what only full effectiveness asks (XenServer's third level of
   * update tasks, for specific hardware or features), on hosts being updated.
   * Off by default; only with automatic restarts.
   */
  fullEffectiveness?: boolean;
  /**
   * A pool update does not stop at a host that keeps failing: its step is
   * tried again after a pause; then the host is put back in service and
   * skipped, the others go on, and it is tried once more at the end.
   */
  skipFailingHosts?: boolean;
  /** Mail the administrators once the update has ended. */
  mail?: boolean;
}

/**
 * A VM this job shut down: one with a vGPU, to start again on its host; or
 * one without the VM Tools, started again on another host at once.
 */
export interface StoppedVm {
  vm: string;
  name: string;
  host: string;
  hostName: string | null;
  started?: boolean;
  /** It did not shut down by itself and was switched off the hard way. */
  hard?: boolean;
  /**
   * vgpu: shut down for its host's update, started there again. no-tools: no
   * VM Tools, so moved by a restart. vgpu-failed: its live migration failed,
   * so moved by a restart from then on -- a cold start gives it a clean vGPU.
   */
  reason?: "vgpu" | "no-tools" | "vgpu-failed" | "single-host";
}

/** A rolling pool upgrade: how the hosts are installed and what came of it per host. */
export interface UpgradeInfo {
  /** automatic: from network install files (url); manual: an administrator boots each host from the installer. */
  mode: "automatic" | "manual";
  /** Where the hosts install from, without the password. */
  url?: string;
  /** The version on the installation files, e.g. "9.0.0" (automatic mode). */
  target?: string;
  /** Per host ref: the version before, and after once it came back. */
  hosts: Record<string, { name: string; from: string; to?: string; skipped?: boolean }>;
  /** The supplemental pack installed on every host after its upgrade (lib/supp-pack-store.ts). */
  suppPack?: { id: string; name: string };
}

export interface Job {
  id: string;
  /** What it does: install updates (older jobs have no type) or a rolling pool upgrade. */
  type?: "update" | "upgrade";
  upgrade?: UpgradeInfo;
  hostId: string;
  poolName: string;
  by: string;
  scope: "pool" | "host";
  createdAt: string;
  finishedAt?: string;
  state: "running" | "done" | "failed" | "interrupted" | "stopped";
  /** Asked to stop; it does at the next point where nothing is left half done. */
  stopRequested?: { by: string; at: string };
  options: JobOptions;
  hash: string;
  steps: JobStep[];
  error?: string;
  /** What is left for someone to do by hand. */
  notes: string[];
  /** How many of the notes are the plan's warnings, known before it started (the mail leaves them out). */
  planNotes?: number;
  vgpuStopped?: StoppedVm[];
  /** Hosts skipped after their step kept failing, and why. */
  skipped?: { host: string; hostName: string | null; step: string; error: string; retried?: boolean }[];
  /** XenMan as the update was started from, for the mail. */
  link?: string;
  /** Workload Balancing was paused by this job and is still to be resumed. */
  wlbPaused?: boolean;
  /**
   * Paused for an administrator. Set while the job waits; confirmedBy once
   * someone answered.
   *
   * coordinator-toolstack (no kind in older jobs): XenServer keeps a host
   * marked as being evacuated after its evacuation was cancelled, and only
   * restarting the coordinator's toolstack clears it.
   * install (rolling upgrade, manual mode): the host is to boot the installer;
   * restart it, or skip it. same-version: it came back unchanged; restart it
   * again, or skip it. certificate: the upgraded coordinator presents another
   * certificate; continue once it is trusted.
   */
  attention?: {
    kind?: "coordinator-toolstack" | "install" | "same-version" | "certificate";
    reason: string;
    hostNames: string[];
    coordinatorName: string;
    since: string;
    confirmedBy?: string;
    /** The answer, for install and same-version. */
    choice?: "restart" | "skip";
  };
}

/** What the job is called in its messages. */
const noun = (job: Job) => (job.type === "upgrade" ? "upgrade" : "update");

export interface Plan {
  hosts: {
    ref: string;
    name: string;
    isCoordinator: boolean;
    updates: number;
    steps: Omit<JobStep, "id" | "state">[];
    /** Optional tasks not performed, live patches. */
    notes?: string[];
  }[];
  /** Tasks only full effectiveness asks, per host: what the option would add. */
  fullTasks?: { host: string; tasks: string[] }[];
  /** Steps for the whole pool, after the last host. */
  finalSteps: string[];
  /** Reasons not to start; empty means it may. */
  blockers: string[];
  warnings: string[];
  hash: string | null;
  poolName: string;
  /** Running VMs with a vGPU on hosts this plan empties. */
  vgpuVms: number;
  /** Running VMs without the VM Tools on hosts this plan empties: they cannot be live-migrated. */
  noToolsVms: number;
  /** A pool of one host: the VMs running on it, which the shutdownVms option shuts down. */
  singleHostVms?: string[];
}

/** The note for a VM without VM Tools that had to be switched off the hard way. */
export function hardNote(name: string): string {
  return `${name} did not shut down cleanly and was forced off before the restart.`;
}

/** VMs this job shut down and has not started again, as "name (on host)". */
export function leftOff(job: Job): string[] {
  return (job.vgpuStopped ?? []).filter((x) => !x.started).map((x) => `${x.name} (on ${x.hostName ?? x.host})`);
}

function leftOffNote(job: Job): string | null {
  const off = leftOff(job);
  return off.length ? `VMs shut down by this update and not restarted: ${off.join(", ")}. Start them when their host is available.` : null;
}

// ─── storage ─────────────────────────────────────────────────────────────────

// The jobs running in this process, as the runner holds them.
const g = globalThis as unknown as { _xenUpdateJobsLive?: Map<string, Job> };
const active = (g._xenUpdateJobsLive ??= new Map());

function save(job: Job) {
  fs.mkdirSync(JOB_DIR, { recursive: true });
  writeFileAtomic(path.join(JOB_DIR, `${job.id}.json`), JSON.stringify(job, null, 2), 0o600);
}

function readJob(file: string): Job | null {
  try {
    const job = JSON.parse(fs.readFileSync(file, "utf-8")) as Job;
    // Running on disk but not in this process: XenMan restarted under it.
    if (job.state === "running" && !active.has(job.id)) {
      job.state = "interrupted";
      job.finishedAt = job.finishedAt ?? new Date().toISOString();
      job.error = `The ${noun(job)} was interrupted because XenMan restarted. Check the hosts: a host may still be in maintenance mode.`;
      const off = leftOffNote(job);
      if (off) job.notes.push(off);
      for (const s of job.steps) if (s.state === "running") s.state = "failed";
      save(job);
    }
    return job;
  } catch {
    return null;
  }
}

export function listJobs(hostId?: string): Job[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(JOB_DIR).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  return files
    .map((f) => readJob(path.join(JOB_DIR, f)))
    .filter((j): j is Job => Boolean(j) && (!hostId || j!.hostId === hostId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getJob(id: string): Job | null {
  if (!/^[a-f0-9-]{36}$/.test(id)) return null;
  return readJob(path.join(JOB_DIR, `${id}.json`));
}

/**
 * Asks a running job to stop. It does so at the next safe point: an install
 * or a restart is never cut short, and neither is moving VMs with a vGPU.
 */
export function requestStop(id: string, by: string): Job | null {
  const job = active.get(id);
  if (!job || job.state !== "running") return null;
  if (!job.stopRequested) {
    job.stopRequested = { by, at: new Date().toISOString() };
    save(job);
  }
  return job;
}

/** An administrator lets a job waiting for it restart the coordinator's toolstack. */
export function confirmCoordinatorRestart(id: string, by: string): Job | null {
  const job = active.get(id);
  if (!job || job.state !== "running" || !job.attention || job.attention.confirmedBy) return null;
  if ((job.attention.kind ?? "coordinator-toolstack") !== "coordinator-toolstack") return null;
  job.attention.confirmedBy = by;
  save(job);
  return job;
}

/**
 * An administrator answers a rolling upgrade waiting for them: restart the
 * host (install, same-version) or continue (certificate), or skip the host.
 */
export function answerAttention(id: string, by: string, choice: "restart" | "skip"): Job | null {
  const job = active.get(id);
  const a = job?.attention;
  if (!job || job.state !== "running" || !a || a.confirmedBy) return null;
  if (a.kind !== "install" && a.kind !== "same-version" && a.kind !== "certificate") return null;
  if (a.kind === "certificate" && choice !== "restart") return null;
  a.confirmedBy = by;
  a.choice = choice;
  save(job);
  return job;
}

function prune() {
  for (const old of listJobs().filter((j) => j.state !== "running").slice(KEEP)) {
    fs.rmSync(path.join(JOB_DIR, `${old.id}.json`), { force: true });
  }
}

// ─── planning ────────────────────────────────────────────────────────────────

/**
 * What a host needs. XAPI refuses to install while anything an earlier
 * installation asked for is still pending on the host (pending_guidances), so
 * that is done first; what the new updates ask for comes after them.
 *
 * With automatic restarts, what an earlier installation left recommended (a
 * failed live patch among it) is done after installing too, and with
 * `fullEffectiveness` also what only full effectiveness needs -- in both cases
 * only on a host that is updated anyway.
 */
function needs(h: HostUpdateState, o?: Pick<JobOptions, "automatic" | "fullEffectiveness">) {
  const install = h.updates.length > 0;
  const full = install && !!o?.automatic && !!o.fullEffectiveness;
  const guidance = full ? [...h.guidance, ...(h.fullGuidance ?? [])] : h.guidance;
  const later = [
    ...(install && o?.automatic ? (h.pendingRecommended ?? []) : []),
    ...(full ? (h.pendingFull ?? []) : []),
  ];
  const preReboot = h.pending.some((p) => p.startsWith("reboot_host"));
  const preToolstack = !preReboot && h.pending.includes("restart_toolstack");
  const postReboot = install && (guidance.includes("RebootHost") || later.some((p) => p.startsWith("reboot_host")));
  const postToolstack = install && !postReboot && (guidance.includes("RestartToolstack") || later.includes("restart_toolstack"));
  return {
    install,
    preReboot,
    preToolstack,
    postReboot,
    postToolstack,
    reboot: preReboot || postReboot,
    evacuateGuided: install && guidance.includes("EvacuateHost"),
    evacuate: preReboot || postReboot || (install && guidance.includes("EvacuateHost")),
    // Only VMs restarting fixes this; XenMan does not restart VMs.
    pendingVmRestart: h.pending.includes("restart_device_model"),
    vmRestart: install && guidance.includes("RestartDeviceModel"),
  };
}

const TASK_TEXT: Record<Guidance, string> = {
  RebootHost: "Restart host",
  RestartToolstack: "Restart toolstack",
  EvacuateHost: "Evacuate host",
  RestartDeviceModel: "Restart VMs",
};

/** A pending guidance (host.pending_guidances*) as the metadata names it. */
function guidanceOfPending(p: string): Guidance | null {
  if (p.startsWith("reboot_host")) return "RebootHost";
  if (p === "restart_toolstack") return "RestartToolstack";
  if (p === "restart_device_model" || p === "restart_vm") return "RestartDeviceModel";
  return null;
}

/**
 * What only full effectiveness asks of a host being updated, beyond what is
 * done anyway: optional, done only when chosen.
 */
function fullTasksOf(h: HostUpdateState, o: JobOptions): Guidance[] {
  if (h.updates.length === 0) return [];
  const asked = new Set<Guidance>([
    ...(h.fullGuidance ?? []),
    ...(h.pendingFull ?? []).map(guidanceOfPending).filter((g): g is Guidance => g !== null),
  ]);
  const n = needs(h, { automatic: o.automatic, fullEffectiveness: false });
  if (n.reboot) ["RebootHost", "RestartToolstack", "EvacuateHost"].forEach((g) => asked.delete(g as Guidance));
  if (n.postToolstack || n.preToolstack) asked.delete("RestartToolstack");
  if (n.evacuate || o.evacuateAlways) asked.delete("EvacuateHost");
  if (n.vmRestart) asked.delete("RestartDeviceModel");
  return (["RebootHost", "EvacuateHost", "RestartToolstack", "RestartDeviceModel"] as Guidance[]).filter((g) => asked.has(g));
}

const componentName = (c: string) => (c.toLowerCase() === "xen" ? "Xen" : c.charAt(0).toUpperCase() + c.slice(1));

/** Notes under a host in the plan: optional tasks left out, live patches. */
function hostNotes(h: HostUpdateState, o: JobOptions): string[] {
  const notes: string[] = [];
  const full = fullTasksOf(h, o);
  if (full.length && !(o.automatic && o.fullEffectiveness)) {
    notes.push(`Not performed: ${full.map((g) => TASK_TEXT[g]).join(", ")} (full effectiveness)`);
  }
  const components = h.livepatchComponents ?? [];
  if (h.updates.length > 0 && (components.length || (h.livepatches ?? 0) > 0)) {
    const what = components.length ? `Live patches: ${components.map(componentName).join(", ")}.` : "Live patches included.";
    const n = needs(h, o);
    notes.push(
      n.postReboot
        ? what
        : `${what} ${o.automatic ? "The host is restarted if a live patch fails." : "A host restart is required if a live patch fails."}`,
    );
  }
  return notes;
}

/** `vgpus`: running VMs with a vGPU on the host now; `noTools`: running VMs without the VM Tools. */
function stepsFor(h: HostUpdateState, o: JobOptions, vgpus = 0, noTools = 0, guests = 0): Omit<JobStep, "id" | "state">[] {
  const n = needs(h, o);
  const s = (kind: JobStep["kind"], label: string) => ({ host: h.ref, hostName: h.name, kind, label });
  const evacuate =
    n.postReboot || (o.automatic && n.preReboot) || n.evacuateGuided || o.evacuateAlways;
  // A pool of one host (shutdownVms): its running VMs are shut down and started again instead of moved.
  const allOff = !!o.shutdownVms && guests > 0 && evacuate;
  const shutDown = !allOff && evacuate && o.vgpuShutdown && vgpus > 0;
  const steps = [s("maintenance", evacuate ? "Enter maintenance mode" : "Disable host")];
  if (allOff) steps.push(s("vgpu-off", `Shut down ${guests} VM${guests === 1 ? "" : "s"}`));
  if (shutDown) steps.push(s("vgpu-off", vgpuOffLabel(vgpus)));
  if (evacuate && !allOff) {
    steps.push(
      s(
        "evacuate",
        noTools && o.noToolsRestart
          ? `Evacuate host (${noTools} VM${noTools === 1 ? "" : "s"} without XenServer VM Tools restarted on another host)`
          : "Evacuate host",
      ),
    );
  }
  if (o.automatic && n.preReboot) steps.push(s("reboot", "Restart host (pending from a previous update)"));
  if (o.automatic && n.preToolstack) steps.push(s("toolstack", "Restart toolstack (pending from a previous update)"));
  if (n.install) steps.push(s("apply", `Install ${h.updates.length} update${h.updates.length === 1 ? "" : "s"}`));
  if (o.automatic && n.postToolstack) steps.push(s("toolstack", "Restart toolstack"));
  if (o.automatic && n.postReboot) steps.push(s("reboot", "Restart host"));
  // A host still waiting for its restart stays in maintenance mode.
  const waitsForRestart = !o.automatic && n.postReboot;
  if (!waitsForRestart) steps.push(s("enable", "Exit maintenance mode"));
  if (shutDown && !waitsForRestart) steps.push(s("vgpu-on", VGPU_ON));
  if (allOff && !waitsForRestart) steps.push(s("vgpu-on", `Start ${guests} VM${guests === 1 ? "" : "s"}`));
  if (steps.some((x) => x.kind === "evacuate") && o.moveVmsBack && !waitsForRestart) steps.push(s("vms-back", "Migrate VMs back"));
  return steps;
}

const vgpuOffLabel = (n: number) => `Shut down ${n} VM${n === 1 ? "" : "s"} with vGPUs`;
const VGPU_ON = "Start VMs with vGPUs";
/** Marks a skipped host's steps when they are tried again at the end; the job recognises them by it. */
const RETRY_SUFFIX = " (retry)";

const BACK_TO_HOMES = "Migrate remaining VMs back to their original hosts";

/**
 * A pool update moves a host's VMs back as soon as the host is done, before
 * the next one -- as XenCenter does, so they are not crowded on the others for
 * the whole run; VMs with a vGPU too. A last step brings back whatever could
 * not be moved earlier.
 */
function poolShape(target: string, o: JobOptions, hosts: Plan["hosts"]): Pick<Plan, "hosts" | "finalSteps"> {
  if (target !== "pool") return { hosts, finalSteps: [] };
  const anyBack = hosts.some((h) => h.steps.some((st) => st.kind === "vms-back"));
  return { hosts, finalSteps: o.moveVmsBack && anyBack ? [BACK_TO_HOMES] : [] };
}

/**
 * Running VMs with a vGPU, per host, and those XenServer no longer lets
 * migrate because a failed vGPU migration left their vGPU pointing at a device
 * on another host (seen in the field: VM_HAS_PCI_ATTACHED afterwards).
 */
interface VgpuFacts {
  /** Running VMs with a vGPU, per host. */
  vms: Map<string, { vm: string; name: string }[]>;
  stuck: string[];
}

async function vgpuFacts(s: PoolSession): Promise<VgpuFacts> {
  const byHost = new Map<string, Map<string, string>>();
  const stuck: string[] = [];
  try {
    const [vms, vgpus, pcis] = await Promise.all([
      call<Record<string, Record<string, unknown>>>(s, "VM.get_all_records"),
      call<Record<string, Record<string, unknown>>>(s, "VGPU.get_all_records"),
      call<Record<string, Record<string, unknown>>>(s, "PCI.get_all_records").catch(() => ({})),
    ]);
    for (const [, g] of Object.entries(vgpus)) {
      const vm = vms[String(g.VM)];
      if (!vm || vm.power_state !== "Running") continue;
      const host = String(vm.resident_on);
      if (!byHost.has(host)) byHost.set(host, new Map());
      byHost.get(host)!.set(String(g.VM), String(vm.name_label));
      const pci = (pcis as Record<string, Record<string, unknown>>)[String(g.PCI)];
      if (pci && String(pci.host) !== host) stuck.push(String(vm.name_label));
    }
  } catch {
    // an older XenServer, or no GPUs
  }
  // A VM with two vGPUs counts once.
  const out = new Map([...byHost].map(([h, m]) => [h, [...m].map(([vm, name]) => ({ vm, name }))]));
  return { vms: out, stuck: [...new Set(stuck)].sort() };
}

/** A VM that cannot be moved off its host right now, and why. */
interface Stuck {
  vm: string;
  name: string;
  text: string;
  /** No XenServer VM Tools: it cannot be live-migrated, only shut down and started elsewhere. */
  noTools?: boolean;
  /** In the middle of something -- starting, migrating: over by itself soon. */
  busy: boolean;
  /** XenServer lists an operation whose task has ended: over only with a toolstack restart. */
  stale: boolean;
}

const OPERATION_NAMES: Record<string, string> = {
  start: "starting",
  start_on: "starting",
  resume: "resuming",
  resume_on: "resuming",
  pool_migrate: "migrating",
  migrate_send: "migrating",
  clean_shutdown: "shutting down",
  hard_shutdown: "switching off",
  clean_reboot: "restarting",
  hard_reboot: "restarting",
  snapshot: "taking a snapshot",
  checkpoint: "taking a checkpoint",
  suspend: "suspending",
  clone: "being cloned",
  copy: "being copied",
};

/**
 * VMs that could not be moved off a host right now. `skip`: VMs that will not
 * be moved anyway -- shut down instead. A VM "busy" (OTHER_OPERATION_IN_PROGRESS)
 * says what it is doing; one whose operation outlived its task is stale.
 */
async function evacuationProblems(s: PoolSession, hostRef: string, skip: Set<string> = new Set()): Promise<Stuck[]> {
  const prevent = await call<Record<string, string[]>>(s, "host.get_vms_which_prevent_evacuation", hostRef).catch(() => ({}));
  return Promise.all(
    Object.entries(prevent).filter(([vm]) => !skip.has(vm)).map(async ([vm, why]): Promise<Stuck> => {
      const name = await call<string>(s, "VM.get_name_label", vm).catch(() => vm);
      const code = (why || [])[0] ?? "cannot be moved";
      // What XenServer says of a guest without its tools (no PV drivers, so no suspend, so no live migration).
      if (/^VM_LACKS_FEATURE|PV_DRIVERS/.test(code)) {
        return { vm, name, text: `${name} (no VM Tools)`, busy: false, stale: false, noTools: true };
      }
      if (code !== "OTHER_OPERATION_IN_PROGRESS") return { vm, name, text: `${name} (${code})`, busy: false, stale: false };
      const ops = await call<Record<string, string>>(s, "VM.get_current_operations", vm).catch(() => ({}) as Record<string, string>);
      const [task, op] = Object.entries(ops)[0] ?? [];
      // Done meanwhile: nothing in the way any more.
      if (!task) return { vm, name, text: `${name} (busy)`, busy: true, stale: false };
      const rec = await call<Record<string, unknown>>(s, "task.get_record", task).catch(() => null);
      const what = OPERATION_NAMES[op] ?? op;
      if (!rec || rec.status !== "pending") {
        return { vm, name, text: `${name} (completed operation still registered: ${what})`, busy: false, stale: true };
      }
      const progress = Number(rec.progress);
      const since = rec.created ? anyDate(rec.created) : null;
      const detail = [
        since ? `since ${formatTime(since, serverDateFormat(), { seconds: false })}` : "",
        progress > 0 && progress < 1 ? `${Math.round(progress * 100)} %` : "",
      ].filter(Boolean).join(", ");
      return { vm, name, text: `${name} (${what}${detail ? `, ${detail}` : ""})`, busy: true, stale: false };
    }),
  );
}

/** The VMs on a host a restart would stop: running or paused, the control domain aside. */
async function runningGuests(s: PoolSession, hostRef: string): Promise<{ vm: string; name: string }[]> {
  const resident = await call<string[]>(s, "host.get_resident_VMs", hostRef);
  const out: { vm: string; name: string }[] = [];
  for (const vm of resident) {
    const rec = await call<Record<string, unknown>>(s, "VM.get_record", vm).catch(() => null);
    if (rec && !rec.is_control_domain && (rec.power_state === "Running" || rec.power_state === "Paused")) {
      out.push({ vm, name: String(rec.name_label ?? vm) });
    }
  }
  return out;
}

const listStuck = (stuck: Stuck[]) => `${stuck.slice(0, 5).map((x) => x.text).join(", ")}${stuck.length > 5 ? ", …" : ""}`;

/** What a job would do, and what stands in its way -- without changing anything. */
export async function planJob(hostId: string, target: "pool" | string, o: JobOptions): Promise<Plan & { updates: PoolUpdates }> {
  const u = await readPoolUpdates(hostId);
  const blockers: string[] = [];
  const warnings: string[] = [];
  // Without automatic restarts, a host with nothing new to install has nothing
  // XenMan may do: what it waits for is a restart.
  const due = (h: HostUpdateState) =>
    h.updates.length > 0 || (o.automatic && h.pending.some((p) => p.startsWith("reboot_host") || p === "restart_toolstack"));
  let hosts = u.hosts.filter(due);
  if (target !== "pool") {
    const one = u.hosts.find((h) => h.ref === target);
    if (!one) blockers.push("The host is not a member of this pool.");
    else {
      const coordinator = u.hosts.find((h) => h.isCoordinator);
      if (!one.isCoordinator && coordinator && coordinator.updates.length > 0) {
        blockers.push(`Update the pool coordinator ${coordinator.name} first, or update the entire pool.`);
      }
      hosts = due(one) ? [one] : [];
    }
  }
  if (u.problem) blockers.push(u.problem);
  if (!u.hash && hosts.some((h) => h.updates.length > 0)) blockers.push("No update information is available. Check for updates first.");
  if (hosts.length === 0 && !u.problem) blockers.push("No updates available.");
  if (u.pool.haEnabled) blockers.push("High Availability is enabled on this pool. Disable HA before installing updates.");
  if (u.pool.wlbActive) {
    warnings.push("Workload Balancing is paused during the update and resumed afterwards.");
  }
  if (listJobs(hostId).some((j) => j.state === "running")) blockers.push("An update is already in progress on this pool.");
  for (const h of hosts) if (!h.live) blockers.push(`${h.name} is offline.`);

  const evacuating = hosts.filter((h) => stepsFor(h, o).some((x) => x.kind === "evacuate"));
  let vgpu: VgpuFacts = { vms: new Map(), stuck: [] };
  const vgpusOn = (h: HostUpdateState) => vgpu.vms.get(h.ref)?.length ?? 0;
  let vgpuVms = 0;
  {
    const s = await openPoolSession(hostId);
    try {
      vgpu = await vgpuFacts(s);
      const { stuck } = vgpu;
      if (stuck.length) {
        warnings.push(
          `${stuck.join(", ")} cannot be migrated until restarted, because a previous vGPU migration failed.`,
        );
      }
      vgpuVms = evacuating.reduce((n, h) => n + vgpusOn(h), 0);
      if (vgpuVms && o.vgpuShutdown) {
        const names = evacuating.flatMap((h) => (vgpu.vms.get(h.ref) ?? []).map((x) => x.name));
        warnings.push(
          `${vgpuVms} VM${vgpuVms === 1 ? "" : "s"} with vGPUs will be shut down during the host update and started afterwards: ${names.slice(0, 8).join(", ")}${names.length > 8 ? ", …" : ""}. VMs that do not shut down within 10 minutes are forced off.`,
        );
      } else if (vgpuVms) {
        warnings.push(
          `${vgpuVms} VM${vgpuVms === 1 ? "" : "s"} with vGPUs will be live-migrated. If a migration fails, the VM is restarted on another host.`,
        );
      }
    } finally {
      await closePoolSession(s);
    }
  }
  // Running VMs without the VM Tools, per host emptied.
  const noToolsBy = new Map<string, number>();
  // A pool of one host: the VMs running on it, and how many the option shuts down.
  const singleHostVms: string[] = [];
  const guestsBy = new Map<string, number>();
  // VMs shut down rather than moved do not stand in the way of emptying a host.
  const skipFor = (h: HostUpdateState) => new Set(o.vgpuShutdown ? (vgpu.vms.get(h.ref) ?? []).map((x) => x.vm) : []);
  if (evacuating.length) {
    if (u.hosts.length < 2) {
      // A single host: nowhere to move VMs to -- in the way only if some run
      // there (issue #8: refused although every VM was shut down).
      const s = await openPoolSession(hostId);
      try {
        for (const h of evacuating) {
          const all = await runningGuests(s, h.ref);
          const names = all.filter((x) => !skipFor(h).has(x.vm)).map((x) => x.name);
          const list = `${names.slice(0, 8).join(", ")}${names.length > 8 ? ", …" : ""}`;
          if (all.length) singleHostVms.push(...all.map((x) => x.name));
          if (names.length && o.shutdownVms) {
            // Shut down before the update and started again afterwards (the option asked for).
            guestsBy.set(h.ref, all.length);
            warnings.push(
              `${all.length} VM${all.length === 1 ? "" : "s"} will be shut down before the update and started again afterwards: ${list}. VMs that do not shut down within 10 minutes are forced off.`,
            );
          } else if (names.length) {
            blockers.push(
              `The update requires a host restart, and no other host is available for running VMs. Shut down these VMs first: ${list}.`,
            );
          }
        }
      } finally {
        await closePoolSession(s);
      }
    } else {
      const s = await openPoolSession(hostId);
      try {
        // Every host at once: one by one, a pool of twenty took minutes.
        const found = new Map<string, Stuck[]>();
        for (let i = 0; i < evacuating.length; i += 4) {
          await Promise.all(evacuating.slice(i, i + 4).map(async (h) => found.set(h.ref, await evacuationProblems(s, h.ref, skipFor(h)))));
        }
        for (const h of evacuating) {
          const all = found.get(h.ref) ?? [];
          const noTools = all.filter((x) => x.noTools);
          if (noTools.length) {
            noToolsBy.set(h.ref, noTools.length);
            const names = listStuck(noTools).replace(/ \(no VM Tools\)/g, "");
            if (o.noToolsRestart) {
              warnings.push(
                `VMs on ${h.name} cannot be live-migrated because XenServer VM Tools are not installed: ${names}. These VMs will be restarted on another host.`,
              );
            } else {
              blockers.push(
                `VMs on ${h.name} cannot be live-migrated because XenServer VM Tools are not installed: ${names}. Install the tools, or enable the option to restart these VMs on another host.`,
              );
            }
          }
          const busy = all.filter((x) => x.busy);
          const stale = all.filter((x) => x.stale);
          if (busy.length) {
            warnings.push(
              `VMs on ${h.name} have operations in progress: ${listStuck(busy)}. The update waits up to ${Math.round(BUSY_WAIT_MS / 60000)} minutes for them to complete.`,
            );
          }
          if (stale.length) {
            blockers.push(
              `VMs on ${h.name} cannot be migrated: ${listStuck(stale)}. Restart the toolstack on ${h.name} to clear the completed operations; VMs continue to run.`,
            );
          }
          const stuck = all.filter((x) => !x.busy && !x.stale && !x.noTools).map((x) => x.text);
          if (!stuck.length) continue;
          // "No host available" now may only mean that another host is in
          // maintenance mode -- one this plan brings back before it gets here.
          const comesBack = hosts
            .slice(0, hosts.indexOf(h))
            .some((x) => !x.enabled && stepsFor(x, o).some((st) => st.kind === "enable"));
          // Hosts in maintenance mode that this plan leaves there.
          const staysDown = u.hosts.filter((x) => x.ref !== h.ref && !x.enabled && !hosts.includes(x)).map((x) => x.name);
          const message = `VMs on ${h.name} cannot be migrated to another host: ${stuck.slice(0, 5).join(", ")}${stuck.length > 5 ? ", …" : ""}`;
          const noHost = stuck.every((x) => x.includes("(NO_HOSTS_AVAILABLE)"));
          if (comesBack && noHost) {
            warnings.push(`${message}. Another host is in maintenance mode; the check is repeated when ${h.name} is updated.`);
          } else if (noHost && staysDown.length) {
            blockers.push(`${message}. ${staysDown.join(", ")} ${staysDown.length === 1 ? "is" : "are"} in maintenance mode. Exit maintenance mode first.`);
          } else {
            blockers.push(message);
          }
        }
      } finally {
        await closePoolSession(s);
      }
    }
  }
  for (const h of hosts) {
    const n = needs(h, o);
    if (n.install && n.pendingVmRestart) {
      blockers.push(`${h.name} has VMs pending restart from a previous update. No further updates can be installed until they are restarted.`);
    }
    if (!o.automatic && n.install && (n.preReboot || n.preToolstack)) {
      blockers.push(
        `${h.name} has a pending ${n.preReboot ? "host restart" : "toolstack restart"} from a previous update. Enable automatic restarts, or restart the host first.`,
      );
    }
    if (!o.automatic && n.postReboot) {
      warnings.push(
        `${h.name} requires a restart after the update and remains in maintenance mode until restarted.${o.vgpuShutdown && vgpusOn(h) ? " VMs with vGPUs remain shut down until then." : ""}`,
      );
    }
    if (!o.automatic && n.postToolstack) warnings.push(`${h.name}: restart the toolstack after the update.`);
    if (n.vmRestart) warnings.push(`VMs on ${h.name} must be restarted for the update to take effect.`);
  }
  return {
    updates: u,
    poolName: u.pool.name,
    hash: u.hash,
    blockers,
    warnings,
    vgpuVms,
    noToolsVms: [...noToolsBy.values()].reduce((a, b) => a + b, 0),
    singleHostVms,
    fullTasks: hosts
      .map((h) => ({ host: h.name, tasks: fullTasksOf(h, o).map((g) => TASK_TEXT[g]) }))
      .filter((x) => x.tasks.length > 0),
    ...poolShape(
      target,
      o,
      hosts.map((h) => ({
        ref: h.ref,
        name: h.name,
        isCoordinator: h.isCoordinator,
        updates: h.updates.length,
        steps: stepsFor(h, o, vgpusOn(h), noToolsBy.get(h.ref) ?? 0, guestsBy.get(h.ref) ?? 0),
        notes: hostNotes(h, o),
      })),
    ),
  };
}

// ─── running ─────────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startJob(
  hostId: string,
  target: "pool" | string,
  options: JobOptions,
  by: string,
  onEvent: (action: string, outcome: "success" | "failure", target: string, detail?: string) => void,
  link?: string,
): Promise<{ job?: Job; blockers?: string[] }> {
  const plan = await planJob(hostId, target, options);
  if (plan.blockers.length) return { blockers: plan.blockers };
  const job: Job = {
    id: crypto.randomUUID(),
    hostId,
    poolName: plan.poolName,
    by,
    scope: target === "pool" ? "pool" : "host",
    createdAt: new Date().toISOString(),
    state: "running",
    options,
    hash: plan.hash ?? "",
    steps: [
      ...plan.hosts.flatMap((h) => h.steps.map((s) => ({ ...s, id: crypto.randomUUID(), state: "todo" as StepState }))),
      ...plan.finalSteps.map((label) => ({ id: crypto.randomUUID(), host: null, hostName: null, kind: "vms-back" as const, label, state: "todo" as StepState })),
      { id: crypto.randomUUID(), host: null, hostName: null, kind: "refresh", label: "Synchronize update information", state: "todo" },
    ],
    notes: plan.warnings,
    planNotes: plan.warnings.length,
    ...(link ? { link } : {}),
  };
  active.set(job.id, job);
  save(job);
  prune();
  onEvent("xen_update_started", "success", `pool ${job.poolName}`, plan.hosts.map((h) => `${h.name}: ${h.steps.map((s) => s.label).join(", ")}`).join("; "));
  run(job, onEvent).finally(() => active.delete(job.id));
  return { job };
}

// ─── rolling pool upgrade ────────────────────────────────────────────────────
// As XenCenter's Rolling Pool Upgrade wizard: its pre-checks
// (RollingUpgradeWizardPrecheckPage) and, per host, coordinator first,
// EvacuateHostPlanAction, UpgradeAutomatedHostPlanAction or
// UpgradeManualHostPlanAction, and BringBabiesBackAction with enableOnly --
// which takes the host out of maintenance mode and leaves the VMs where they are.

/** Where an upgrade's hosts install from, with the password: in memory only, never in the job file. */
const gu = globalThis as unknown as { _xenUpgradeUrls?: Map<string, string> };
const upgradeUrls = (gu._xenUpgradeUrls ??= new Map());

/** While a host installs: each time this passes, the step says it is still waiting (XenCenter: every 20 minutes). */
const UPGRADE_SLOW_MS = Number(process.env.XENMAN_XU_UPGRADE_SLOW_MS) || 20 * 60 * 1000;
/** XenCenter's CheckAndPlugPBDs: a host's storage gets 120 seconds to be plugged, then it is plugged. */
const PBD_WAIT_MS = Number(process.env.XENMAN_XU_PBD_WAIT_MS) || 120 * 1000;
/** XenCenter's BringBabiesBack: 60 tries, 5 seconds apart, to take the host out of maintenance mode. */
const ENABLE_TRIES = 60;
const ENABLE_WAIT_MS = Number(process.env.XENMAN_XU_ENABLE_WAIT_MS) || 5000;

/** The upload task of a supplemental pack, once its bytes are sent. */
const SUPP_UPLOAD_MS = 60 * 60 * 1000;
/** A VM's clean reboot, which the pack may ask for. */
const VM_REBOOT_MS = 30 * 60 * 1000;

/** Util.DiskSizeString, as the upload progress shows it. */
const sizeText = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${(n / 1024 ** 2).toFixed(1)} MB`);

/**
 * PatchPrecheckCheck.FindProblem for an update: XenCenter's words for what
 * Pool_update.precheck refused on a host.
 */
export function precheckProblem(err: unknown, host: string, update: string): string {
  const byCode = (code: string, p2: string, p3: string): string | null => {
    switch (code) {
      case "UPDATE_PRECHECK_FAILED_WRONG_SERVER_VERSION":
        return `${host}: This update is not compatible with this server version.`;
      case "UPDATE_PRECHECK_FAILED_CONFLICT_PRESENT":
        return `${host}: Conflicting update(s) are present: ${p2}`;
      case "UPDATE_PRECHECK_FAILED_PREREQUISITE_MISSING":
        return `${host}: Prerequisite update(s) are missing: ${p3}`;
      case "UPDATE_PRECHECK_FAILED_OUT_OF_SPACE":
      case "OUT_OF_SPACE":
        return `There is not enough space on '${host}' to install update '${update}'.`;
      case "LICENCE_RESTRICTION":
        return `${host}: This operation is not allowed with your current license`;
    }
    return null;
  };
  const code = err instanceof Error ? err.message : "";
  const data = err instanceof XenApiError ? (err.data ?? []).map(String) : [];
  if (code === "UPDATE_PRECHECK_FAILED_UNKNOWN_ERROR") {
    // The precheck's own report: <error errorcode="..."><found/><required/></error>.
    const xml = /<error.+<\/error>/.exec((data[1] ?? "").replace(/\n/g, ""))?.[0];
    const inner = xml ? /errorcode="([^"]*)"/.exec(xml)?.[1] : undefined;
    if (xml && inner) {
      const tag = (t: string) => new RegExp(`<${t}>(.*?)</${t}>`).exec(xml)?.[1] ?? "";
      return byCode(inner, tag("found"), tag("required")) ?? `${host}: ${friendlyXapiError(new XenApiError(inner, 0, []))}`;
    }
  }
  return byCode(code, data[1] ?? "", data[2] ?? "") ?? `${host}: ${friendlyXapiError(err)}`;
}

export interface UpgradeOptions {
  mode: "automatic" | "manual";
  /** automatic: the install location (installUrl), with user and password if any. */
  url?: string;
  mail?: boolean;
  /** A supplemental pack uploaded for this upgrade (its id in lib/supp-pack-store.ts). */
  suppPack?: string;
}

/** The supplemental packs running upgrades still need. */
export function suppPacksInUse(): Set<string> {
  return new Set([...active.values()].map((j) => j.upgrade?.suppPack?.id).filter((x): x is string => !!x));
}

export interface UpgradePlan {
  poolName: string;
  hosts: (Plan["hosts"][number] & { from: string })[];
  /** Problems: the upgrade cannot start. */
  blockers: string[];
  warnings: string[];
  /** The version on the installation files (automatic mode), e.g. "9.0.0". */
  target: string | null;
  /** The end user agreements fetched from the hosts, to be accepted before the start. */
  eua: string[];
}

type Recs = Record<string, Record<string, unknown>>;

/**
 * What a rolling pool upgrade would do and what stands in its way, as
 * XenCenter's pre-checks find it for a pool on XenServer 8 -- without changing
 * anything. Checks XenCenter runs only for older versions are left out
 * (hotfix, vSwitch controller, Health Check, legacy SSL, iLO, container
 * management, PV guests, GFS2).
 */
export async function planUpgrade(hostId: string, o: UpgradeOptions): Promise<UpgradePlan> {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const s = await openPoolSession(hostId);
  try {
    const get = (cls: string) => call<Recs>(s, `${cls}.get_all_records`).catch(() => ({}) as Recs);
    const [pools, hostRecs, vms, vbds, vdis, srs, pbds, gms] = await Promise.all([
      call<Recs>(s, "pool.get_all_records"),
      call<Recs>(s, "host.get_all_records"),
      get("VM"),
      get("VBD"),
      get("VDI"),
      get("SR"),
      get("PBD"),
      get("VM_guest_metrics"),
    ]);
    const pool = Object.values(pools)[0] ?? {};
    const poolName = String(pool.name_label ?? "");
    const master = String(pool.master ?? "");
    const name = (ref: string) => String(hostRecs[ref]?.name_label ?? ref);
    const vmName = (ref: string) => String(vms[ref]?.name_label ?? ref);
    const sv = (ref: string) => hostRecs[ref]?.software_version as Record<string, unknown> | undefined;
    const all = Object.keys(hostRecs);
    const live = new Map<string, boolean>();
    await Promise.all(all.map(async (ref) => live.set(ref, await call<boolean>(s, "host_metrics.get_live", String(hostRecs[ref].metrics)).catch(() => false))));
    const isLive = (ref: string) => live.get(ref) === true;

    // Pool.HostsToUpgrade: all hosts, the coordinator first -- or, once the
    // coordinator is upgraded, those not on its version.
    const coordinatorKey = versionKey(sv(master));
    const coordinatorUpgraded = all.some((ref) => versionKey(sv(ref)) !== coordinatorKey);
    const order = (a: string, b: string) => (a === master ? -1 : b === master ? 1 : name(a).localeCompare(name(b), undefined, { numeric: true }));
    const refs = all.filter((ref) => !coordinatorUpgraded || versionKey(sv(ref)) !== coordinatorKey).sort(order);
    // Upgrade Options: a supplemental pack, installed on each host after its
    // upgrade -- on hosts upgraded already too, as GenerateHostPlans takes all.
    const pack = o.suppPack ? getSuppPack(o.suppPack) : null;
    if (o.suppPack && (!pack || pack.hostId !== hostId)) blockers.push("The supplemental pack is no longer available. Select the file again.");
    // XenMan runs one job per pool at a time.
    if (listJobs(hostId).some((j) => j.state === "running")) blockers.push("An update or upgrade is already in progress on this pool.");

    // Checking host liveness status
    for (const ref of refs) {
      const other = (hostRecs[ref].other_config as Record<string, string>) || {};
      if (!isLive(ref)) blockers.push(`${name(ref)}: Server is unreachable.`);
      else if (!hostRecs[ref].enabled || other.MAINTENANCE_MODE === "true") {
        blockers.push(`Server ${name(ref)} will be put into maintenance mode when required. You must start with all servers enabled.`);
      }
    }
    const checked = refs.filter(isLive);

    // The installation files (automatic mode only): readiness, EUA, partition layout.
    let target: string | null = null;
    let platform: string | null = null;
    const eua: string[] = [];
    if (o.mode === "automatic") {
      const url = o.url ?? "";
      if (!url) blockers.push("Enter the location of the installation files.");
      else {
        // Host.TryGetUpgradeVersion, on the first host.
        if (checked.length) {
          try {
            const v = await installVersion(s, checked[0], url);
            target = v.product;
            platform = v.platform;
          } catch {
            // unknown: the checks below treat it as XenCenter does
          }
        }
        // Checking host upgrade readiness
        for (const ref of checked) {
          const problem = await testUrl(s, ref, name(ref), url);
          if (problem) blockers.push(problem);
        }
        // Looking for an EUA to be accepted (XenServer 8.4 and later)
        if (atLeast(platform, NILE_PLATFORM)) {
          const found = await Promise.all(checked.map((ref) => installEua(s, ref, url).catch(() => null)));
          if (found.some((x) => x === null)) blockers.push("XenMan encountered an issue while trying to fetch the EUA.");
          else for (const x of found) if (x && !eua.includes(x)) eua.push(x);
        }
        // Checking partition layout
        for (const ref of checked) {
          const problem = await testSafe(s, ref, name(ref), url);
          if (problem) (atLeast(platform, CLOUD_PLATFORM) ? blockers : warnings).push(problem);
        }
      }
    }

    // Checking compatibility of server identity certificate
    for (const ref of checked) {
      try {
        const pem = await call<string>(s, "host.get_server_certificate", ref);
        const bits = new crypto.X509Certificate(pem).publicKey.asymmetricKeyDetails?.modulusLength ?? 0;
        if (bits && bits < 2048) {
          const text = `${name(ref)}: The key size of the server's identity certificate is too small.`;
          if (!platform) warnings.push(text);
          else if (atLeast(platform, CLOUD_PLATFORM)) blockers.push(text);
        }
      } catch {
        // not readable: not short, as in XenCenter
      }
    }

    // Checking HA and WLB status. WLB: XenCenter's fix pauses it and resumes it
    // afterwards; XenMan does the same when the upgrade starts.
    if (pool.ha_enabled) blockers.push(`Pool '${poolName}' cannot have HA enabled.`);
    if (pool.wlb_enabled) warnings.push(`Pool '${poolName}' cannot have WLB enabled. WLB is paused when the upgrade starts and resumed afterwards.`);

    // Checking VM migration status (AssertCanEvacuateUpgradeCheck)
    const realVm = (r: Record<string, unknown>) => !r.is_a_snapshot && !r.is_a_template && !r.is_control_domain;
    const vendors = new Set(all.map((ref) => String((hostRecs[ref].cpu_info as Record<string, string> | undefined)?.vendor ?? "")));
    const cpuProblem = vendors.size > 1 && Object.values(vms).some((v) => realVm(v) && v.power_state !== "Halted");
    const badVcpus = Object.entries(vms).find(([, v]) => {
      if (!realVm(v)) return false;
      // VM.GetCoresPerSocket: the platform key, 1 when it is missing or not a number.
      const raw = ((v.platform as Record<string, string>) || {})["cores-per-socket"];
      const cps = raw !== undefined && /^-?\d+$/.test(raw.trim()) ? parseInt(raw, 10) : 1;
      const n = Number(v.VCPUs_max) || 0;
      return cps > 0 && (n % cps !== 0 || n / cps > 16);
    });
    const evacProblems = async (ref: string): Promise<string[]> => {
      const h = name(ref);
      if (cpuProblem) {
        if (ref === master) return [`Hosts in pool '${poolName}' have incompatible CPUs`];
        warnings.push(`${h}: Check skipped because hosts in pool '${poolName}' have incompatible CPUs`);
        return [];
      }
      if (badVcpus) return [`${h}: VM '${vmName(badVcpus[0])}' has invalid vCPU settings.`];
      if (pool.ha_enabled) {
        warnings.push(`${h}: Check skipped because HA is enabled on pool ${poolName}.`);
        return [];
      }
      const out: string[] = [];
      const withProblems = new Set<string>();
      const resident = Object.entries(vms).filter(([, v]) => v.resident_on === ref);
      for (const [vm, v] of resident) {
        if (((v.other_config as Record<string, string>) || {}).auto_poweron === "true") {
          out.push(`${h}: VM ${vmName(vm)} has autostart enabled`);
          withProblems.add(vm);
          continue;
        }
        const cd = ((v.VBDs as string[]) || [])
          .map((b) => [b, vbds[b]] as const)
          .filter(([, b]) => b && b.type === "CD")
          .sort(([, a], [, b]) => String(a!.userdevice).localeCompare(String(b!.userdevice), undefined, { numeric: true }))[0];
        const sr = cd ? srs[String(vdis[String(cd[1]!.VDI)]?.SR ?? "")] : undefined;
        if (sr && (sr.is_tools_sr || sr.name_label === "XenServer Tools")) {
          out.push(`${h}: VM '${vmName(vm)}' has the tools CD in its drive.`);
          withProblems.add(vm);
        } else if (sr && sr.content_type === "iso" && !sr.shared) {
          out.push(`${h}: VM '${vmName(vm)}' has a local CD/DVD in its drive.`);
          withProblems.add(vm);
        }
      }
      if (((hostRecs[ref].license_params as Record<string, string>) || {}).restrict_xen_motion === "true") {
        for (const [vm, v] of resident) {
          if (realVm(v) && !withProblems.has(vm)) out.push(`${h}: Cannot migrate VM '${vmName(vm)}' due to license restrictions on the server.`);
        }
        return out;
      }
      const prevent = await call<Record<string, string[]>>(s, "host.get_vms_which_prevent_evacuation", ref).catch(() => ({}) as Record<string, string[]>);
      for (const [vm, why] of Object.entries(prevent)) {
        if (withProblems.has(vm)) continue;
        const v = vms[vm];
        const n = vmName(vm);
        const gm = v ? gms[String(v.guest_metrics)] : undefined;
        // GetMoreSpecificReasonForCannotMigrateVm: no up-to-date drivers.
        const noTools = !gm || !gm.PV_drivers_detected;
        const cannot = (reason: string) =>
          noTools ? `${h}: Cannot migrate VM '${n}', because it doesn't have up-to-date drivers installed.` : `${h}: Cannot migrate VM '${n}'${reason}`;
        switch ((why || [])[0]) {
          case "VM_REQUIRES_SR": {
            // [VM_REQUIRES_SR, vm, sr]. An SR XenCenter cannot resolve: the plain "Cannot migrate VM".
            const r = srs[String(why[2])];
            if (!r) out.push(`${h}: Cannot migrate VM '${n}'`);
            else if (r.content_type === "iso") out.push(`${h}: VM '${n}' has a local CD/DVD in its drive.`);
            else if (!r.shared) out.push(`${h}: The VM '${n}' uses local storage and cannot be migrated.`);
            break;
          }
          case "VM_MISSING_PV_DRIVERS":
            out.push(`${h}: The VM ${n} does not have XenServer VM Tools installed.`);
            break;
          case "VM_LACKS_FEATURE":
            out.push(cannot(""));
            break;
          case "VM_LACKS_FEATURE_SUSPEND":
            out.push(cannot(", because it cannot be suspended."));
            break;
          case "VM_HAS_PCI_ATTACHED":
            out.push(cannot(", because it has one or more PCI devices attached."));
            break;
          case "VM_OLD_PV_DRIVERS":
            out.push(`${h}: The VM ${n} cannot be suspended until it has up to date XenServer VM Tools.`);
            break;
          case "NO_HOSTS_AVAILABLE":
            out.push(`${h}: There are no servers available to migrate the VM '${n}' to.`);
            break;
          case "HOST_NOT_ENOUGH_FREE_MEMORY":
            out.push(
              all.length === 1
                ? `${h}: There are no servers available to migrate the VM '${n}' to.`
                : `${name(String(v?.resident_on ?? ref))}: There is not enough memory available on other servers to migrate all the VMs off this server.`,
            );
            break;
          case "VM_REQUIRES_NETWORK": {
            const net = await call<string>(s, "network.get_name_label", String(why[2])).catch(() => String(why[2]));
            out.push(`${h}: The VM '${n}' uses the network '${net}', which cannot be seen from all servers.`);
            break;
          }
          case "VM_REQUIRES_GPU":
            out.push(`${h}: Cannot migrate VM '${n}', because it has a virtual GPU attached and there is no suitable GPU available on other servers.`);
            break;
          case "VM_HAS_VGPU":
            out.push(`${h}: The VM '${n}' has one or more virtual GPUs.`);
            break;
          case "OTHER_OPERATION_IN_PROGRESS":
            out.push(`${h}: Cannot migrate VM '${n}', because it is involved in another operation currently in progress.`);
            break;
          default:
            out.push(`${h}: Cannot migrate VM '${n}'`);
        }
      }
      return out;
    };
    for (const ref of checked) blockers.push(...[...new Set(await evacProblems(ref))]);

    // Checking storage connections status (PBDsPluggedCheck)
    const seenFrom = (sr: Record<string, unknown>, host: string) =>
      ((sr.PBDs as string[]) || []).some((p) => pbds[p]?.currently_attached && pbds[p]?.host === host);
    for (const ref of checked) {
      const broken = new Set<string>();
      for (const v of Object.values(vms)) {
        if (v.power_state !== "Running" && v.power_state !== "Paused") continue;
        for (const b of (v.VBDs as string[]) || []) {
          const vdi = vdis[String(vbds[b]?.VDI ?? "")];
          const sr = vdi ? srs[String(vdi.SR)] : undefined;
          if (!sr) continue;
          const own = (sr.PBDs as string[]) || [];
          const storageHost = !sr.shared && own.length === 1 ? String(pbds[own[0]]?.host ?? "") : "";
          if ((sr.shared && !seenFrom(sr, ref)) || (!sr.shared && storageHost === ref && !seenFrom(sr, ref))) broken.add(String(sr.name_label));
        }
      }
      for (const sr of broken) blockers.push(`${name(ref)}: The '${sr}' storage repository is broken.`);
    }

    // Checking host memory status: the control domain gets more memory.
    if (o.mode === "automatic" && o.url) {
      for (const ref of checked) {
        const after = await dom0MemoryAfterUpgrade(s, ref, o.url);
        if (after === null) continue;
        const dom0 = Object.entries(vms).find(([, v]) => v.is_control_domain && v.resident_on === ref);
        let now = 0;
        if (dom0) {
          now = await call<string>(s, "VM_metrics.get_memory_actual", String(dom0[1].metrics))
            .then(Number)
            .catch(() => Number(dom0[1].memory_dynamic_min) || 0);
        }
        if (after > now) warnings.push(`${name(ref)}: This server might not be able to accommodate all its VMs after the upgrade, due to an increase in Control Domain memory.`);
      }
    }

    // Checking for deprecated storage repositories
    if (isLive(master) && Object.values(srs).some((x) => x.type === "lvmofcoe") && (!platform || atLeast(platform, CLOUD_PLATFORM))) {
      warnings.push(`${poolName}: Support for Software FCoE SRs has been deprecated in XenServer 8`);
    }

    const install = o.mode === "automatic" ? `Install XenServer${target ? ` ${target}` : ""}` : "Install XenServer";
    const hosts = (pack ? [...all].sort(order) : refs).map((ref) => {
      const st = (kind: JobStep["kind"], label: string) => ({ host: ref, hostName: name(ref), kind, label });
      const supp = pack ? [st("supp-pack", `Install update '${pack.name}'`)] : [];
      return {
        ref,
        name: name(ref),
        isCoordinator: ref === master,
        updates: 0,
        from: versionText(sv(ref)),
        steps: refs.includes(ref)
          ? [
              st("maintenance", "Enter maintenance mode"),
              st("evacuate", "Migrate VMs off the host"),
              st("upgrade", install),
              st("pbds", "Reconnect storage"),
              st("enable", "Exit maintenance mode"),
              ...supp,
            ]
          : supp,
      };
    });
    return { poolName, hosts, blockers, warnings, target, eua };
  } finally {
    await closePoolSession(s);
  }
}

export async function startUpgrade(
  hostId: string,
  o: UpgradeOptions,
  euaAccepted: boolean,
  by: string,
  onEvent: (action: string, outcome: "success" | "failure", target: string, detail?: string) => void,
  link?: string,
): Promise<{ job?: Job; blockers?: string[] }> {
  const plan = await planUpgrade(hostId, o);
  const blockers = [...plan.blockers];
  if (plan.eua.length && !euaAccepted) blockers.push("You must accept the End User Agreement (EUA)");
  if (blockers.length) return { blockers };
  // The audit log tells upgrades from updates.
  const ev = (action: string, outcome: "success" | "failure", target: string, detail?: string) =>
    onEvent(action.replace(/^xen_update_/, "xen_upgrade_"), outcome, target, detail);
  const job: Job = {
    id: crypto.randomUUID(),
    type: "upgrade",
    hostId,
    poolName: plan.poolName,
    by,
    scope: "pool",
    createdAt: new Date().toISOString(),
    state: "running",
    // Every host is emptied and restarted; VMs stay where they went.
    options: {
      automatic: true,
      moveVmsBack: false,
      evacuateAlways: true,
      vgpuShutdown: false,
      skipFailingHosts: false,
      mail: o.mail !== false,
    },
    hash: "",
    upgrade: {
      mode: o.mode,
      ...(o.mode === "automatic" && o.url ? { url: maskUrl(o.url) } : {}),
      ...(plan.target ? { target: plan.target } : {}),
      hosts: Object.fromEntries(plan.hosts.filter((h) => h.steps.some((x) => x.kind === "upgrade")).map((h) => [h.ref, { name: h.name, from: h.from }])),
      ...(o.suppPack ? { suppPack: { id: o.suppPack, name: getSuppPack(o.suppPack)?.name ?? "supplemental pack" } } : {}),
    },
    steps: plan.hosts.flatMap((h) => h.steps.map((s) => ({ ...s, id: crypto.randomUUID(), state: "todo" as StepState }))),
    notes: plan.warnings,
    planNotes: plan.warnings.length,
    ...(link ? { link } : {}),
  };
  if (o.mode === "automatic" && o.url) upgradeUrls.set(job.id, o.url);
  active.set(job.id, job);
  save(job);
  prune();
  ev(
    "xen_update_started",
    "success",
    `pool ${job.poolName}`,
    `${o.mode === "automatic" ? `automatic, from ${job.upgrade!.url}${plan.target ? `, XenServer ${plan.target}` : ""}` : "manual"}: ${plan.hosts.map((h) => h.name).join(", ")}${job.upgrade!.suppPack ? `, then supplemental pack ${job.upgrade!.suppPack.name}` : ""}`,
  );
  run(job, ev).finally(() => {
    active.delete(job.id);
    upgradeUrls.delete(job.id);
    // The pack's copy here is no longer needed once the upgrade has ended.
    if (job.upgrade?.suppPack) void removeSuppPack(job.upgrade.suppPack.id);
  });
  return { job };
}

/** A session that survives the coordinator going away: reopened when needed. */
class Conn {
  s: PoolSession | null = null;
  constructor(private hostId: string) {}
  async get(): Promise<PoolSession> {
    if (!this.s) this.s = await openPoolSession(this.hostId);
    return this.s;
  }
  async call<T>(method: string, ...params: unknown[]): Promise<T> {
    try {
      return await call<T>(await this.get(), method, ...params);
    } catch (err) {
      if (err instanceof Error && /SESSION_INVALID|fetch .*failed|ECONNREFUSED|ECONNRESET|socket hang up/i.test(err.message)) {
        this.s = null;
        return call<T>(await this.get(), method, ...params);
      }
      throw err;
    }
  }
  async task(method: string, timeout: number, ...params: unknown[]): Promise<string> {
    return this.stoppable(() => false, method, timeout, ...params);
  }
  /** A task cancelled once `cancelWhen` says so; StopRequested is thrown then. */
  async stoppable(cancelWhen: () => boolean, method: string, timeout: number, ...params: unknown[]): Promise<string> {
    const s = await this.get();
    const task = await call<string>(s, method, ...params);
    markInternalTask(task);
    return awaitTask(s, task, timeout, undefined, cancelWhen);
  }
  /** Waits until the pool answers again -- after a coordinator restart. `tick` runs while it waits. */
  async reconnect(deadline: number, tick: () => void = () => {}): Promise<void> {
    this.s = null;
    for (;;) {
      try {
        await this.get();
        return;
      } catch (err) {
        // A host that came back with another certificate is not waited for.
        if (err instanceof CertMismatchError) throw err;
        if (Date.now() > deadline) throw new Error("The pool did not respond within the expected time");
        tick();
        await sleep(POLL_MS);
      }
    }
  }
  async close() {
    if (this.s) await closePoolSession(this.s);
  }
}

async function run(job: Job, onEvent: (action: string, outcome: "success" | "failure", target: string, detail?: string) => void) {
  const c = new Conn(job.hostId);
  /** The update has ended: tell the administrators, if asked to. In the background. */
  const mailEnd = () => {
    if (!job.options.mail) return;
    void mailJobEnded(job).then((r) => onEvent("xen_update_mail", r.sent ? "success" : "failure", `pool ${job.poolName}`, r.detail));
  };
  // Once stopped, the wrap-up itself must not be stopped again.
  let wrappingUp = false;
  const stopping = () => Boolean(job.stopRequested) && !wrappingUp;
  /** A wait that ends early, with StopRequested, when the job is asked to stop. */
  const pause = async (ms: number) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (stopping()) throw new StopRequested();
      await sleep(Math.min(1000, until - Date.now()));
    }
  };
  const never = () => false;
  /**
   * Workload Balancing moves VMs on its own judgement: not while this job
   * empties hosts and brings VMs back. Paused only if it was acting, so a WLB
   * someone paused on purpose stays paused afterwards too.
   */
  const pauseWlb = async () => {
    const [p] = await c.call<string[]>("pool.get_all");
    const [url, acting] = await Promise.all([
      c.call<string>("pool.get_wlb_url", p).catch(() => ""),
      c.call<boolean>("pool.get_wlb_enabled", p).catch(() => false),
    ]);
    if (!url || !acting) return;
    try {
      await c.call("pool.set_wlb_enabled", p, false);
    } catch (e) {
      throw new Error(`Workload Balancing could not be paused (${friendlyXapiError(e)}). No changes were made`);
    }
    job.wlbPaused = true;
    save(job);
    onEvent("xen_update_wlb", "success", `pool ${job.poolName}`, `Workload Balancing paused for the ${noun(job)}`);
  };
  /** Restarts a host's toolstack and waits until the pool counts it as online again. */
  const restartToolstack = async (step: JobStep, h: string) => {
    const isCoordinator = (await c.call<string[]>("pool.get_all").then((p) => c.call<string>("pool.get_master", p[0]))) === h;
    await c.call("host.restart_agent", h).catch(() => {});
    await sleep(POLL_MS);
    if (isCoordinator) await c.reconnect(Date.now() + UP_MS);
    // A member's toolstack has to report back to the coordinator before the
    // pool counts the host as online again.
    const upBy = Date.now() + UP_MS;
    while (!(await c.call<boolean>("host_metrics.get_live", await c.call<string>("host.get_metrics", h)).catch(() => false))) {
      if (Date.now() > upBy) throw new Error("The host did not respond after the toolstack restart");
      if (step.detail !== "waiting for the host") {
        step.detail = "waiting for the host";
        save(job);
      }
      await sleep(POLL_MS);
    }
    if (step.detail === "waiting for the host") step.detail = undefined;
  };

  // NVIDIA GPUs that carried migration data when the job began. XAPI reads it
  // from the host's GPU monitor when its toolstack starts; started before the
  // monitor was ready, it stays empty -- and then no vGPU VM on that host may
  // be migrated (XenCenter hides "Migrate"), seen in the field.
  const gpusWithData = new Map<string, string>();
  try {
    const pgpus = await c.call<Record<string, Record<string, unknown>>>("PGPU.get_all_records");
    for (const [ref, g] of Object.entries(pgpus)) {
      const meta = (g.compatibility_metadata as Record<string, string>) || {};
      if (meta.nvidia) gpusWithData.set(ref, String(g.host));
    }
  } catch {
    // no GPUs, or an older XenServer: nothing to watch
  }
  const gpusMissingData = async (h: string): Promise<number> => {
    const watched = [...gpusWithData].filter(([, host]) => host === h).map(([ref]) => ref);
    if (!watched.length) return 0;
    const pgpus = await c.call<Record<string, Record<string, unknown>>>("PGPU.get_all_records").catch(() => ({}));
    return watched.filter((ref) => !((pgpus as Record<string, Record<string, unknown>>)[ref]?.compatibility_metadata as Record<string, string> | undefined)?.nvidia).length;
  };
  const waitForGpuData = async (step: JobStep, h: string): Promise<boolean> => {
    const until = Date.now() + GPU_WAIT_MS;
    for (;;) {
      if ((await gpusMissingData(h)) === 0) return true;
      if (Date.now() > until) return false;
      step.detail = "waiting for the GPUs to report migration data";
      save(job);
      await sleep(POLL_MS);
    }
  };
  /**
   * After a toolstack or host restart: the GPUs' migration data must be back
   * before VMs move. Missing after a wait, the toolstack is restarted once
   * more -- by then the GPU monitor runs -- and if that does not help either,
   * the job stops before any VM gets stuck.
   */
  const gpusReady = async (step: JobStep, h: string) => {
    if (![...gpusWithData.values()].includes(h)) return;
    if (await waitForGpuData(step, h)) {
      if (step.detail?.startsWith("waiting for the GPUs")) step.detail = undefined;
      return;
    }
    step.detail = "no GPU migration data; restarting the toolstack again";
    save(job);
    await restartToolstack(step, h);
    if (await waitForGpuData(step, h)) {
      step.detail = "GPU migration data available after a second toolstack restart";
      return;
    }
    throw new Error(
      `The GPUs on ${step.hostName} report no migration data. VMs with vGPUs cannot be migrated. ` +
        "On the host: systemctl restart xcp-rrdd-gpumon && xe-toolstack-restart",
    );
  };

  // Where each VM ran before this job moved it: its way home.
  const home = new Map<string, string>();
  // Hosts skipped and not (yet) done on their second try.
  const unresolved = new Set<string>();
  // Hosts whose step failed because another operation held the pool, and
  // whether the coordinator's toolstack was restarted for it (once per update).
  const poolBusyHosts = new Map<string, string>();
  let coordinatorRestarted = false;
  // VMs whose way back failed for good (a passed-through device, a vGPU):
  // not tried again by a later step.
  const gaveUp = new Set<string>();
  const begin = (s: JobStep) => {
    s.state = "running";
    s.startedAt = new Date().toISOString();
    save(job);
  };
  const end = (s: JobStep, state: StepState, detail?: string) => {
    s.state = state;
    s.finishedAt = new Date().toISOString();
    if (detail) s.detail = detail;
    // A retry's progress note has no business on a finished step.
    else if (state === "done" && /attempt \d+ of \d+/.test(s.detail ?? "")) s.detail = "completed after retry";
    save(job);
  };
  /**
   * Runs `fn`, and when it fails in a way `retryable` accepts, waits and runs
   * it again -- up to RETRY_DELAYS_MS.length more times. The step shows which
   * attempt it is on and why the last one failed.
   */
  const retry = async <T>(
    step: JobStep,
    fn: () => Promise<T>,
    retryable: (err: unknown) => boolean,
    what = "",
  ): Promise<{ value: T; attempts: number }> => {
    const total = RETRY_DELAYS_MS.length + 1;
    for (let attempt = 1; ; attempt++) {
      try {
        return { value: await fn(), attempts: attempt };
      } catch (err) {
        if (err instanceof StopRequested || attempt >= total || !retryable(err)) throw err;
        const wait = RETRY_DELAYS_MS[attempt - 1];
        step.detail = `${what}attempt ${attempt} of ${total} failed (${friendlyXapiError(err)}); retrying in ${Math.round(wait / 1000)} s`;
        save(job);
        await pause(wait);
        step.detail = `${what}attempt ${attempt + 1} of ${total}`;
        save(job);
      }
    }
  };

  // ─── an evacuation XenServer does not finish ─────────────────────────────
  /** Evacuation tasks this job cancelled: XenServer may keep them on the host. */
  const abandoned = new Set<string>();
  const isDom0 = new Map<string, boolean>();
  /** Nothing but the control domain left on the host. */
  const hostEmpty = async (h: string): Promise<boolean> => {
    for (const vm of await c.call<string[]>("host.get_resident_VMs", h)) {
      if (!isDom0.has(vm)) isDom0.set(vm, await c.call<boolean>("VM.get_is_control_domain", vm).catch(() => false));
      if (!isDom0.get(vm)) return false;
    }
    return true;
  };
  /** Hosts XenServer still marks as being evacuated by a task this job cancelled. */
  const stuckHosts = async (): Promise<{ ref: string; name: string }[]> => {
    if (!abandoned.size) return [];
    const recs = await c.call<Record<string, Record<string, unknown>>>("host.get_all_records");
    return Object.entries(recs)
      .filter(([, r]) => Object.keys((r.current_operations as Record<string, string>) || {}).some((t) => abandoned.has(t)))
      .map(([ref, r]) => ({ ref, name: String(r.name_label || ref) }));
  };
  /** Waits a little for stuck hosts to clear by themselves; their names if they do not. */
  const stillStuck = async (wait: (ms: number) => Promise<unknown>) => {
    const until = Date.now() + STUCK_CLEAR_MS;
    let stuck = await stuckHosts();
    while (stuck.length && Date.now() < until) {
      await wait(Math.max(1000, Math.min(POLL_MS, until - Date.now())));
      stuck = await stuckHosts();
    }
    return stuck;
  };
  /**
   * XenServer keeps hosts marked as being evacuated: no VM can move to them.
   * Seen in the field, through the host's own restart; restarting the
   * coordinator's toolstack cleared it. That cuts every tool off for a minute,
   * so it is asked for: the job waits -- with a mail, if mails are on -- until
   * an administrator confirms in XenMan, or stops it.
   */
  const askForCoordinatorRestart = async (step: JobStep, stuck: { ref: string; name: string }[]) => {
    const [pool] = await c.call<string[]>("pool.get_all");
    const coordinator = await c.call<string>("pool.get_master", pool);
    const coordinatorName = await c.call<string>("host.get_name_label", coordinator).catch(() => "the pool coordinator");
    const names = stuck.map((x) => x.name);
    const list = names.join(", ");
    const reason =
      `${list} ${names.length === 1 ? "is" : "are"} still marked as being evacuated after a cancelled evacuation. VM migrations to ` +
      `${names.length === 1 ? "this host" : "these hosts"} are refused until the toolstack on the pool coordinator ${coordinatorName} is restarted. ` +
      "VMs continue to run. Connections to the pool are interrupted for approximately one minute.";
    job.attention = { reason, hostNames: names, coordinatorName, since: new Date().toISOString() };
    const before = step.detail;
    step.detail = `waiting for an administrator to restart the toolstack on ${coordinatorName}`;
    save(job);
    onEvent("xen_update_attention", "failure", `pool ${job.poolName}`, reason);
    if (job.options.mail) {
      void mailJobAttention(job).then((r) => onEvent("xen_update_mail", r.sent ? "success" : "failure", `pool ${job.poolName}`, `attention needed: ${r.detail}`));
    }
    while (!job.attention?.confirmedBy) {
      if (stopping()) {
        job.attention = undefined;
        save(job);
        throw new StopRequested();
      }
      await sleep(1000);
    }
    const by = job.attention.confirmedBy;
    step.detail = `restarting the toolstack on ${coordinatorName} (confirmed by ${by})`;
    save(job);
    onEvent("xen_update_coordinator_toolstack", "success", `host ${coordinatorName}`, `confirmed by ${by}: ${list} stayed marked as being evacuated`);
    await restartToolstack(step, coordinator);
    const still = await stillStuck(sleep);
    job.attention = undefined;
    if (still.length) {
      save(job);
      throw new Error(`${still.map((x) => x.name).join(", ")} still marked as being evacuated after the toolstack restart on ${coordinatorName}`);
    }
    abandoned.clear();
    job.notes.push(`${list} remained marked as being evacuated after a cancelled evacuation. The toolstack on the pool coordinator ${coordinatorName} was restarted (confirmed by ${by}).`);
    step.detail = before;
    save(job);
  };
  /** Before VMs move: no host is left blocked by an evacuation this job cancelled. */
  const released = async (step: JobStep) => {
    const stuck = await stillStuck(pause);
    if (stuck.length) await askForCoordinatorRestart(step, stuck);
  };
  /** Async.host.evacuate, ended early when the host is empty but the task hangs. */
  const evacuate = async (step: JobStep, h: string, cancel: () => boolean): Promise<void> => {
    const s = await c.get();
    const task = await call<string>(s, "Async.host.evacuate", h);
    markInternalTask(task);
    let result: string;
    try {
      result = await awaitTask(s, task, EVACUATE_MS, undefined, cancel, { check: () => hostEmpty(h), afterMs: EVAC_EMPTY_MS });
    } catch (err) {
      // Timed out, cancelled by awaitTask: XenServer may still hold on to it.
      if (err instanceof TaskTimeout) {
        abandoned.add(task);
        await released(step);
      }
      throw err;
    }
    if (result === SETTLED) {
      abandoned.add(task);
      job.notes.push(
        `Evacuation of ${step.hostName} did not complete although no VMs remained. The task was cancelled after ${Math.round(EVAC_EMPTY_MS / 60000) || 1} min.`,
      );
      save(job);
      await released(step);
    }
  };

  /**
   * What the host itself now says is left to do. The metadata may not have
   * said -- and XenServer will not let a host out of maintenance mode while
   * anything mandatory is pending -- so the steps for it are added here.
   *
   * With automatic restarts, what is recommended is done too (XenServer lists a
   * failed live patch there, as a host restart), and with the option what only
   * full effectiveness needs. Older XenServer releases have neither list.
   */
  const followPending = async (applied: JobStep) => {
    const h = applied.host!;
    const list = (field: string) => c.call<string[]>(`host.get_${field}`, h).catch(() => [] as string[]);
    const mandatory = await list("pending_guidances");
    const recommended = await list("pending_guidances_recommended");
    const full = await list("pending_guidances_full");
    const auto = job.options.automatic;
    const withFull = auto && !!job.options.fullEffectiveness;
    const livepatchFailed = recommended.includes("reboot_host_on_livepatch_failure");
    const pending = [...mandatory, ...(auto ? recommended : []), ...(withFull ? full : [])];
    const at = job.steps.indexOf(applied);
    const later = job.steps.slice(at + 1).filter((x) => x.host === h);
    const has = (kind: JobStep["kind"]) => later.some((x) => x.kind === kind);
    const reboot = pending.some((p) => p.startsWith("reboot_host"));
    const toolstack = !reboot && pending.includes("restart_toolstack");
    if (pending.includes("restart_device_model") || pending.includes("restart_vm")) {
      job.notes.push(`VMs on ${applied.hostName} must be restarted for the update to take effect.`);
    }
    if (!auto && livepatchFailed) {
      job.notes.push(`Live patch failed on ${applied.hostName}. Restart the host to complete the update.`);
    }
    // Said, not done: optional, and not chosen.
    const fullLeft = withFull
      ? []
      : [...new Set(full.map(guidanceOfPending).filter((g): g is Guidance => g !== null))].filter((g) => {
          // What a restart done anyway covers.
          if (reboot || has("reboot")) return g === "RestartDeviceModel";
          return !(g === "RestartToolstack" && (toolstack || has("toolstack")));
        });
    if (fullLeft.length) {
      job.notes.push(
        `Tasks for full effectiveness not performed on ${applied.hostName}: ${fullLeft.map((g) => TASK_TEXT[g]).join(", ")}.`,
      );
    }
    if (!reboot && !toolstack) return;
    if ((reboot && has("reboot")) || (toolstack && (has("toolstack") || has("reboot")))) return;

    const mk = (kind: JobStep["kind"], label: string): JobStep => ({
      id: crypto.randomUUID(), host: h, hostName: applied.hostName, kind, label, state: "todo",
    });
    if (!job.options.automatic) {
      // Left in maintenance mode, as XenServer requires, and said so.
      for (const x of later) if (x.kind === "enable" || x.kind === "vgpu-on" || x.kind === "vms-back") x.state = "skipped";
      job.notes.push(
        `${applied.hostName} requires a ${reboot ? "host restart" : "toolstack restart"} to complete the update and remains in maintenance mode until then.`,
      );
      save(job);
      return;
    }
    const insert: JobStep[] = [];
    const evacuated = job.steps.slice(0, at).some((x) => x.host === h && x.kind === "evacuate");
    // Emptied only now: VMs with a vGPU are shut down rather than migrated here
    // too, or the option would not hold when the metadata kept quiet.
    const vgpus = reboot && !evacuated && job.options.vgpuShutdown ? ((await vgpuFacts(await c.get())).vms.get(h)?.length ?? 0) : 0;
    if (vgpus) insert.push(mk("vgpu-off", vgpuOffLabel(vgpus)));
    if (reboot && !evacuated) insert.push(mk("evacuate", "Evacuate host"));
    // Why: the strongest reason the host gives.
    const why = (p: (x: string) => boolean) =>
      mandatory.some(p) ? "required by the update" : livepatchFailed && reboot ? "live patch failed" : recommended.some(p) ? "recommended" : "full effectiveness";
    insert.push(
      reboot
        ? mk("reboot", `Restart host (${why((x) => x.startsWith("reboot_host"))})`)
        : mk("toolstack", `Restart toolstack (${why((x) => x === "restart_toolstack")})`),
    );
    job.steps.splice(at + 1, 0, ...insert);
    const enableAt = () => job.steps.findIndex((x, i) => i > at && x.host === h && x.kind === "enable");
    if (reboot && !evacuated && job.options.moveVmsBack) {
      if (!has("vms-back") && enableAt() >= 0) job.steps.splice(enableAt() + 1, 0, mk("vms-back", "Migrate VMs back"));
      if (job.scope === "pool" && !job.steps.some((x) => x.kind === "vms-back" && !x.host)) {
        const refresh = job.steps.findIndex((x) => x.kind === "refresh");
        job.steps.splice(refresh, 0, { ...mk("vms-back", BACK_TO_HOMES), host: null, hostName: null });
      }
    }
    if (vgpus && enableAt() >= 0) job.steps.splice(enableAt() + 1, 0, mk("vgpu-on", VGPU_ON));
    save(job);
  };

  /**
   * Shuts down the VMs with a vGPU on a host: cleanly, and after SHUTDOWN_MS
   * -- or at once when the VM refuses, e.g. without a guest agent -- the hard
   * way. Recorded before anything happens, so a stop, a failure or a restart
   * of XenMan still knows which VMs to start again.
   */
  const vgpuOff = async (step: JobStep, h: string) => {
    // A pool of one host (shutdownVms): every running VM; otherwise those with a vGPU.
    const vms = job.options.shutdownVms ? await runningGuests(await c.get(), h) : ((await vgpuFacts(await c.get())).vms.get(h) ?? []);
    const known = new Set((job.vgpuStopped ?? []).filter((x) => !x.started).map((x) => x.vm));
    job.vgpuStopped = [
      ...(job.vgpuStopped ?? []),
      ...vms
        .filter((x) => !known.has(x.vm))
        .map((x) => ({ ...x, host: h, hostName: step.hostName, ...(job.options.shutdownVms ? { reason: "single-host" as const } : {}) })),
    ];
    save(job);
    const forced: string[] = [];
    await Promise.all(
      vms.map(async ({ vm, name }) => {
        try {
          await c.task("Async.VM.clean_shutdown", SHUTDOWN_MS, vm);
        } catch {
          if ((await c.call<string>("VM.get_power_state", vm).catch(() => "")) === "Halted") return;
          await c.task("Async.VM.hard_shutdown", HARD_SHUTDOWN_MS, vm);
          forced.push(name);
        }
      }),
    );
    end(step, "done", `${vms.length} shut down${forced.length ? `; forced off: ${forced.join(", ")}` : ""}`);
  };

  /** Shuts a VM down cleanly; after SHUTDOWN_MS, or when it refuses, the hard way. True when it took the hard way. */
  const shutDown = async (vm: string): Promise<boolean> => {
    try {
      await c.task("Async.VM.clean_shutdown", SHUTDOWN_MS, vm);
      return false;
    } catch {
      if ((await c.call<string>("VM.get_power_state", vm).catch(() => "")) === "Halted") return false;
      await c.task("Async.VM.hard_shutdown", HARD_SHUTDOWN_MS, vm);
      return true;
    }
  };

  /**
   * The VMs without the VM Tools on a host being emptied: shut down and
   * started again where XenServer places them -- not on this host, which is
   * in maintenance mode. Recorded first, so that whatever happens, the job
   * knows to start them. Returns their names.
   */
  const restartElsewhere = async (step: JobStep, h: string): Promise<string[]> => {
    const vms = (await evacuationProblems(await c.get(), h)).filter((x) => x.noTools && !x.busy);
    if (!vms.length) return [];
    const known = new Set((job.vgpuStopped ?? []).filter((x) => !x.started).map((x) => x.vm));
    job.vgpuStopped = [
      ...(job.vgpuStopped ?? []),
      ...vms.filter((x) => !known.has(x.vm)).map((x) => ({ vm: x.vm, name: x.name, host: h, hostName: step.hostName, reason: "no-tools" as const })),
    ];
    save(job);
    const failed: string[] = [];
    for (const x of vms) {
      step.detail = `restarting ${x.name} on another host (no XenServer VM Tools)`;
      save(job);
      try {
        const hard = await shutDown(x.vm);
        await c.task("Async.VM.start", START_MS, x.vm, false, false);
        const entry = job.vgpuStopped!.find((y) => y.vm === x.vm && !y.started);
        if (entry) Object.assign(entry, { started: true, ...(hard ? { hard: true } : {}) });
        if (hard) job.notes.push(hardNote(x.name));
        save(job);
      } catch (err) {
        failed.push(`${x.name} (${friendlyXapiError(err)})`);
      }
    }
    delete step.detail;
    if (failed.length) {
      throw new Error(`not restarted on another host: ${failed.join(", ")}. They will be started on ${step.hostName} when it is available.`);
    }
    return vms.map((x) => x.name);
  };

  /**
   * Moves a VM by restarting it: shut down (after SHUTDOWN_MS the hard way),
   * then started on `to` -- or, with `to` null, where XenServer places it,
   * which is not its host while that is in maintenance mode. Recorded before
   * anything happens (vgpu-failed), so the way back is a restart too and a
   * failure still knows to start it. Never left off: when it does not start
   * on `to`, it is started wherever it can be.
   */
  const coldMove = async (vm: string, name: string, to: string | null, step: JobStep, from?: string) => {
    if (from && !(job.vgpuStopped ?? []).some((x) => x.vm === vm && x.reason === "vgpu-failed")) {
      job.vgpuStopped = [...(job.vgpuStopped ?? []), { vm, name, host: from, hostName: step.hostName, reason: "vgpu-failed", started: false }];
      save(job);
    }
    step.detail = `restarting ${name}${to ? "" : " on another host"} (its vGPU migration failed)`;
    save(job);
    await shutDown(vm);
    if (to) {
      try {
        await c.task("Async.VM.start_on", START_MS, vm, to, false, false);
      } catch (err) {
        await c.task("Async.VM.start", START_MS, vm, false, false);
        throw err;
      }
    } else {
      await c.task("Async.VM.start", START_MS, vm, false, false);
    }
    const entry = (job.vgpuStopped ?? []).find((x) => x.vm === vm && x.reason === "vgpu-failed");
    if (entry) entry.started = true;
    delete step.detail;
    save(job);
  };

  /**
   * Empties a host VM by VM, the biggest first, each to the host XenServer
   * says can run it (VM.assert_can_boot_here) with the most memory free --
   * for when its evacuation found no plan for all of them at once. A VM no
   * host takes is named, with what it needs and why not.
   */
  const moveOneByOne = async (step: JobStep, h: string, cancel: () => boolean): Promise<string> => {
    const vms: { vm: string; name: string; mem: number }[] = [];
    for (const vm of await c.call<string[]>("host.get_resident_VMs", h)) {
      const rec = await c.call<Record<string, unknown>>("VM.get_record", vm).catch(() => null);
      if (!rec || rec.is_control_domain || rec.power_state !== "Running") continue;
      vms.push({ vm, name: String(rec.name_label), mem: Number(rec.memory_dynamic_max ?? rec.memory_static_max ?? 0) });
    }
    vms.sort((a, b) => b.mem - a.mem);
    const others = (await c.call<string[]>("host.get_all")).filter((x) => x !== h);
    const noHost: string[] = [];
    let moved = 0;
    for (const { vm, name, mem } of vms) {
      if (stopping()) throw new StopRequested();
      step.detail = `migrating ${name} individually (no placement plan for all VMs)`;
      save(job);
      let best: string | null = null;
      let bestFree = -1;
      let why = "";
      for (const x of others) {
        if (!(await c.call<boolean>("host.get_enabled", x).catch(() => false))) continue;
        try {
          await c.call("VM.assert_can_boot_here", vm, x);
        } catch (e) {
          why = friendlyXapiError(e);
          continue;
        }
        const free = Number(await c.call<string>("host.compute_free_memory", x).catch(() => "0"));
        if (free > bestFree) {
          best = x;
          bestFree = free;
        }
      }
      if (!best) {
        noHost.push(`${name} (${mem ? `${GiB(mem)}, ` : ""}${why || "no suitable host"})`);
        continue;
      }
      const vgpu = (await c.call<string[]>("VM.get_VGPUs", vm).catch(() => [] as string[])).length > 0;
      try {
        await c.stoppable(vgpu ? never : cancel, "Async.VM.pool_migrate", MIGRATE_MS, vm, best, { live: "true" });
        moved++;
      } catch (e) {
        if (e instanceof StopRequested) throw e;
        if (vgpu) {
          // As everywhere: a vGPU VM is not tried live again but restarted.
          await coldMove(vm, name, null, step, h);
          moved++;
        } else {
          noHost.push(`${name} (${friendlyXapiError(e)})`);
        }
      }
    }
    delete step.detail;
    if (noHost.length) {
      throw new Error(`No suitable host found for: ${noHost.join(", ")}`);
    }
    return `${moved} migrated individually (no placement plan for all VMs)`;
  };

  /** Starts a host's VMs with a vGPU that this job shut down, on that host. */
  const vgpuOn = async (h: string): Promise<{ started: number; failed: string[] }> => {
    const failed: string[] = [];
    let started = 0;
    for (const x of (job.vgpuStopped ?? []).filter((y) => y.host === h && !y.started)) {
      try {
        // Started by someone in the meantime: nothing to do.
        if ((await c.call<string>("VM.get_power_state", x.vm).catch(() => "")) !== "Running") {
          await c.task("Async.VM.start_on", START_MS, x.vm, h, false, false);
        }
        x.started = true;
        started++;
        save(job);
      } catch (err) {
        failed.push(`${x.name} (${friendlyXapiError(err)})`);
      }
    }
    return { started, failed };
  };

  /** VMs this job shut down whose host is in service again: started; the rest said. */
  const startWhatCan = async () => {
    for (const h of new Set((job.vgpuStopped ?? []).filter((x) => !x.started).map((x) => x.host))) {
      if (await c.call<boolean>("host.get_enabled", h).catch(() => false)) await vgpuOn(h);
    }
    const off = leftOffNote(job);
    if (off) job.notes.push(off);
  };
  const after = (attempts: number) => (attempts > 1 ? ` (after ${attempts} attempts)` : "");

  // ─── rolling pool upgrade ──────────────────────────────────────────────────
  /** Members that came back with the same version: XenCenter goes on, the upgrade ends as failed. */
  const sameVersion = new Set<string>();
  const nameOf = (h: string) => job.upgrade?.hosts[h]?.name ?? h;
  /** While waiting for a host: stop when asked (XenCenter's Cancel), and say so when it takes long. */
  const waiting = (step: JobStep, text: string) => {
    const started = Date.now();
    let said = 0;
    return () => {
      if (stopping()) throw new StopRequested();
      const n = Math.floor((Date.now() - started) / UPGRADE_SLOW_MS);
      if (n > said) {
        said = n;
        step.detail = text;
        save(job);
      }
    };
  };
  /**
   * An administrator answers (Job.attention): restart, skip -- or, after a
   * certificate change, continue. A stop ends the wait.
   */
  const askAdmin = async (step: JobStep, kind: "install" | "same-version" | "certificate", reason: string, detail: string) => {
    const name = step.hostName ?? "";
    job.attention = { kind, reason, hostNames: [name], coordinatorName: name, since: new Date().toISOString() };
    const before = step.detail;
    step.detail = detail;
    save(job);
    onEvent("xen_update_attention", "failure", `host ${name}`, reason);
    if (job.options.mail) {
      void mailJobAttention(job).then((r) => onEvent("xen_update_mail", r.sent ? "success" : "failure", `pool ${job.poolName}`, `attention needed: ${r.detail}`));
    }
    while (!job.attention?.confirmedBy) {
      if (stopping()) {
        job.attention = undefined;
        save(job);
        throw new StopRequested();
      }
      await sleep(1000);
    }
    const answer = { by: job.attention.confirmedBy, choice: job.attention.choice ?? "restart" };
    job.attention = undefined;
    step.detail = before;
    save(job);
    return answer;
  };
  const hostTime = async (h: string, key: "boot_time" | "agent_start_time") =>
    parseFloat((await c.call<Record<string, string>>("host.get_other_config", h))[key] ?? "") || 0;
  const bootTime = (h: string) => hostTime(h, "boot_time");
  /**
   * RebootPlanAction.WaitForReboot: restarts the host and waits -- without a
   * time limit, as XenCenter -- until its boot time is a new one. The
   * coordinator: first gone, then the pool answers again. An upgraded
   * coordinator presenting another certificate waits for an administrator.
   */
  const rebootForUpgrade = async (step: JobStep, h: string, tick: () => void) => {
    // UpgradeHostPlanAction.Upgrade: disabled before every restart (a host that started is enabled again).
    if (await c.call<boolean>("host.get_enabled", h)) await c.call("host.disable", h);
    await waitForReboot(step, h, tick, "boot_time", "Async.host.reboot");
  };
  /** WaitForReboot itself: the restart asked for, then waited for until the host's time for it is a new one. */
  const waitForReboot = async (
    step: JobStep,
    h: string,
    tick: () => void,
    key: "boot_time" | "agent_start_time",
    method: "Async.host.reboot" | "Async.host.restart_agent",
  ) => {
    const isCoordinator = (await c.call<string[]>("pool.get_all").then((p) => c.call<string>("pool.get_master", p[0]))) === h;
    const before = await hostTime(h, key);
    await c.call<string>(method, h).then((t) => markInternalTask(t)).catch(() => {});
    if (isCoordinator) {
      for (;;) {
        try {
          c.s = null;
          await c.get();
          await c.close();
          c.s = null;
          tick();
          await sleep(POLL_MS);
        } catch (err) {
          if (err instanceof StopRequested) throw err;
          break;
        }
      }
      for (;;) {
        try {
          await c.reconnect(Number.MAX_SAFE_INTEGER, tick);
          break;
        } catch (err) {
          if (!(err instanceof CertMismatchError)) throw err;
          await askAdmin(
            step,
            "certificate",
            `${step.hostName} presents a different certificate after the upgrade. XenMan does not connect to the pool until an administrator has reviewed and trusted it in Settings → Pools. Continue the upgrade afterwards.`,
            "waiting for the new certificate to be trusted",
          );
        }
      }
    }
    for (;;) {
      const now = await hostTime(h, key).catch(() => before);
      if (now !== before) break;
      tick();
      await sleep(POLL_MS);
    }
  };
  /**
   * Host.CheckAndPlugPBDs, for every host of the pool: 120 seconds for its
   * storage to be plugged once the host is enabled, then what is not is
   * plugged. The tools SR is left alone. Failures are said, not fatal.
   */
  const checkAndPlugPbds = async (step: JobStep) => end(step, "done", await plugPbds());
  /** CheckAndPlugPBDs for the given hosts (all of the pool by default); says what it plugged or could not. */
  const plugPbds = async (only?: string[]): Promise<string | undefined> => {
    const failed: string[] = [];
    let plugged = 0;
    for (const host of only ?? (await c.call<string[]>("host.get_all"))) {
      const unplugged = async () => {
        const [pbds, srs] = await Promise.all([c.call<Recs>("PBD.get_all_records"), c.call<Recs>("SR.get_all_records")]);
        return Object.entries(pbds).filter(([, p]) => p.host === host && !p.currently_attached && !srs[String(p.SR)]?.is_tools_sr);
      };
      const until = Date.now() + PBD_WAIT_MS;
      let left = await unplugged();
      while (Date.now() < until) {
        if ((await c.call<boolean>("host.get_enabled", host).catch(() => false)) && !(left = await unplugged()).length) break;
        await sleep(Math.min(1000, PBD_WAIT_MS));
      }
      left = await unplugged();
      for (const [ref, p] of left) {
        try {
          await c.call("PBD.plug", ref);
          plugged++;
        } catch (err) {
          const sr = await c.call<string>("SR.get_name_label", String(p.SR)).catch(() => "storage");
          failed.push(`${sr} on ${await c.call<string>("host.get_name_label", host).catch(() => host)} (${friendlyXapiError(err)})`);
        }
      }
    }
    return failed.length ? `not plugged: ${failed.join(", ")}` : plugged ? `${plugged} storage connection${plugged === 1 ? "" : "s"} plugged` : undefined;
  };
  /**
   * UpgradeAutomatedHostPlanAction / UpgradeManualHostPlanAction. Returns
   * false when the host was skipped or came back unchanged (a member): its
   * other steps go on, as in XenCenter.
   */
  const upgradeHost = async (step: JobStep, h: string): Promise<boolean> => {
    const info = job.upgrade!;
    const isCoordinator = (await c.call<string[]>("pool.get_all").then((p) => c.call<string>("pool.get_master", p[0]))) === h;
    const before = versionKey(await c.call<Record<string, unknown>>("host.get_software_version", h));
    const product = info.target ? `XenServer ${info.target}` : "XenServer";
    const installing = () => {
      step.detail = `installing ${product}`;
      save(job);
    };
    const tick = () =>
      waiting(
        step,
        `still waiting for the installation of ${product} on '${step.hostName}' to complete. Check the server console for possible errors. Keep waiting if the installation is still running`,
      );
    if (info.mode === "automatic") {
      const url = upgradeUrls.get(job.id);
      if (!url) throw new Error("The location of the installation files is no longer known. Start the upgrade again");
      await prepareHost(await c.get(), h, url);
      installing();
      await rebootForUpgrade(step, h, tick());
    } else {
      // Reboot Now, or Skip This Server.
      const first = await askAdmin(
        step,
        "install",
        `To install the XenServer upgrade on ${step.hostName}, follow these steps:\n` +
          "1. Insert the XenServer installation media in the server or set up a PXE network boot.\n" +
          "2. Click Restart Host to restart the server and begin the installation.\n" +
          "3. Go to the server's console and follow the on-screen instructions to install the upgrade.\n" +
          "To skip this server and continue to the next server in the pool, click Skip Host. Running a pool with servers on different versions of XenServer is not supported, so upgrade servers that are skipped as soon as possible afterwards.",
        "waiting for an administrator to restart the host into the installer",
      );
      if (first.choice === "skip") {
        if (isCoordinator) throw new Error("User canceled. Coordinator needs to be upgraded first");
        info.hosts[h] = { ...info.hosts[h], skipped: true };
        end(step, "skipped", `skipped by ${first.by}`);
        return false;
      }
      for (;;) {
        installing();
        await rebootForUpgrade(step, h, tick());
        const now = versionKey(await c.call<Record<string, unknown>>("host.get_software_version", h));
        if (now !== before) break;
        const again = await askAdmin(
          step,
          "same-version",
          `Upgrade failed. The server '${step.hostName}' has rebooted with the same version. Check the boot order in the server and reboot again.`,
          "waiting for an administrator: the host restarted with the same version",
        );
        if (again.choice === "skip") {
          if (isCoordinator) throw new Error("Upgrade failed. The server rebooted with the same version");
          info.hosts[h] = { ...info.hosts[h], skipped: true };
          end(step, "skipped", `skipped by ${again.by}`);
          return false;
        }
      }
    }
    const sv = await c.call<Record<string, unknown>>("host.get_software_version", h);
    if (versionKey(sv) === before) {
      // Automatic mode: the coordinator ends the upgrade; a member does not.
      if (isCoordinator) throw new Error("Rebooted with the same version");
      sameVersion.add(h);
      end(step, "failed", "Rebooted with the same version");
      return false;
    }
    info.hosts[h] = { ...info.hosts[h], to: versionText(sv) };
    end(step, "done", `upgraded to ${versionText(sv)}`);
    return true;
  };
  /** HostPlanAction.WaitForHostToBecomeEnabled: 60 tries, 5 seconds apart. */
  const enableAfterUpgrade = async (h: string) => {
    for (let tries = 1; !(await c.call<boolean>("host.get_enabled", h).catch(() => false)); tries++) {
      await sleep(ENABLE_WAIT_MS);
      try {
        await c.call("host.enable", h);
      } catch (err) {
        if (tries > ENABLE_TRIES) throw err;
      }
    }
  };
  /** EvacuateHostPlanAction: the running VMs moved off in one evacuation, its failures as XenCenter says them. */
  const evacuateForUpgrade = async (step: JobStep, h: string) => {
    const running = await evacuateCore(step, h);
    end(step, "done", running ? `${running} VM${running === 1 ? "" : "s"} migrated` : "no running VMs");
  };
  /** HostPlanAction.EvacuateHost after the host is disabled: how many VMs it moved. */
  const evacuateCore = async (step: JobStep, h: string): Promise<number> => {
    const resident = await c.call<string[]>("host.get_resident_VMs", h);
    let running = 0;
    for (const vm of resident) {
      const rec = await c.call<Record<string, unknown>>("VM.get_record", vm).catch(() => null);
      if (rec && !rec.is_control_domain && rec.power_state === "Running") running++;
    }
    if (!running) return 0;
    const name = step.hostName;
    try {
      await c.task("Async.host.evacuate", 7 * 24 * 3600 * 1000, h);
    } catch (err) {
      const code = err instanceof Error ? err.message : "";
      const data = err instanceof XenApiError ? (err.data ?? []).map(String) : [];
      if (code === "HOST_NOT_ENOUGH_FREE_MEMORY") {
        throw new Error(
          `Server '${name}' could not be evacuated because there was not enough free memory on the other servers to migrate all the VMs from this server. Please suspend or shut down some VMs and then start the upgrade again to resume the process`,
        );
      }
      if (code === "NO_HOSTS_AVAILABLE") {
        const recs = await c.call<Recs>("host.get_all_records").catch(() => ({}) as Recs);
        if (Object.values(recs).some((r) => ((r.updates_requiring_reboot as unknown[]) || []).length > 0 && !r.enabled)) {
          throw new Error(
            `Server '${name}' could not be evacuated because there were no servers available to accommodate all the VMs being migrated from this server. Please reboot the other servers that are pending a reboot following the update installation, and then start the upgrade again to resume the process`,
          );
        }
      }
      if (code === "VM_LACKS_FEATURE" && data[0]) {
        const vm = await c.call<string>("VM.get_name_label", data[0]).catch(() => null);
        if (vm) throw new Error(`Server '${name}' could not be evacuated because VM '${vm}' lacks the feature the attempted operation needs`);
      }
      throw err;
    }
    return running;
  };
  /** Pool.HostsToUpgrade at the time the host's turn comes: one already on the new version is skipped. */
  const alreadyUpgraded = async (h: string) => {
    const recs = await c.call<Recs>("host.get_all_records");
    const master = await c.call<string[]>("pool.get_all").then((p) => c.call<string>("pool.get_master", p[0]));
    const key = (r: string) => versionKey(recs[r]?.software_version as Record<string, unknown> | undefined);
    if (h === master) return Object.keys(recs).some((r) => key(r) !== key(master));
    return key(h) === key(master);
  };

  // ── The supplemental pack: RpuUploadAndApplySuppPackPlanAction, per host after its upgrade ──
  /** The pack as an update of the pool, once uploaded to the coordinator. */
  let suppUpdate: string | null = null;
  /** HostsThatWillRequireReboot: hosts where the pack did not take effect as a live patch. */
  const needReboot = new Set<string>();
  /** The VMs each vm-reboot step reboots (RebootVMsPlanAction), as they were when the pack was installed. */
  const vmsToReboot = new Map<string, string[]>();
  const say = (step: JobStep, text: string) => {
    step.detail = text;
    save(job);
  };
  /**
   * UploadSupplementalPackAction (XenServer 7.1 and later): the file to a
   * temporary disk on an SR the coordinator sees, then introduced as an update.
   */
  const uploadSuppPack = async (step: JobStep): Promise<string> => {
    const pack = job.upgrade!.suppPack!;
    const file = suppPackFile(pack.id);
    if (!file) throw new Error("The supplemental pack is no longer available in XenMan. Start the upgrade again and select the file.");
    const size = (await fs.promises.stat(file)).size;
    const s = await c.get();
    const [pools, srs, pbds, sms, hostRecs] = await Promise.all([
      c.call<Recs>("pool.get_all_records"),
      c.call<Recs>("SR.get_all_records"),
      c.call<Recs>("PBD.get_all_records"),
      c.call<Recs>("SM.get_all_records"),
      c.call<Recs>("host.get_all_records"),
    ]);
    const pool = Object.values(pools)[0] ?? {};
    const coordinator = String(pool.master ?? "");
    // SelectTargetSr: one the coordinator sees with room for the file -- the default SR, else a shared one, else any.
    const canStore = (ref: string) => {
      const sr = srs[ref];
      // SupportsVdiCreate: not an ISO library, not memory, and its driver creates disks.
      if (!sr || sr.content_type === "iso" || sr.type === "tmpfs") return false;
      const sm = Object.values(sms).find((m) => m.type === sr.type);
      if (!((sm?.capabilities as string[]) || []).includes("VDI_CREATE")) return false;
      if (Number(sr.physical_size) - Number(sr.physical_utilisation) < size) return false;
      return ((sr.PBDs as string[]) || []).some((p) => pbds[p]?.currently_attached && pbds[p]?.host === coordinator);
    };
    const visible = Object.keys(srs).filter(canStore);
    const def = String(pool.default_SR ?? "");
    const srRef = visible.includes(def) ? def : (visible.find((r) => srs[r].shared) ?? visible[0]);
    if (!srRef) throw new Error("Could not locate an appropriate SR to upload the update. Your SRs may be detached or have insufficient space.");
    const srName = String(srs[srRef].name_label ?? "");
    say(step, `uploading update '${pack.name}' to '${srName}'`);
    const vdi = await c.call<string>("VDI.create", {
      SR: srRef,
      name_label: pack.name,
      name_description: "Temporary virtual disk used for the installation of an update",
      virtual_size: String(size),
      type: "user",
      sharable: false,
      read_only: false,
      other_config: { supp_pack_iso: "true" },
      sm_config: { vmhint: "" },
      xenstore_data: {},
      tags: [],
    });
    const destroyVdi = () => c.call("VDI.destroy", vdi).catch(() => {});
    // To the SR's own host, else to the coordinator; behind NAT at the address it is reached at.
    const own = (srs[srRef].PBDs as string[]) || [];
    const storageHost = !srs[srRef].shared && own.length === 1 ? String(pbds[own[0]]?.host ?? "") : "";
    const at = storageHost && hostRecs[storageHost]?.address ? reachableAt(job.hostId, String(hostRecs[storageHost].address)) : null;
    const address = at?.host || s.address;
    const port = at?.port ?? s.port;
    const task = await c.call<string>("task.create", "put_import_raw_vdi_task", address);
    markInternalTask(task);
    const host = address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
    const url = `${s.useSsl ? "https" : "http"}://${host}:${port}/import_raw_vdi?${new URLSearchParams({ task_id: task, session_id: s.session, vdi })}`;
    let sent = 0;
    let shown = Date.now();
    const body = fs.createReadStream(file);
    body.on("data", (chunk) => {
      sent += chunk.length;
      if (Date.now() - shown < 5000) return;
      shown = Date.now();
      say(step, `uploading update '${pack.name}' to '${srName}' (${sizeText(sent)} of ${sizeText(size)})`);
    });
    try {
      const answer = await xenPutStream(url, body, size, job.hostId);
      if (answer.status >= 400) throw new Error(`The server refused the upload (HTTP ${answer.status})`);
      await awaitTask(s, task, SUPP_UPLOAD_MS);
    } catch (err) {
      await c.call("task.cancel", task).catch(() => {});
      await destroyVdi();
      throw err;
    }
    // Pool_update.introduce; an update there already is taken as it is.
    try {
      return await c.call<string>("pool_update.introduce", vdi);
    } catch (err) {
      await destroyVdi();
      if (err instanceof XenApiError && err.message === "UPDATE_ALREADY_EXISTS" && err.data?.[0]) {
        const found = await c.call<string>("pool_update.get_by_uuid", String(err.data[0])).catch(() => null);
        if (found) return found;
        throw new Error("Upload error. The patch was uploaded, but it cannot be found on the host.");
      }
      throw err;
    }
  };
  /** RemoveSuppPackFromCoordinator, after the last host: cleaned from the pool, destroyed if no host has it. */
  const removeSuppPackFromPool = async (step: JobStep) => {
    if (!suppUpdate) return;
    const upd = suppUpdate;
    say(step, `removing update file ${job.upgrade!.suppPack!.name}`);
    try {
      await c.call("pool_update.pool_clean", upd);
      const hosts = await c.call<Recs>("host.get_all_records");
      if (!Object.values(hosts).some((r) => ((r.updates as string[]) || []).includes(upd))) await c.call("pool_update.destroy", upd);
      suppUpdate = null;
    } catch {
      // as in XenCenter: only logged there
    }
  };
  /** PBD.CheckPlugPBDsForVMs: the storage of these VMs, plugged within 2 minutes or plugged now. */
  const plugPbdsForVms = async (vms: string[]) => {
    if (!vms.length) return;
    const [vbds, vdis, srs] = await Promise.all([c.call<Recs>("VBD.get_all_records"), c.call<Recs>("VDI.get_all_records"), c.call<Recs>("SR.get_all_records")]);
    const want = new Set<string>();
    for (const vm of vms) {
      for (const [, b] of Object.entries(vbds).filter(([, b]) => b.VM === vm)) {
        const sr = srs[String(vdis[String(b.VDI)]?.SR ?? "")];
        for (const p of (sr?.PBDs as string[]) || []) want.add(p);
      }
    }
    for (const pbd of want) {
      const until = Date.now() + PBD_WAIT_MS;
      let attached = false;
      while (!(attached = await c.call<boolean>("PBD.get_currently_attached", pbd).catch(() => false)) && Date.now() < until) {
        await sleep(Math.min(1000, PBD_WAIT_MS));
      }
      if (!attached) await c.call("PBD.plug", pbd);
    }
  };
  /** HostPlanAction.EvacuateHost: disabled, then its running VMs moved off. */
  const evacuateHost = async (step: JobStep, h: string) => {
    if (await c.call<boolean>("host.get_enabled", h)) {
      say(step, `'${step.hostName}' is entering maintenance mode`);
      await c.call("host.disable", h);
    }
    const vms = await runningVms(h);
    if (!vms.length) return;
    await plugPbdsForVms(vms.map((v) => v.ref));
    say(step, `migrating VMs off server '${step.hostName}'`);
    await evacuateCore(step, h);
  };
  /** Host.GetRunningVMs: the real VMs resident on the host, and whether each is HVM. */
  const runningVms = async (h: string) => {
    const out: { ref: string; hvm: boolean }[] = [];
    for (const vm of await c.call<string[]>("host.get_resident_VMs", h)) {
      const r = await c.call<Record<string, unknown>>("VM.get_record", vm).catch(() => null);
      if (r && !r.is_a_snapshot && !r.is_a_template && !r.is_control_domain) out.push({ ref: vm, hvm: String(r.HVM_boot_policy ?? "") !== "" });
    }
    return out;
  };
  /**
   * The pack on one host: uploaded once (the first host), pre-checked,
   * installed -- the host emptied first when a restart will follow -- and
   * what the update asks for afterwards added as steps of its own. After
   * the last host the update is removed from the pool.
   */
  const installSuppPack = async (step: JobStep, h: string, at: number) => {
    const info = job.upgrade!;
    const name = info.suppPack!.name;
    const last = [...job.steps].reverse().find((x) => x.kind === "supp-pack")?.id === step.id;
    // A host not upgraded (skipped, or back with the same version) would refuse
    // an update for the new version: left out, as XenCenter's Skip would.
    if (info.hosts[h]?.skipped || sameVersion.has(h)) {
      if (last) await removeSuppPackFromPool(step);
      end(step, "skipped", "the host was not upgraded");
      return;
    }
    if (!suppUpdate) suppUpdate = await uploadSuppPack(step);
    const upd = suppUpdate;
    const rec = await c.call<Record<string, unknown>>("pool_update.get_record", upd);
    const guidance = (rec.after_apply_guidance as string[]) || [];
    // PatchPrecheckCheck
    say(step, `pre-check for ${name} in ${step.hostName}`);
    let done: string;
    if (((await c.call<string[]>("host.get_updates", h).catch(() => [] as string[])) || []).includes(upd)) {
      done = `already applied on ${step.hostName}`;
    } else {
      const live = await c.call<boolean>("host_metrics.get_live", await c.call<string>("host.get_metrics", h)).catch(() => false);
      if (!live) throw new Error(`${step.hostName}: Check skipped because the server is unreachable.`);
      let status: string;
      try {
        status = await c.call<string>("pool_update.precheck", upd, h);
      } catch (err) {
        throw new Error(precheckProblem(err, step.hostName ?? h, String(rec.name_label ?? name)));
      }
      if (status !== "ok_livepatch_complete") needReboot.add(h);
      // IsHostRebootRequiredForUpdate: emptied before the update, the restart comes after it.
      if (guidance.includes("restartHost") && status !== "ok_livepatch_complete") await evacuateHost(step, h);
      say(step, `installing update ${name} on ${step.hostName}`);
      try {
        await c.task("Async.pool_update.apply", APPLY_MS, upd, h);
        done = "installed";
      } catch (err) {
        if (!(err instanceof Error && err.message === "UPDATE_ALREADY_APPLIED")) throw err;
        done = `already applied on ${step.hostName}`;
      }
    }
    // AfterApplySuppPack: what the update asks for, one step of each kind, a
    // host restart first; a toolstack restart is dropped when the host restarts.
    const vms = await runningVms(h);
    const mk = (kind: JobStep["kind"], label: string): JobStep => ({ id: crypto.randomUUID(), host: h, hostName: step.hostName, kind, label, state: "todo" });
    const after: JobStep[] = [];
    for (const g of guidance) {
      if (g === "restartHost" && !after.some((x) => x.kind === "reboot")) after.push(mk("reboot", "Restart host"));
      if (g === "restartXAPI" && !after.some((x) => x.kind === "toolstack")) after.push(mk("toolstack", "Restart toolstack"));
      if ((g === "restartHVM" || g === "restartPV") && !after.some((x) => x.kind === "vm-reboot")) {
        const which = vms.filter((v) => v.hvm === (g === "restartHVM")).map((v) => v.ref);
        const x = mk("vm-reboot", `Reboot ${which.length} VM${which.length === 1 ? "" : "s"}`);
        vmsToReboot.set(x.id, which);
        after.push(x);
      }
    }
    const restart = after.find((x) => x.kind === "reboot");
    const ordered = [
      ...(restart ? [restart] : []),
      ...after.filter((x) => x.kind !== "reboot" && !(x.kind === "toolstack" && restart && needReboot.has(h))),
    ];
    job.steps.splice(at + 1, 0, ...ordered);
    if (last) await removeSuppPackFromPool(step);
    end(step, "done", done);
  };

  /** Takes a host out of maintenance mode, once its restarted toolstack lets it. */
  const enableHost = async (step: JobStep, h: string) => {
    // After a toolstack or host restart XAPI answers before it is ready
    // and refuses with HOST_STILL_BOOTING for a while: waited out.
    const until = Date.now() + UP_MS;
    for (;;) {
      try {
        await retry(step, () => c.call("host.enable", h), transient);
        break;
      } catch (err) {
        // HOST_STILL_BOOTING from the host itself, HOST_OFFLINE while a
        // member has not yet reported back to the coordinator.
        const starting = err instanceof Error && ["HOST_STILL_BOOTING", "HOST_OFFLINE"].includes(err.message);
        if (!starting || Date.now() > until) throw err;
        if (step.detail !== "waiting for the toolstack to start") {
          step.detail = "waiting for the toolstack to start";
          save(job);
        }
        await sleep(POLL_MS);
      }
    }
    if (step.detail === "waiting for the toolstack to start") step.detail = undefined;
  };

  /**
   * After a stop: the host this job had in maintenance mode comes out of it
   * when nothing is pending there -- otherwise it stays, and the notes say
   * why. Nothing else is touched; what was not done is said.
   */
  /**
   * A host's step failed. Tried again after a pause (HOST_RETRY_DELAYS_MS);
   * then, in a pool update, the host is put back in service as far as it can
   * be and skipped -- the others go on -- and its steps are added once more
   * after the last host. Not for the coordinator, which the others depend on,
   * nor for a stop or a certificate that changed: those end the job.
   */
  const onHostFailure = async (step: JobStep, err: unknown, round: number): Promise<"again" | "skip" | "stop"> => {
    if (err instanceof StopRequested || err instanceof CertMismatchError || stopping()) return "stop";
    if (!job.options.skipFailingHosts || job.scope !== "pool" || !step.host) return "stop";
    const h = step.host;
    const message = friendlyXapiError(err);
    const coordinatorOf = () =>
      c.call<string[]>("pool.get_all").then((p) => c.call<string>("pool.get_master", p[0])).catch(() => "");
    // Another operation holds the pool -- for one host after the other, or for the
    // coordinator through all its tries: a lock its toolstack keeps, seen in the field
    // (XenCenter got stuck the same way; restarting the coordinator's toolstack freed
    // it). Done once per update, with automatic restarts allowed; then tried again.
    const busy = poolBusy(err) && job.options.automatic && !coordinatorRestarted;
    const restartCoordinator = async (coordinator: string): Promise<"again"> => {
      coordinatorRestarted = true;
      const name = await c.call<string>("host.get_name_label", coordinator).catch(() => "the pool coordinator");
      const blocked = [...poolBusyHosts.values()].join(", ");
      step.detail = `pool blocked by another operation; restarting the toolstack on ${name}`;
      save(job);
      onEvent("xen_update_coordinator_toolstack", "success", `host ${name}`, `the pool was blocked for ${blocked}`);
      await restartToolstack(step, coordinator);
      job.notes.push(`Another operation blocked the pool (${blocked}). The toolstack on the pool coordinator ${name} was restarted and the step retried.`);
      step.detail = `retrying after toolstack restart on ${name}`;
      save(job);
      return "again";
    };
    if (busy) {
      // Another host blocked the same way before, or this one again on its second try.
      const another = [...poolBusyHosts.keys()].some((x) => x !== h) || (poolBusyHosts.has(h) && step.label.endsWith(RETRY_SUFFIX));
      poolBusyHosts.set(h, step.hostName ?? h);
      if (another) {
        const coordinator = await coordinatorOf();
        if (coordinator) return restartCoordinator(coordinator);
      }
    }
    if (round <= HOST_RETRY_DELAYS_MS.length) {
      const wait = HOST_RETRY_DELAYS_MS[round - 1];
      step.detail = `failed (${message}); retrying in ${Math.round(wait / 60000) || 1} min`;
      save(job);
      onEvent("xen_update_step_retry", "failure", `host ${step.hostName}`, `${step.label}: ${message}`);
      await pause(wait);
      step.detail = `try ${round + 1} of ${HOST_RETRY_DELAYS_MS.length + 1}`;
      save(job);
      return "again";
    }
    const coordinator = await coordinatorOf();
    if (coordinator === h && busy) return restartCoordinator(coordinator);
    if (coordinator === h) return "stop";

    end(step, "failed", message);
    const first = !(job.skipped ?? []).some((x) => x.host === h);
    // The rest of this host's steps, this time round.
    for (const x of job.steps) if (x.host === h && x.state === "todo") x.state = "skipped";
    job.skipped = [...(job.skipped ?? []), { host: h, hostName: step.hostName, step: step.label, error: message, retried: !first }];
    unresolved.add(h);
    onEvent("xen_update_host_skipped", "failure", `host ${step.hostName}`, `${step.label}: ${message}`);

    // Back in service, unless something it needs is pending (it then stays in maintenance mode).
    const live = await c.call<boolean>("host_metrics.get_live", await c.call<string>("host.get_metrics", h)).catch(() => false);
    const enabled = await c.call<boolean>("host.get_enabled", h).catch(() => true);
    const pending = await c.call<string[]>("host.get_pending_guidances", h).catch(() => [] as string[]);
    let state = "";
    if (!live) state = "is not reachable";
    else if (!enabled && pending.some((x) => x.startsWith("reboot_host") || x === "restart_toolstack")) state = "remains in maintenance mode (restart pending)";
    else if (!enabled) {
      const tmp: JobStep = { ...step, id: crypto.randomUUID(), detail: undefined };
      try {
        await enableHost(tmp, h);
        state = "has returned to service";
      } catch (e) {
        state = `remains in maintenance mode (${friendlyXapiError(e)})`;
      }
    } else state = "is in service";
    if (state === "has returned to service" || state === "is in service") await vgpuOn(h).catch(() => ({ started: 0, failed: [] }));
    job.notes.push(`${step.hostName} was skipped: ${step.label} failed (${message}). The host ${state}.${first ? " It will be retried at the end." : ""}`);

    // Once more after the last host, as the host is now.
    if (first) {
      try {
        const u = await readPoolUpdates(job.hostId);
        const now = u.hosts.find((x) => x.ref === h);
        if (now && (now.updates.length > 0 || now.pending.length > 0 || !now.enabled)) {
          const vgpus = (await vgpuFacts(await c.get())).vms.get(h)?.length ?? 0;
          const again = stepsFor(now, job.options, vgpus).map((x) => ({ ...x, id: crypto.randomUUID(), state: "todo" as StepState, label: `${x.label}${RETRY_SUFFIX}` }));
          const at = job.steps.findIndex((x) => x.host === null);
          job.steps.splice(at < 0 ? job.steps.length : at, 0, ...again);
        } else {
          unresolved.delete(h);
        }
      } catch {
        // not readable now: it stays skipped
      }
    }
    save(job);
    return "skip";
  };

  const wrapUp = async (err: unknown) => {
    wrappingUp = true;
    const running = job.steps.find((s) => s.state === "running");
    if (running?.kind === "enable") running.state = "todo"; // done below
    else if (running) {
      if (err instanceof StopRequested) end(running, "skipped", running.kind === "vms-back" ? undefined : "stopped");
      else end(running, "failed", friendlyXapiError(err));
    }
    const enableOf = (h: string | null) => job.steps.find((x) => x.host === h && x.kind === "enable");
    const current = job.steps.find((s) => s.kind === "maintenance" && s.state !== "todo" && enableOf(s.host)?.state === "todo");
    // An install is never cut short: one not done did not start.
    const install = job.type === "upgrade" ? "upgrade" : "apply";
    const notUpdated = [...new Set(job.steps.filter((s) => s.kind === install && s.state !== "done").map((s) => s.hostName ?? s.host))];
    for (const s of job.steps) if (s.state === "todo" && s !== enableOf(current?.host ?? null)) s.state = "skipped";

    if (current) {
      const h = current.host!;
      const enable = enableOf(h)!;
      const pending = await c.call<string[]>("host.get_pending_guidances", h).catch(() => [] as string[]);
      const reboot = pending.some((p) => p.startsWith("reboot_host"));
      if (reboot || pending.includes("restart_toolstack")) {
        enable.state = "skipped";
        job.notes.push(
          `${current.hostName} remains in maintenance mode. A ${reboot ? "host restart" : "toolstack restart"} is required to complete the update. Restart the host, then exit maintenance mode.`,
        );
      } else {
        begin(enable);
        try {
          await enableHost(enable, h);
          end(enable, "done", "after the update was stopped");
        } catch (e) {
          end(enable, "failed", friendlyXapiError(e));
          job.notes.push(`${current.hostName} could not exit maintenance mode (${friendlyXapiError(e)}). Exit maintenance mode manually.`);
        }
      }
    }
    if (notUpdated.length) job.notes.push(`Not ${job.type === "upgrade" ? "upgraded" : "updated"}: ${notUpdated.join(", ")}.`);
    await startWhatCan();
    const away: string[] = [];
    for (const [vm, from] of home) {
      const [state, at] = await Promise.all([
        c.call<string>("VM.get_power_state", vm).catch(() => ""),
        c.call<string>("VM.get_resident_on", vm).catch(() => from),
      ]);
      if (state === "Running" && at !== from) away.push(await c.call<string>("VM.get_name_label", vm).catch(() => vm));
    }
    if (away.length) {
      job.notes.push(
        `VMs migrated by this update and not migrated back: ${away.slice(0, 10).join(", ")}${away.length > 10 ? ` and ${away.length - 10} more` : ""}. They continue to run on their current host.`,
      );
    }
    job.state = "stopped";
    job.finishedAt = new Date().toISOString();
    save(job);
    onEvent("xen_update_stopped", "success", `pool ${job.poolName}`, [`stopped by ${job.stopRequested?.by}`, ...job.notes].join(" "));
    mailEnd();
  };

  try {
    // The hosts' names, for messages that name a busy host (friendlyXapiError).
    await c
      .call<Record<string, Record<string, unknown>>>("host.get_all_records")
      .then((recs) => rememberRefNames(Object.entries(recs).map(([ref, r]) => ({ ref, nameLabel: String(r.name_label ?? ""), uuid: String(r.uuid ?? "") }))))
      .catch(() => {});
    await pauseWlb();
    // Steps may be added or skipped as the job learns what a host needs.
    steps: for (const step of job.steps) {
      if (step.state === "skipped") continue;
      // Between steps nothing is half done: the place to stop.
      if (stopping()) throw new StopRequested();
      begin(step);
      const h = step.host!;
      // A step that fails is tried again, then its host skipped (onHostFailure).
      for (let round = 1; ; round++) {
      try {
      switch (step.kind) {
        case "maintenance": {
          if (job.type === "upgrade") {
            // SkipInitialPlanActions: a host upgraded meanwhile is left alone.
            if (await alreadyUpgraded(h)) {
              // The supplemental pack still comes (DoAfterInitialPlanActions runs for every host).
              for (const x of job.steps) if (x.host === h && x.state === "todo" && x.kind !== "supp-pack") x.state = "skipped";
              end(step, "skipped", "already upgraded");
              continue steps;
            }
            if (await c.call<boolean>("host.get_enabled", h)) await c.call("host.disable", h);
            break;
          }
          // Checked again now, before this host changes at all: the plan saw
          // the pool as it was, and hosts before this one have moved VMs.
          if (job.steps.some((x) => x.host === h && x.kind === "evacuate")) {
            // VMs about to be shut down need not move.
            const shutDown = job.steps.some((x) => x.host === h && x.kind === "vgpu-off");
            const skip = new Set(shutDown ? ((await vgpuFacts(await c.get())).vms.get(h) ?? []).map((x) => x.vm) : []);
            // VMs in the middle of something -- a VDI desktop starting -- are
            // waited for, as XenCenter would leave them to finish.
            const busyUntil = Date.now() + BUSY_WAIT_MS;
            // VMs without the tools are the evacuation's to restart elsewhere, when allowed.
            const problems = async () =>
              (await evacuationProblems(await c.get(), h, skip)).filter((x) => !(x.noTools && job.options.noToolsRestart));
            let stuck = await problems();
            while (stuck.length && stuck.every((x) => x.busy) && Date.now() < busyUntil) {
              step.detail = `waiting for ${listStuck(stuck)}`;
              save(job);
              await pause(BUSY_POLL_MS);
              stuck = await problems();
            }
            delete step.detail;
            if (stuck.length) {
              const why = stuck.some((x) => x.stale)
                ? " -- XenServer still lists an operation whose task has ended; restarting this host's toolstack clears it"
                : stuck.every((x) => x.busy)
                  ? ` -- still busy after ${Math.round(BUSY_WAIT_MS / 60000)} minutes`
                  : "";
              throw new Error(`VMs cannot be migrated to another host: ${listStuck(stuck)}${why}`);
            }
          }
          await retry(step, () => c.call("host.disable", h), transient);
          break;
        }
        case "vgpu-off":
          // Not interrupted by a stop: a VM half shut down is worse than one off.
          await vgpuOff(step, h);
          continue steps;
        case "vgpu-on": {
          const { started, failed } = await vgpuOn(h);
          end(step, "done", failed.length ? `${started} started; not started: ${failed.join(", ")}` : `${started} started`);
          continue steps;
        }
        case "evacuate": {
          if (job.type === "upgrade") {
            await evacuateForUpgrade(step, h);
            continue steps;
          }
          // A host still blocked by an evacuation cancelled earlier cannot take VMs.
          await released(step);
          const resident = await c.call<string[]>("host.get_resident_VMs", h);
          const running: string[] = [];
          let guests = 0;
          for (const vm of resident) {
            const rec = await c.call<Record<string, unknown>>("VM.get_record", vm).catch(() => null);
            if (rec && !rec.is_control_domain) guests++;
            if (rec && !rec.is_control_domain && rec.power_state === "Running") running.push(vm);
          }
          // A pool of one host with nothing on it: no evacuation asked of
          // XenServer, which would have nowhere to send anything (issue #8).
          if (guests === 0 && (await c.call<string[]>("host.get_all").catch(() => [] as string[])).length === 1) {
            end(step, "done", "no running VMs");
            continue steps;
          }
          for (const vm of running) if (!home.has(vm)) home.set(vm, h);
          // Without the VM Tools: shut down and started on another host first,
          // since XenServer cannot live-migrate them.
          const restarted = job.options.noToolsRestart ? await restartElsewhere(step, h) : [];
          // A stop cancels the evacuation -- XenServer rolls back the VM it is
          // moving -- unless VMs with a vGPU are among them: such a migration
          // is not interrupted, the job stops once the host is empty.
          const vgpus = (await vgpuFacts(await c.get())).vms.get(h)?.length ?? 0;
          const cancel = vgpus ? never : stopping;
          // VMs with a vGPU are migrated live once; one whose migration fails
          // is not tried live again (a failed vGPU migration can leave a VM
          // unable to migrate at all, seen in the field) but shut down and
          // started on another host -- then the rest is moved.
          const coldMoved: string[] = [];
          if (vgpus) {
            try {
              await evacuate(step, h, cancel);
            } catch (err) {
              if (err instanceof StopRequested) throw err;
              for (const { vm, name } of (await vgpuFacts(await c.get())).vms.get(h) ?? []) {
                await coldMove(vm, name, null, step, h);
                coldMoved.push(name);
              }
              if (!coldMoved.length) throw err;
              job.notes.push(`Live migration of VMs with vGPUs from ${step.hostName} failed (${friendlyXapiError(err)}). Restarted on another host: ${coldMoved.join(", ")}.`);
            }
          }
          // Another evacuate moves whatever the last one left behind -- unless
          // XenServer found no plan for all of them: then one by one.
          let attempts = 1;
          let oneByOne = "";
          try {
            ({ attempts } = await retry(step, () => evacuate(step, h, cancel), (e) => movable(e) && !noRoom(e)));
          } catch (err) {
            if (!noRoom(err)) throw err;
            oneByOne = await moveOneByOne(step, h, cancel);
          }
          const moved = running.length - restarted.length;
          end(
            step,
            "done",
            (running.length ? `${moved} VM${moved === 1 ? "" : "s"} migrated` : "no running VMs") +
              (restarted.length ? `; restarted on another host (no XenServer VM Tools): ${restarted.join(", ")}` : "") +
              (coldMoved.length ? `; vGPU migration failed, restarted on another host: ${coldMoved.join(", ")}` : "") +
              (oneByOne ? `; ${oneByOne}` : "") +
              after(attempts),
          );
          continue steps;
        }
        case "apply": {
          const { attempts } = await retry(step, () => c.task("Async.host.apply_updates", APPLY_MS, h, job.hash), transient);
          if (attempts > 1) step.detail = `done${after(attempts)}`;
          await followPending(step);
          break;
        }
        case "toolstack":
          if (job.type === "upgrade") {
            // RestartAgentPlanAction, as the supplemental pack asks: restarted, then up to 5 minutes for the host to be enabled.
            say(step, `restarting toolstack in ${step.hostName}`);
            await waitForReboot(step, h, () => {}, "agent_start_time", "Async.host.restart_agent");
            for (let tries = 1; tries <= ENABLE_TRIES && !(await c.call<boolean>("host.get_enabled", h).catch(() => false)); tries++) await sleep(ENABLE_WAIT_MS);
            step.detail = undefined;
            end(step, "done");
            continue steps;
          }
          await restartToolstack(step, h);
          await gpusReady(step, h);
          break;
        case "reboot": {
          if (job.type === "upgrade") {
            // RestartHostPlanAction (enable only): not when the update took effect as a live patch.
            if (!needReboot.has(h)) {
              end(step, "skipped", "not required");
              continue steps;
            }
            await evacuateHost(step, h);
            say(step, `rebooting ${step.hostName}`);
            await rebootForUpgrade(step, h, () => {});
            // Its storage plugged, on this host only.
            say(step, "reconnecting storage");
            const plugged = await plugPbds([h]);
            await enableAfterUpgrade(h);
            needReboot.delete(h);
            step.detail = undefined;
            end(step, "done", plugged);
            continue steps;
          }
          const pool = (await c.call<string[]>("pool.get_all"))[0];
          const isCoordinator = (await c.call<string>("pool.get_master", pool)) === h;
          const metrics = await c.call<string>("host.get_metrics", h);
          if (round > 1) {
            // Tried again: the restart was asked for already -- only waited for, longer.
            await c.reconnect(Date.now() + UP_MS);
          } else {
          // The call itself may not return when the coordinator goes down.
          await c.call("host.reboot", h).catch(() => {});
          if (isCoordinator) {
            // Gone first, then back: login fails, then works again.
            const downBy = Date.now() + DOWN_MS;
            c.s = null;
            for (;;) {
              try {
                await c.get();
                await c.close();
                c.s = null;
                if (Date.now() > downBy) break; // never seen down; carry on
                await sleep(POLL_MS);
              } catch {
                break;
              }
            }
            await c.reconnect(Date.now() + UP_MS);
          } else {
            const downBy = Date.now() + DOWN_MS;
            while (Date.now() < downBy && (await c.call<boolean>("host_metrics.get_live", metrics).catch(() => true))) await sleep(POLL_MS);
          }
          }
          const upBy = Date.now() + UP_MS;
          while (!(await c.call<boolean>("host_metrics.get_live", await c.call<string>("host.get_metrics", h)).catch(() => false))) {
            if (Date.now() > upBy) throw new Error("The host did not respond after the restart");
            await sleep(POLL_MS);
          }
          await gpusReady(step, h);
          break;
        }
        case "enable":
          if (job.type === "upgrade") await enableAfterUpgrade(h);
          else await enableHost(step, h);
          break;
        case "upgrade":
          await upgradeHost(step, h);
          continue steps;
        case "pbds":
          await checkAndPlugPbds(step);
          continue steps;
        case "supp-pack":
          await installSuppPack(step, h, job.steps.indexOf(step));
          continue steps;
        case "vm-reboot": {
          // RebootVMsPlanAction: their storage plugged, then one clean reboot after the other.
          const vms = vmsToReboot.get(step.id) ?? [];
          await plugPbdsForVms(vms);
          for (const vm of vms) {
            say(step, `rebooting VM ${await c.call<string>("VM.get_name_label", vm).catch(() => vm)}`);
            await c.task("Async.VM.clean_reboot", VM_REBOOT_MS, vm);
          }
          end(step, "done", vms.length ? `${vms.length} VM${vms.length === 1 ? "" : "s"} rebooted` : "no VMs to reboot");
          continue steps;
        }
        case "vms-back": {
          // Not to a host XenServer still blocks: asked about once, not refused VM by VM.
          await released(step);
          // This host's VMs, or for a pool every VM this job moved -- several
          // at once (MOVE_BACK_PARALLEL), those with a vGPU one at a time.
          const candidates = [...home].filter(([, from]) => !step.host || from === step.host);
          // Only what is still away counts: most of the VMs a pool's run moved
          // came back after their own host, and "22 of 360" would only mislead.
          const due: [string, string][] = [];
          for (let i = 0; i < candidates.length; i += 8) {
            const batch = await Promise.all(
              candidates.slice(i, i + 8).map(async ([vm, to]) => {
                if (gaveUp.has(vm)) return null;
                const [state, at] = await Promise.all([
                  c.call<string>("VM.get_power_state", vm).catch(() => ""),
                  c.call<string>("VM.get_resident_on", vm).catch(() => ""),
                ]);
                return state === "Running" && at !== to ? ([vm, to] as [string, string]) : null;
              }),
            );
            for (const x of batch) if (x) due.push(x);
          }
          const failed: string[] = [];
          // One sentence per VM for the notes (and the report): which, where to, why not.
          const notMoved: string[] = [];
          let moved = 0;
          let settle: Promise<void> | null = null;
          let gpuTurn: Promise<unknown> = Promise.resolve();
          const stopHere = () => {
            step.detail = `${moved} migrated back before the update was stopped`;
            return new StopRequested();
          };
          const progress = () => {
            step.detail = `${moved} of ${due.length} migrated back`;
            save(job);
          };
          const oneVm = async (vm: string, to: string) => {
            if (stopping()) throw stopHere();
            if (gaveUp.has(vm)) return;
            const [state, at] = await Promise.all([
              c.call<string>("VM.get_power_state", vm).catch(() => ""),
              c.call<string>("VM.get_resident_on", vm).catch(() => ""),
            ]);
            if (state !== "Running" || at === to) return;
            if (!(await c.call<boolean>("host.get_enabled", to).catch(() => false))) return;
            // Once, before the first VM moves, for every VM.
            settle ??=
              SETTLE_MS > 0
                ? (async () => {
                    step.detail = "waiting for the toolstacks to settle";
                    save(job);
                    await pause(SETTLE_MS);
                  })()
                : Promise.resolve();
            await settle.catch(() => {
              throw stopHere();
            });
            if (stopping()) throw stopHere();
            // Moved by a restart -- no VM Tools, or a vGPU migration that failed -- it comes back the same way.
            if ((job.vgpuStopped ?? []).some((x) => x.vm === vm && (x.reason === "no-tools" || x.reason === "vgpu-failed"))) {
              const name = await c.call<string>("VM.get_name_label", vm).catch(() => vm);
              try {
                await shutDown(vm);
                try {
                  await c.task("Async.VM.start_on", START_MS, vm, to, false, false);
                } catch (err) {
                  // Never left off: wherever XenServer will have it, then.
                  await c.task("Async.VM.start", START_MS, vm, false, false);
                  throw err;
                }
                moved++;
                progress();
              } catch (err) {
                gaveUp.add(vm);
                failed.push(`${name} (${friendlyXapiError(err)})`);
                notMoved.push(`${name} was not moved back to its host. ${friendlyXapiError(err)}`);
              }
              return;
            }
            // A vGPU VM's migration is not interrupted by a stop.
            const vgpu = (await c.call<string[]>("VM.get_VGPUs", vm).catch(() => [] as string[])).length > 0;
            const name = await c.call<string>("VM.get_name_label", vm).catch(() => vm);
            const toName = await c.call<string>("host.get_name_label", to).catch(() => to);
            if (vgpu) {
              // One at a time. Once, live; failing that, not again live but by a restart on its host.
              const turn = gpuTurn.then(async () => {
                try {
                  await c.stoppable(never, "Async.VM.pool_migrate", MIGRATE_MS, vm, to, { live: "true" });
                  moved++;
                  progress();
                } catch (err) {
                  try {
                    await coldMove(vm, name, to, step);
                    moved++;
                    progress();
                    job.notes.push(`Migration of ${name} back to its host failed (${friendlyXapiError(err)}). The VM was restarted on ${toName}.`);
                  } catch (e) {
                    gaveUp.add(vm);
                    failed.push(`${name} → ${toName} (${friendlyXapiError(e)})`);
                    notMoved.push(`${name} was not moved back to ${toName}. ${friendlyXapiError(e)}`);
                  }
                }
              });
              gpuTurn = turn.catch(() => {});
              await turn;
              return;
            }
            try {
              await retry(step, () => c.stoppable(stopping, "Async.VM.pool_migrate", MIGRATE_MS, vm, to, { live: "true" }), movable, `${name}: `);
              moved++;
              progress();
            } catch (err) {
              if (err instanceof StopRequested) throw stopHere();
              gaveUp.add(vm);
              failed.push(`${name} → ${toName} (${friendlyXapiError(err)})`);
              notMoved.push(`${name} was not moved back to ${toName}. ${friendlyXapiError(err)}`);
            }
          };
          const queue = [...due];
          const worker = async () => {
            for (let next = queue.shift(); next; next = queue.shift()) await oneVm(next[0], next[1]);
          };
          await Promise.all(Array.from({ length: Math.min(MOVE_BACK_PARALLEL, queue.length) }, worker));
          end(
            step,
            "done",
            !due.length ? "no VMs to migrate back" : failed.length ? `${moved} migrated back; not migrated: ${failed.join(", ")}` : `${moved} migrated back`,
          );
          job.notes.push(...notMoved);
          continue steps;
        }
        case "refresh":
          try {
            await readPoolUpdates(job.hostId);
          } catch {
            // the list is a convenience; the update itself is done
          }
          break;
      }
      break;
      } catch (err) {
        const next = await onHostFailure(step, err, round);
        if (next === "again") continue;
        if (next === "skip") continue steps;
        throw err;
      }
      }
      end(step, "done");
      // A host skipped before, done now on its second try.
      if (step.kind === "enable") unresolved.delete(h);
      if (step.kind === "enable" || (step.kind === "apply" && !job.steps.some((x) => x.host === h && x.state === "todo"))) {
        onEvent("xen_update_host_done", "success", `host ${step.hostName}`);
      }
    }
    // A host left in maintenance mode for its restart keeps its VMs off.
    const off = leftOffNote(job);
    if (off) job.notes.push(off);
    if (sameVersion.size) {
      // XenCenter went on with the other hosts; the upgrade did not succeed for these.
      job.state = "failed";
      job.error = `Upgrade failed on ${[...sameVersion].map(nameOf).join(", ")}: rebooted with the same version.`;
      job.finishedAt = new Date().toISOString();
      save(job);
      onEvent("xen_update_finished", "failure", `pool ${job.poolName}`, job.error);
      mailEnd();
      return;
    }
    if (unresolved.size) {
      // Per host still not done: why, the last time.
      const left = [...unresolved].map((h) => [...(job.skipped ?? [])].reverse().find((x) => x.host === h)!).filter(Boolean);
      job.state = "failed";
      job.error = `Not updated: ${left.map((x) => `${x.hostName} (${x.step}: ${x.error})`).join("; ")}. The other hosts were updated.`;
      job.finishedAt = new Date().toISOString();
      save(job);
      onEvent("xen_update_finished", "failure", `pool ${job.poolName}`, job.error);
      mailEnd();
      return;
    }
    job.state = "done";
    job.finishedAt = new Date().toISOString();
    save(job);
    onEvent("xen_update_finished", "success", `pool ${job.poolName}`, job.notes.join(" ") || undefined);
    mailEnd();
  } catch (err) {
    if (job.stopRequested) {
      await wrapUp(err).catch((e) => {
        job.state = "stopped";
        job.finishedAt = new Date().toISOString();
        job.notes.push(`Cleanup after stopping the update failed (${friendlyXapiError(e)}). Check the hosts: a host may still be in maintenance mode.`);
        save(job);
      });
      return;
    }
    const running = job.steps.find((s) => s.state === "running");
    const message = friendlyXapiError(err);
    if (running) end(running, "failed", message);
    for (const s of job.steps) if (s.state === "todo") s.state = "skipped";
    job.state = "failed";
    // Failed while being emptied, before anything was installed: back in service.
    let restored = false;
    if (running?.host && ["maintenance", "vgpu-off", "evacuate"].includes(running.kind)) {
      const h = running.host;
      const installed = job.steps.some((x) => x.host === h && (x.kind === "apply" || x.kind === "upgrade") && x.state === "done");
      const disabled = !(await c.call<boolean>("host.get_enabled", h).catch(() => true));
      if (!installed && disabled) {
        try {
          await enableHost({ ...running, id: crypto.randomUUID(), detail: undefined }, h);
          restored = true;
        } catch {
          // said below: it may still be in maintenance mode
        }
      }
    }
    const untouched = running?.kind === "maintenance" || restored;
    job.error = running?.hostName
      ? `${running.label} failed on ${running.hostName}: ${message}.${
          restored
            ? ` Nothing was installed on ${running.hostName}; the host has returned to service.`
            : untouched
              ? ` Nothing was changed on ${running.hostName}.`
              : " The host may still be in maintenance mode."
        }`
      : message;
    await startWhatCan().catch(() => {});
    job.finishedAt = new Date().toISOString();
    save(job);
    onEvent("xen_update_finished", "failure", `pool ${job.poolName}`, job.error);
    mailEnd();
  } finally {
    // However the job ended: Workload Balancing acts again, if this job paused it.
    if (job.wlbPaused) {
      try {
        const [p] = await c.call<string[]>("pool.get_all");
        await c.call("pool.set_wlb_enabled", p, true);
        job.wlbPaused = false;
        onEvent("xen_update_wlb", "success", `pool ${job.poolName}`, `Workload Balancing resumed after the ${noun(job)}`);
      } catch (e) {
        job.notes.push(`Workload Balancing could not be resumed (${friendlyXapiError(e)}). Resume it on the pool's WLB tab.`);
        onEvent("xen_update_wlb", "failure", `pool ${job.poolName}`, `Workload Balancing not resumed: ${friendlyXapiError(e)}`);
      }
      save(job);
    }
    await c.close();
  }
}

/**
 * Workload Balancing that an update paused and never got to resume -- XenMan
 * restarted under it. Called once at start, so WLB does not stay paused for
 * good without anyone noticing.
 */
export async function resumeWlbLeftPaused(): Promise<void> {
  for (const job of listJobs()) {
    if (!job.wlbPaused || job.state === "running") continue;
    let s: PoolSession | null = null;
    try {
      s = await openPoolSession(job.hostId);
      const [p] = await call<string[]>(s, "pool.get_all");
      await call(s, "pool.set_wlb_enabled", p, true);
      job.wlbPaused = false;
      job.notes.push("Workload Balancing was resumed after XenMan restarted.");
    } catch (e) {
      const note = `Workload Balancing is still paused (${friendlyXapiError(e)}). Resume it on the pool's WLB tab.`;
      if (!job.notes.includes(note)) job.notes.push(note);
    } finally {
      if (s) await closePoolSession(s).catch(() => {});
    }
    save(job);
  }
}
