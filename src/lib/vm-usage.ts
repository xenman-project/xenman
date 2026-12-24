// What the VM list shows of each VM beside its record: how busy it is now, out
// of its host's performance data, and the version of its XenServer VM Tools.

import type { RrdExport } from "./xen-rrd";

export interface VmUsage {
  /** Percent, all its vCPUs together. */
  cpu: number | null;
  /** Bytes in use and in all. In use is known only from the VM Tools. */
  memoryUsed: number | null;
  memoryTotal: number | null;
}

/** The newest values of every VM in a host's export, by the VM's uuid. */
export function latestVmUsage(x: RrdExport): Record<string, VmUsage> {
  const vms = new Map<string, { cpu: number[]; memory?: number; free?: number }>();
  x.legend.forEach((entry, i) => {
    const m = /^average:vm:([^:]+):(.+)$/i.exec(entry);
    if (!m) return;
    const vm = vms.get(m[1]) ?? { cpu: [] };
    vms.set(m[1], vm);
    if (/^cpu\d+$/.test(m[2])) vm.cpu.push(i);
    else if (m[2] === "memory") vm.memory = i;
    else if (m[2] === "memory_internal_free") vm.free = i;
  });
  // The newest row may still be without values: the last one that has them.
  const newest = (col: number | undefined): number | null => {
    if (col === undefined) return null;
    for (let r = x.rows.length - 1; r >= 0; r--) {
      const v = x.rows[r].v[col];
      if (v !== null && v !== undefined) return v;
    }
    return null;
  };
  const out: Record<string, VmUsage> = {};
  for (const [uuid, vm] of vms) {
    const cores = vm.cpu.map(newest).filter((v): v is number => v !== null);
    const total = newest(vm.memory);
    const free = newest(vm.free); // KiB
    out[uuid] = {
      cpu: cores.length ? (cores.reduce((a, b) => a + b, 0) / cores.length) * 100 : null,
      memoryUsed: total !== null && free !== null ? Math.max(0, total - free * 1024) : null,
      memoryTotal: total,
    };
  }
  return out;
}

export interface GuestTools {
  /** The agent's version, major.minor.micro.build, or null without one. */
  version: string | null;
  /** The I/O drivers are there (they may be without the agent). */
  drivers: boolean;
  /** From the guest's own word on its system, null when it gave none. */
  windows: boolean | null;
  /** The system as the guest names it. */
  os: string | null;
}

/** VM_guest_metrics records, by their ref. */
export function guestToolsOf(records: Record<string, Record<string, unknown>>): Record<string, GuestTools> {
  const map = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
  return Object.fromEntries(
    Object.entries(records).map(([ref, gm]) => {
      const pv = map(gm.PV_drivers_version);
      const os = map(gm.os_version);
      const system = `${os.distro ?? ""} ${os.name ?? ""}`.trim();
      return [
        ref,
        {
          version:
            pv.major !== undefined && pv.major !== ""
              ? [pv.major, pv.minor, pv.micro, pv.build].filter((p) => p !== undefined && p !== "").join(".")
              : null,
          drivers: gm.PV_drivers_detected === true,
          windows: system ? /windows/i.test(system) : null,
          // Windows adds its directory and disk: "Windows 11 Enterprise|C:\Windows|...".
          os: String(os.name ?? "").split("|")[0].trim() || null,
        },
      ];
    }),
  );
}

/**
 * A system's name short enough for a column: "Server 2022" of "Microsoft Windows
 * Server 2022 Standard", "Debian 13" of "Debian GNU/Linux 13 (trixie)".
 */
export function shortOs(os: string): string {
  const windows = /^(?:Microsoft\s+)?Windows\s+(Server\s+)?(\d+(?:\.\d+)?(?:\s+R2)?)\b/i.exec(os);
  if (windows) return `${windows[1] ? "Server" : "Windows"} ${windows[2]}`;
  return (
    os
      .replace(/\s*\([^)]*\)\s*$/, "")
      .replace(/^Red Hat Enterprise Linux\b/i, "Red Hat")
      .replace(/\s+(?:GNU\/Linux|release|LTS)\b/gi, "")
      .replace(/\b(\d+\.\d+)\.\d+/, "$1")
      .trim() || os
  );
}

/** 9.4.0.10 before 9.6.0.19 before 10.0.0. */
export function compareToolsVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split(/[.-]/).map((p) => parseInt(p, 10) || 0));
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/**
 * The newest version among the given VMs, for Windows and for the others: the
 * two have numbers of their own (Windows 9.x beside Linux 10.x), and one says
 * nothing about the other.
 */
export function newestTools(tools: { version: string | null; windows: boolean }[]): { windows: string | null; other: string | null } {
  const newest = (windows: boolean) =>
    tools
      .filter((t) => t.windows === windows)
      .reduce<string | null>((best, t) => (t.version && (!best || compareToolsVersions(t.version, best) > 0) ? t.version : best), null);
  return { windows: newest(true), other: newest(false) };
}

/**
 * What a VM's Tools are older than, or null. For Windows that is the version
 * XenServer has published, where it is known; for the others, and without it,
 * the newest in the pool. Against the published one the first three numbers
 * count: the fourth is another one for the package than for its parts.
 */
export function olderTools(
  version: string | null,
  windows: boolean,
  inPool: { windows: string | null; other: string | null },
  published: string | null,
): { than: string; published: boolean } | null {
  if (!version) return null;
  const best = windows ? inPool.windows : inPool.other;
  const release = (v: string) => v.split(".").slice(0, 3).join(".");
  if (windows && published && (!best || compareToolsVersions(release(published), release(best)) >= 0)) {
    return compareToolsVersions(release(version), release(published)) < 0 ? { than: published, published: true } : null;
  }
  return best && compareToolsVersions(version, best) < 0 ? { than: best, published: false } : null;
}
