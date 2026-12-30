// Folders, kept where XenCenter keeps them (XenModel/Folders.cs): an object's
// other_config["folder"] is its folder's path, and the pool's
// other_config["EMPTY_FOLDERS"] lists the paths of folders with nothing in
// them. A path starts with "/". XenCenter passes over an empty folder without
// it, and drops it from the list with the next folder it creates.
//
// A folder belongs to no pool: XenCenter shows one tree for all connected
// pools, and what has the same path in two of them is in the same folder.

import type { HostConnection } from "./types";

export const EMPTY_FOLDERS = "EMPTY_FOLDERS";
/** Between the paths in EMPTY_FOLDERS, so no folder's name can contain it. */
export const EMPTY_FOLDERS_SEPARATOR = ";";

/** A folder's path as XenCenter writes it: "/Production/Web". "" for no folder. */
export function folderPath(v: unknown): string {
  const parts = (typeof v === "string" ? v : "")
    .replace(/\t/g, " ")
    .split("/")
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length ? `/${parts.join("/")}` : "";
}

/** The paths in EMPTY_FOLDERS, also those written without the "/" by XenMan up to 1.0.9. */
export function parseEmptyFolders(v: string | undefined): string[] {
  return [...new Set((v ?? "").split(EMPTY_FOLDERS_SEPARATOR).map(folderPath).filter(Boolean))];
}

/** In the order of the sidebar's tree: name by name, a folder before those in it. */
function byTree(a: string, b: string): number {
  const [x, y] = [a.split("/"), b.split("/")];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const order = x[i].localeCompare(y[i]);
    if (order) return order;
  }
  return x.length - y.length;
}

/**
 * Every folder the sidebar shows, without the leading "/", to choose from: the
 * paths given (VMs' folders and the pool's empty ones) and the folders above them.
 */
export function folderChoices(paths: (string | undefined)[]): string[] {
  const all = new Set<string>();
  for (const path of paths) {
    const parts = folderPath(path).split("/").filter(Boolean);
    parts.forEach((_, i) => all.add(parts.slice(0, i + 1).join("/")));
  }
  return [...all].sort(byTree);
}

/** The folders of these pools together, of those that are connected. */
export function foldersOf(connections: (HostConnection | undefined)[]): string[] {
  return folderChoices(
    connections.flatMap((c) =>
      c?.status === "connected"
        ? [...Object.values(c.vms).map((vm) => vm.otherConfig?.folder), ...(Object.values(c.pools)[0]?.emptyFolders ?? [])]
        : [],
    ),
  );
}
