/**
 * Moving a virtual disk to another SR, as XenCenter does with
 * MigrateVirtualDiskCommand: VDI.pool_migrate, which mirrors the disk, takes
 * its snapshots along and removes the original itself -- while the VM runs, or
 * halted. XenCenter's other way (copy, then destroy the original), for SRs
 * without storage migration, is left out.
 *
 * Rules are MigrateVirtualDiskCommand.CanBeMigrated and SrPickerMigrateItem,
 * the texts XenCenter's (Messages.resx) unless noted.
 */

import { cannotFit, detached, diskSize, shown, smCan, smOf, supportsVdiCreate, type CopySr } from "./vm-copy";
import { vmHome } from "./xen-memory";
import type { XapiCall } from "./xen-network-actions";

type Rec = Record<string, unknown>;
type Recs = Record<string, Rec>;

const str = (v: unknown) => (typeof v === "string" ? v : "");
const list = (v: unknown) => (Array.isArray(v) ? (v as unknown[]).map(String) : []);
const busy = (rec: Rec) => Object.keys((rec.current_operations ?? {}) as Rec).length > 0;

const UNSUPPORTED = "Unsupported SR type";
/** SR.IsLocalSR. */
const LOCAL_TYPES = new Set(["local", "ext", "lvm", "udev", "egeneracd", "dummy"]);

export interface MoveRecords {
  vm: Rec;
  vdis: Recs;
  vbds: Recs;
  srs: Recs;
  pbds: Recs;
  sms: Recs;
  hosts: Recs;
  hostMetrics: Recs;
  pool: Rec;
}

export interface MovePlan {
  disk: string;
  size: string;
  from: string;
  srs: CopySr[];
  defaultSr: string | null;
}

/** SR.SupportsStorageMigration: not an ISO library or the memory SR, and its SM can snapshot and mirror. */
function supportsStorageMigration(r: { sms: Recs }, sr: Rec): boolean {
  if (str(sr.content_type) === "iso" || str(sr.type) === "tmpfs") return false;
  const sm = smOf(r, str(sr.type));
  return smCan(sm, "VDI_SNAPSHOT") && smCan(sm, "VDI_MIRROR");
}

/** Why this disk cannot be moved at all, whatever the VM is doing, or null. */
export function diskBlockedReason(r: { vdis: Recs; vbds: Recs; srs: Recs; sms: Recs }, vdiRef: string): string | null {
  const vdi = r.vdis[vdiRef];
  if (!vdi) return "This virtual disk no longer exists.";
  if (vdi.is_a_snapshot === true) return "Snapshot disks cannot be moved";
  const type = str(vdi.type);
  if (type === "ha_statefile" || type === "redo_log") return "This virtual disk is used for HA. It cannot be moved to another storage repository.";
  if (vdi.cbt_enabled === true) return "This virtual disk has CBT enabled. It cannot be moved to another storage repository.";
  if (type === "metadata") return "This virtual disk is used for DR. It cannot be moved to another storage repository.";
  const sr = r.srs[str(vdi.SR)];
  if (!sr || str(sr.type) === "rawhba" || !supportsStorageMigration(r, sr)) return UNSUPPORTED;
  // Not XenCenter's: XAPI moves the disk of one VM, the others would be left behind.
  const users = new Set(Object.values(r.vbds).filter((b) => str(b.VDI) === vdiRef).map((b) => str(b.VM)));
  if (users.size > 1) return "This virtual disk is attached to several VMs. It cannot be moved.";
  return null;
}

/** The disk is one of this VM's, not a CD. */
export function isDiskOf(r: Pick<MoveRecords, "vbds">, vmRef: string, vdiRef: string): boolean {
  return Object.values(r.vbds).some((b) => str(b.VM) === vmRef && str(b.VDI) === vdiRef && str(b.type) !== "CD");
}

