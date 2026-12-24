/** The VM list's columns a user can show and hide, in the order they are listed. */
export const VM_COLUMNS = ["os", "cpu", "memory", "host", "uptime", "tools"] as const;
export type VmColumn = (typeof VM_COLUMNS)[number];

export const VM_COLUMN_LABELS: Record<VmColumn, string> = {
  os: "OS",
  cpu: "CPU",
  memory: "Memory",
  host: "Host",
  uptime: "Uptime",
  tools: "VM Tools",
};

/** For a user who never chose. */
export const DEFAULT_VM_COLUMNS: VmColumn[] = ["cpu", "memory", "host", "uptime", "tools"];

/** The columns to show, each once and in order, or null when it is not a list of known columns. */
export function parseVmColumns(value: unknown): VmColumn[] | null {
  if (!Array.isArray(value) || value.some((v) => !VM_COLUMNS.includes(v))) return null;
  return VM_COLUMNS.filter((c) => value.includes(c));
}
