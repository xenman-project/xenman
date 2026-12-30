// Folders, kept where XenCenter keeps them (XenModel/Folders.cs): an object's
// other_config["folder"] is its folder's path, and the pool's
// other_config["EMPTY_FOLDERS"] lists the paths of folders with nothing in
// them. A path starts with "/". XenCenter passes over an empty folder without
// it, and drops it from the list with the next folder it creates.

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
  return [...all].sort();
}