/** Why the disk cannot be moved now, or null. */
export function moveBlockedReason(r: MoveRecords, vdiRef: string): string | null {
  const disk = diskBlockedReason(r, vdiRef);
  if (disk) return disk;
  if (busy(r.vm)) return "The VM is busy with another operation.";
  if (busy(r.vdis[vdiRef])) return "This virtual disk is in use and cannot be moved.";
  // Host.RestrictCrossPoolMigrate: restricted unless the license says "false", on any host.
  const restricted = Object.values(r.hosts).some(
    (h) => str(((h.license_params ?? {}) as Rec).restrict_storage_xen_motion).toLowerCase() !== "false",
  );
  return restricted ? "Your XenServer license does not include moving virtual disks." : null;
}

/** SrPickerMigrateItem.CanBeEnabled: why this SR cannot take the disk, or null. */
function targetBlocked(r: MoveRecords, srRef: string, vdi: Rec): string | null {
  const sr = r.srs[srRef];
  if (str(vdi.SR) === srRef) return "Current location";
  const running = str(r.vm.power_state) === "Running";
  const home = vmHome(r, r.vm);
  const seen = list(sr.PBDs).some((p) => r.pbds[p]?.currently_attached === true && str(r.pbds[p].host) === home);
  if (LOCAL_TYPES.has(str(sr.type)) || sr.shared !== true) {
    if (!home) return "VMs without a home server cannot have disks on local storage";
    if (!seen) {
      return running
        ? "Local storage must belong to resident host"
        : `This storage repository cannot be seen from ${str(r.hosts[home]?.name_label)}`;
    }
  }
  if (!supportsStorageMigration(r, sr)) return UNSUPPORTED;
  if (detached(r, sr)) return "The SR is currently detached.";
  // Not XenCenter's: XAPI would move the running VM to a host that sees the SR.
  if (running && home && !seen) return `This storage repository cannot be seen from ${str(r.hosts[home]?.name_label)}`;
  return cannotFit(r, sr, [vdi]);
}

/** What the dialog shows for this disk. */
export function buildMovePlan(r: MoveRecords, vdiRef: string): MovePlan {
  const vdi = r.vdis[vdiRef];
  const srs: CopySr[] = [];
  for (const [ref, sr] of Object.entries(r.srs)) {
    // SrPickerItem.Update: SRs that cannot hold a new disk are not listed at all.
    if (str(sr.type) === "rawhba" || !supportsVdiCreate(r, sr) || !shown(sr)) continue;
    const reason = targetBlocked(r, ref, vdi);
    const size = Number(sr.physical_size) || 0;
    srs.push({
      ref,
      name: str(sr.name_label),
      enabled: reason === null,
      description: reason ?? `${diskSize(size - (Number(sr.physical_utilisation) || 0))} free of ${diskSize(size)}`,
    });
  }
  srs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  // SrPicker: the pool's default SR, when it can take the disk.
  const preset = srs.find((s) => s.ref === str(r.pool.default_SR));
  return {
    disk: str(vdi.name_label),
    size: diskSize(Number(vdi.virtual_size) || 0),
    from: str(r.srs[str(vdi.SR)]?.name_label),
    srs,
    defaultSr: preset?.enabled ? preset.ref : null,
  };
}

export async function loadMoveRecords(call: XapiCall, vmRef: string): Promise<MoveRecords> {
  const all = (cls: string) => call<Recs>(`${cls}.get_all_records`, []);
  const [vm, vbds, vdis, srs, pbds, sms, hosts, hostMetrics, pools] = await Promise.all([
    call<Rec>("VM.get_record", [vmRef]), all("VBD"), all("VDI"), all("SR"), all("PBD"), all("SM"), all("host"), all("host_metrics"), all("pool"),
  ]);
  return { vm, vbds, vdis, srs, pbds, sms, hosts, hostMetrics, pool: Object.values(pools)[0] ?? {} };
}

/** MigrateVirtualDiskAction. Returns the task. */
export function startMove(call: XapiCall, vdiRef: string, srRef: string): Promise<string> {
  return call<string>("Async.VDI.pool_migrate", [vdiRef, srRef, {}]);
}
