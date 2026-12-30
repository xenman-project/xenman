// Changes to folders, as XenCenter makes them (Actions/Folders/FolderAction.cs).
// How folders are kept: folders.ts.

import { EMPTY_FOLDERS, EMPTY_FOLDERS_SEPARATOR, folderPath, parseEmptyFolders } from "./folders";
import type { XapiCall } from "./xen-network-actions";

type Rec = Record<string, unknown>;

export class FolderRefused extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
    this.name = "FolderRefused";
  }
}

/** What can be in a folder (Folders.AddConnection in XenCenter). VM: templates and snapshots too. */
const CLASSES = ["VM", "host", "network", "SR", "VDI", "pool"] as const;

/** Objects moved at the same time: a folder can hold hundreds. */
const AT_ONCE = 5;

const inside = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/** Changes the pool's list of empty folders, on the list as the pool has it now. */
export async function changeEmptyFolders(call: XapiCall, poolRef: string, change: (paths: string[]) => string[]): Promise<void> {
  const old = (await call<Record<string, string>>("pool.get_other_config", [poolRef]))[EMPTY_FOLDERS];
  const value = [...new Set(change(parseEmptyFolders(old)))].join(EMPTY_FOLDERS_SEPARATOR);
  if (value === (old ?? "")) return;
  if (old !== undefined) await call("pool.remove_from_other_config", [poolRef, EMPTY_FOLDERS]);
  if (value) await call("pool.add_to_other_config", [poolRef, EMPTY_FOLDERS, value]);
}

async function inTurns<T>(items: T[], one: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += AT_ONCE) await Promise.all(items.slice(i, i + AT_ONCE).map(one));
}

/** Puts an object in a folder, "" for none. If XenServer refuses the new one, it goes back to the old. */
async function setFolder(call: XapiCall, cls: (typeof CLASSES)[number], ref: string, old: string | undefined, to: string): Promise<void> {
  await call(`${cls}.remove_from_other_config`, [ref, "folder"]);
  if (!to) return;
  try {
    await call(`${cls}.add_to_other_config`, [ref, "folder", to]);
  } catch (err) {
    if (old) await call(`${cls}.add_to_other_config`, [ref, "folder", old]).catch(() => {});
    throw err;
  }
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const isGone = (err: unknown) => /HANDLE_INVALID/.test(`${reasonOf(err)} ${JSON.stringify((err as { data?: unknown } | null)?.data ?? "")}`);

/**
 * MoveToFolderAction, and DeleteFolderAction for "" (out of any folder). As in
 * XenCenter, a folder stays when its last VM leaves: it joins the empty ones.
 */
export async function moveToFolder(call: XapiCall, vmRefs: string[], folder: unknown): Promise<{ moved: number; failed: { ref: string; error: string }[] }> {
  const to = folderPath(folder);
  if (to.includes(EMPTY_FOLDERS_SEPARATOR)) throw new FolderRefused("Not a folder name", 400);
  const vms = await call<Record<string, Rec>>("VM.get_all_records", []);
  const written = (ref: string) => (vms[ref]?.other_config as Record<string, string> | undefined)?.folder;
  // Where the VMs one sees are; templates and snapshots do not keep a folder in view.
  const where = new Map(
    Object.entries(vms)
      .filter(([, r]) => !r.is_a_template && !r.is_a_snapshot && !r.is_control_domain)
      .map(([ref]) => [ref, folderPath(written(ref))]),
  );
  const left = new Set<string>();
  const failed: { ref: string; error: string }[] = [];
  let moved = 0;
  await inTurns([...new Set(vmRefs)], async (ref) => {
    const old = written(ref);
    if ((old ?? "") === to && vms[ref]) return;
    try {
      if (!vms[ref]) throw new Error("This VM no longer exists");
      await setFolder(call, "VM", ref, old, to);
      moved++;
      where.set(ref, to);
      if (folderPath(old)) left.add(folderPath(old));
    } catch (err) {
      failed.push({ ref, error: isGone(err) ? "This VM no longer exists" : reasonOf(err) });
    }
  });
  const emptied = [...left].filter((f) => !f.includes(EMPTY_FOLDERS_SEPARATOR) && ![...where.values()].some((w) => inside(w, f))).sort();
  if (emptied.length) {
    // The VMs are moved: a list that cannot be written is no reason to say otherwise.
    try {
      const [poolRef] = await call<string[]>("pool.get_all", []);
      await changeEmptyFolders(call, poolRef, (paths) => [...paths, ...emptied]);
    } catch (err) {
      console.error(`[folders] the empty folders could not be kept: ${reasonOf(err)}`);
    }
  }
  return { moved, failed };
}

/**
 * RenameFolderAction: everything in the folder and in the folders below it gets
 * the new path. XenCenter merges with a folder that has the new name already;
 * XenMan refuses, as nothing would tell the two apart afterwards.
 */
export async function renameFolder(call: XapiCall, path: unknown, name: unknown): Promise<{ path: string; moved: number }> {
  const from = folderPath(path);
  const label = (typeof name === "string" ? name : "").replace(/\t/g, " ").trim();
  if (!from) throw new FolderRefused("Missing folder", 400);
  if (!label || label.length > 255 || label.includes("/") || label.includes(EMPTY_FOLDERS_SEPARATOR)) {
    throw new FolderRefused("Not a folder name", 400);
  }
  const to = from.slice(0, from.lastIndexOf("/") + 1) + label;
  if (to === from) return { path: to, moved: 0 };

  const records = await Promise.all(CLASSES.map((cls) => call<Record<string, Rec>>(`${cls}.get_all_records`, [])));
  const objects = records.flatMap((recs, i) =>
    Object.entries(recs).flatMap(([ref, r]) => {
      const written = (r.other_config as Record<string, string> | undefined)?.folder;
      const folder = folderPath(written);
      return folder ? [{ cls: CLASSES[i], ref, written: written!, folder }] : [];
    }),
  );
  const [poolRef, pool] = Object.entries(records[CLASSES.indexOf("pool")])[0] ?? [];
  if (!poolRef) throw new Error("No pool record");
  const empty = parseEmptyFolders((pool?.other_config as Record<string, string> | undefined)?.[EMPTY_FOLDERS]);
  const exists = (folder: string) => objects.some((o) => inside(o.folder, folder)) || empty.some((p) => inside(p, folder));
  if (!exists(from)) throw new FolderRefused("This folder no longer exists", 404);
  if (exists(to)) throw new FolderRefused("A folder with this name already exists", 409);

  const moving = objects.filter((o) => inside(o.folder, from));
  const failed: string[] = [];
  let moved = 0;
  await inTurns(moving, async (o) => {
    try {
      await setFolder(call, o.cls, o.ref, o.written, to + o.folder.slice(from.length));
      moved++;
    } catch (err) {
      // Deleted in the meantime: nothing left to move.
      if (!isGone(err)) failed.push(reasonOf(err));
    }
  });

  await changeEmptyFolders(call, poolRef, (paths) => paths.map((p) => (inside(p, from) ? to + p.slice(from.length) : p)));
  if (failed.length) {
    throw new FolderRefused(`${failed.length} of ${moving.length} objects stayed in the old folder: ${failed[0]}`, 409);
  }
  return { path: to, moved };
}
