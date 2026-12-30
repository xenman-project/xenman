"use client";

import { useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronDown, CircleDot, Folder, FolderOpen, Loader2, Monitor, Pause, Play, Power, RotateCcw, Search, Square, Terminal } from "lucide-react";
import type { HostConnection, VmPowerState, XenVM } from "@/lib/types";
import { useTheme } from "@/context/theme-context";
import { useXen } from "@/context/xen-context";
import { folderPath, foldersOf } from "@/lib/folders";
import { openVmConsole } from "@/lib/open-vm-console";
import { compareToolsVersions, newestTools, olderTools, shortOs } from "@/lib/vm-usage";
import { DEFAULT_VM_COLUMNS, VM_COLUMNS, VM_COLUMN_LABELS, type VmColumn } from "@/lib/vm-columns";
import { formatUptime, parseXenTimestamp } from "@/lib/xen-time";
import { useVmUsage } from "@/components/vm/use-vm-usage";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

const powerStateIcon: Record<VmPowerState, React.ReactNode> = {
  Running: <Power className="h-3 w-3 text-emerald-500" />,
  Halted: <Square className="h-3 w-3 text-zinc-400" />,
  Paused: <Pause className="h-3 w-3 text-amber-500" />,
  Suspended: <CircleDot className="h-3 w-3 text-amber-500" />,
};
const powerStateBadge: Record<VmPowerState, string> = {
  Running: "bg-emerald-500/10 text-emerald-600 border-emerald-500/20",
  Halted: "bg-zinc-500/10 text-zinc-500 border-zinc-500/20",
  Paused: "bg-amber-500/10 text-amber-600 border-amber-500/20",
  Suspended: "bg-amber-500/10 text-amber-600 border-amber-500/20",
};
const ORDER: Record<VmPowerState, number> = { Running: 0, Paused: 1, Suspended: 2, Halted: 3 };

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}

type Action = "start" | "shutdown" | "reboot" | "unpause";
/** How many at once: a pool is not to be flooded. */
const PARALLEL = 4;
const ACTIONS: Record<Action, { label: string; doing: string; done: string; icon: ReactNode; fits: (vm: XenVM) => boolean }> = {
  start: {
    label: "Start",
    doing: "Starting",
    done: "started",
    icon: <Play className="h-3.5 w-3.5" />,
    fits: (vm) => vm.powerState === "Halted" || vm.powerState === "Suspended",
  },
  shutdown: { label: "Shut Down", doing: "Shutting down", done: "shut down", icon: <Square className="h-3.5 w-3.5" />, fits: (vm) => vm.powerState === "Running" },
  reboot: { label: "Reboot", doing: "Rebooting", done: "rebooted", icon: <RotateCcw className="h-3.5 w-3.5" />, fits: (vm) => vm.powerState === "Running" },
  unpause: { label: "Unpause", doing: "Unpausing", done: "unpaused", icon: <Play className="h-3.5 w-3.5" />, fits: (vm) => vm.powerState === "Paused" },
};
/** What several VMs can be told together. */
const BULK: Action[] = ["start", "shutdown", "reboot"];
/** For one VM, a suspended one is resumed. */
const labelFor = (action: Action, vm: XenVM) => (action === "start" && vm.powerState === "Suspended" ? "Resume" : ACTIONS[action].label);

type SortKey = "name" | "status" | VmColumn;
/** How wide each column is at least, in rem. In a wider table their shares stay the same. */
const WIDTH: Record<SortKey, number> = { name: 10, status: 7.1, os: 7.5, cpu: 8.15, memory: 8.15, host: 7.5, uptime: 5.3, tools: 6.5 };
/** The check box and the buttons (w-10, w-24), which do not grow. */
const FIXED_WIDTH = 2.5 + 6;
const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
const ALL_HOSTS = "all";
/** From here on a bar is amber. */
const HIGH = 90;

/** A share as a bar with its number, empty where there is none. */
function UsageBar({ percent, title }: { percent: number | null; title?: string }) {
  return (
    <div className="flex min-w-28 items-center gap-3 pr-4" title={title}>
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-700">
        {percent !== null && (
          <div
            className={`h-full rounded-full transition-all duration-300 ${percent >= HIGH ? "bg-amber-500" : "bg-emerald-500"}`}
            style={{ width: `${percent}%` }}
          />
        )}
      </div>
      <span className="w-10 text-right tabular-nums">{percent === null ? "–" : `${percent} %`}</span>
    </div>
  );
}

const share = (v: number) => Math.min(100, Math.max(0, Math.round(v)));

/**
 * A pool's or a host's VMs: searched, sorted, with their current load, and with
 * XenCenter's multiple selection: tick VMs (or all) and move them to a folder,
 * or start, shut down or reboot them together -- each a vm_power of its own, so each is checked,
 * audited and listed in Recent Tasks as one. A VM's own row has the same, and
 * its console.
 */
export function VmTable({
  hostId,
  conn,
  vms,
  canAct,
  xenHostRef,
  title,
  empty,
}: {
  hostId: string;
  conn: HostConnection;
  vms: XenVM[];
  canAct: boolean;
  /** The one host whose VMs these are, without it the whole pool. */
  xenHostRef?: string;
  title: string;
  /** Said when there are no VMs. */
  empty: string;
}) {
  const { state, selectVm, refreshHost } = useXen();
  const { usage, missing, tools, published } = useVmUsage(conn, xenHostRef);
  const [search, setSearch] = useState("");
  const [onHost, setOnHost] = useState(ALL_HOSTS);
  const { vmColumns, setVmColumns } = useTheme();
  const [sortedBy, setSort] = useState<{ key: SortKey; down: boolean }>({ key: "name", down: false });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** The box clicked last: with Shift, the next click reaches from there. */
  const lastClicked = useRef<string | null>(null);
  const [confirm, setConfirm] = useState<{ action: Action; vms: XenVM[] } | null>(null);
  const [force, setForce] = useState(false);
  /** What is being done to several VMs right now, as said to the user. */
  const [progress, setProgress] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  /** In the list of one host all have the same host. */
  const offered = VM_COLUMNS.filter((c) => c !== "host" || !xenHostRef);
  const columns = offered.filter((c) => vmColumns.includes(c));
  const has = (c: VmColumn) => columns.includes(c);
  const keys: SortKey[] = ["name", "status", ...columns];
  // By a column that is hidden now nothing is sorted.
  const sort = keys.includes(sortedBy.key) ? sortedBy : { key: "name" as const, down: false };
  const minWidth = keys.reduce((sum, k) => sum + WIDTH[k], canAct ? FIXED_WIDTH : 0);
  // The bars take what is left, without them the names.
  const flexible: SortKey[] = has("cpu") || has("memory") ? ["cpu", "memory"] : ["name"];

  const isWindows = (vm: XenVM) => tools?.[vm.guestMetrics]?.windows ?? vm.platform.viridian === "true";
  // Measured against the pool, also in the list of one host.
  const newest = newestTools(
    Object.values(conn.vms)
      .filter((vm) => tools?.[vm.guestMetrics])
      .map((vm) => ({ version: tools![vm.guestMetrics].version, windows: isWindows(vm) })),
  );

  const rows = vms.map((vm) => {
    const on = vm.powerState === "Running" || vm.powerState === "Paused";
    const now = on ? usage[vm.uuid] : undefined;
    const guest = tools?.[vm.guestMetrics];
    // Where it runs, for one that does not its home server, as XenCenter places it.
    const hostRef = conn.hostRecords[vm.residentOn] ? vm.residentOn : conn.hostRecords[vm.affinity] ? vm.affinity : null;
    const started = vm.powerState === "Running" && vm.startTime ? vm.startTime : null;
    return {
      vm,
      on,
      hostRef,
      host: hostRef ? conn.hostRecords[hostRef].nameLabel : null,
      cpu: now && now.cpu !== null ? share(now.cpu) : null,
      memory: now && now.memoryUsed !== null && now.memoryTotal ? share((now.memoryUsed / now.memoryTotal) * 100) : null,
      now,
      started,
      up: started ? -parseXenTimestamp(started) : null,
      version: guest?.version ?? null,
      driversOnly: !!guest && !guest.version && guest.drivers,
      outdated: olderTools(guest?.version ?? null, isWindows(vm), newest, published),
      os: guest?.os ?? null,
    };
  });
  type Row = (typeof rows)[number];

  const wanted = search.trim().toLowerCase();
  const shown = rows.filter(
    (r) =>
      (onHost === ALL_HOSTS || r.hostRef === onHost) &&
      (!wanted || [r.vm.nameLabel, r.host ?? "", r.os ?? ""].some((v) => v.toLowerCase().includes(wanted))),
  );
  // Without a value always last, whichever way it is sorted.
  const by = <T,>(pick: (r: Row) => T | null, compare: (a: T, b: T) => number) => (a: Row, b: Row) => {
    const [x, y] = [pick(a), pick(b)];
    if (x === null || y === null) return Number(x === null) - Number(y === null);
    return sort.down ? compare(y, x) : compare(x, y);
  };
  const number = (a: number, b: number) => a - b;
  const orders: Record<SortKey, (a: Row, b: Row) => number> = {
    name: by((r) => r.vm.nameLabel, natural),
    status: by((r) => ORDER[r.vm.powerState], number),
    os: by((r) => r.os && shortOs(r.os), natural),
    cpu: by((r) => r.cpu, number),
    memory: by((r) => r.memory, number),
    host: by((r) => r.host, natural),
    uptime: by((r) => r.up, number),
    tools: by((r) => r.version, compareToolsVersions),
  };
  shown.sort((a, b) => orders[sort.key](a, b) || natural(a.vm.nameLabel, b.vm.nameLabel) || a.vm.ref.localeCompare(b.vm.ref));

  // Only what is in view counts as selected: nothing is shut down unseen.
  const chosen = shown.filter((r) => selected.has(r.vm.ref)).map((r) => r.vm);
  const fitting = (a: Action) => chosen.filter(ACTIONS[a].fits);
  const allSelected = shown.length > 0 && chosen.length === shown.length;
  const hosts = Object.values(conn.hostRecords).sort((a, b) => natural(a.nameLabel, b.nameLabel));

  // With Shift every VM from the one clicked last to this one, as listed now.
  const toggle = (ref: string, on: boolean, range: boolean) => {
    const refs = shown.map((r) => r.vm.ref);
    const from = range && lastClicked.current ? refs.indexOf(lastClicked.current) : -1;
    const to = refs.indexOf(ref);
    const these = from < 0 ? [ref] : refs.slice(Math.min(from, to), Math.max(from, to) + 1);
    lastClicked.current = ref;
    setSelected((s) => {
      const n = new Set(s);
      for (const r of these) {
        if (on) n.add(r);
        else n.delete(r);
      }
      return n;
    });
  };

  const head = (key: SortKey) => (
    <TableHead
      key={key}
      style={flexible.includes(key) ? undefined : { width: `${(WIDTH[key] / minWidth) * 100}%` }}
      aria-sort={sort.key === key ? (sort.down ? "descending" : "ascending") : undefined}
    >
      <button
        type="button"
        className="inline-flex items-center gap-1 hover:text-foreground"
        // The busiest first is what one looks for.
        onClick={() => setSort(sort.key === key ? { key, down: !sort.down } : { key, down: key === "cpu" || key === "memory" })}
      >
        {key === "name" ? "Name" : key === "status" ? "Status" : VM_COLUMN_LABELS[key]}
        {sort.key === key && (sort.down ? <ArrowDown className="h-3.5 w-3.5" /> : <ArrowUp className="h-3.5 w-3.5" />)}
      </button>
    </TableHead>
  );

  async function openConsole(vm: XenVM) {
    setOpening(vm.ref);
    setResult(null);
    try {
      await openVmConsole(conn, vm.ref, vm.nameLabel);
    } catch (err) {
      setResult(`The console of ${vm.nameLabel} could not be opened: ${err instanceof Error ? err.message : "no response"}`);
    } finally {
      setOpening(null);
    }
  }

  async function run(action: Action, targets: XenVM[]) {
    setConfirm(null);
    setResult(null);
    let done = 0;
    const tell = () => setProgress(`${ACTIONS[action].doing} ${done} of ${targets.length}`);
    tell();
    const failed: string[] = [];
    let next = 0;
    const one = async () => {
      while (next < targets.length) {
        const vm = targets[next++];
        const powerAction =
          action === "start"
            ? vm.powerState === "Suspended"
              ? "resume"
              : "start"
            : action === "unpause"
              ? "unpause"
              : action === "reboot"
                ? "clean_reboot"
                : force
                  ? "hard_shutdown"
                  : "clean_shutdown";
        try {
          const res = await fetch("/api/xen", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "vm_power",
              host: conn.connectedVia || conn.host.address,
              port: conn.host.port,
              useSsl: conn.host.useSsl,
              sessionRef: conn.session?.sessionRef,
              vmRef: vm.ref,
              powerAction,
            }),
          });
          if (!res.ok) {
            const json = await res.json().catch(() => ({}));
            failed.push(`${vm.nameLabel} (${json.error ?? `HTTP ${res.status}`})`);
          }
        } catch {
          failed.push(`${vm.nameLabel} (no response)`);
        }
        done++;
        tell();
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, targets.length) }, one));
    setProgress(null);
    setForce(false);
    const ok = targets.length - failed.length;
    // One VM that did as told shows it in its row.
    setResult(
      targets.length === 1 && !failed.length
        ? null
        : `${ACTIONS[action].label}: ${ok} of ${targets.length} done.${failed.length ? ` Failed: ${failed.join(", ")}.` : ""}`,
    );
    if (!failed.length) setSelected((s) => new Set([...s].filter((ref) => !targets.some((vm) => vm.ref === ref))));
    await refreshHost(hostId);
  }

  /** Those of every connected pool, as in XenCenter. */
  const folders = foldersOf(Object.values(state.connections));
  const isIn = (vm: XenVM, folder: string) => folderPath(vm.otherConfig?.folder) === folderPath(folder);

  /** "" takes them out of their folders. */
  async function moveTo(folder: string) {
    const targets = chosen.filter((vm) => !isIn(vm, folder));
    const several = (n: number) => `${n} VM${n === 1 ? "" : "s"}`;
    setResult(null);
    setProgress(`Moving ${several(targets.length)}`);
    let failed: { ref: string; error: string }[] = [];
    let refused: string | null = null;
    try {
      const res = await fetch("/api/xen", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "vm_set_folder",
          host: conn.connectedVia || conn.host.address,
          port: conn.host.port,
          useSsl: conn.host.useSsl,
          sessionRef: conn.session?.sessionRef,
          vmRefs: targets.map((vm) => vm.ref),
          folder,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) failed = json.failed ?? [];
      else refused = json.error ?? `HTTP ${res.status}`;
    } catch {
      refused = "no response";
    }
    setProgress(null);
    if (refused) setResult(`The VMs could not be moved: ${refused}`);
    else {
      const names = new Map(targets.map((vm) => [vm.ref, vm.nameLabel]));
      setResult(
        `${several(targets.length - failed.length)} ${folder ? `moved to ${folder}` : "removed from their folder"}.` +
          (failed.length ? ` Failed: ${failed.map((f) => `${names.get(f.ref)} (${f.error})`).join(", ")}.` : ""),
      );
      const still = new Set(failed.map((f) => f.ref));
      setSelected((s) => new Set([...s].filter((ref) => !names.has(ref) || still.has(ref))));
    }
    await refreshHost(hostId);
  }

  const card = (toolbar: ReactNode, body: ReactNode) => (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-3">
        <CardTitle className="flex items-center gap-2 text-sm font-medium">
          <Monitor className="h-4 w-4" />
          {title}
        </CardTitle>
        {toolbar}
      </CardHeader>
      <CardContent>{body}</CardContent>
    </Card>
  );

  if (vms.length === 0) return card(null, <p className="py-4 text-center text-sm text-zinc-400">{empty}</p>);

  return card(
    <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
      <div className="relative min-w-40 flex-1 sm:w-56 sm:flex-none">
        <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
        <Input
          className="pl-8"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={xenHostRef ? "Search name or OS" : "Search name, host or OS"}
          aria-label="Search VMs"
        />
      </div>
      {!xenHostRef && hosts.length > 1 && (
        <Select value={onHost} onValueChange={setOnHost}>
          <SelectTrigger className="w-40" aria-label="Host">
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper">
            <SelectItem value={ALL_HOSTS}>All hosts</SelectItem>
            {hosts.map((h) => (
              <SelectItem key={h.ref} value={h.ref}>
                {h.nameLabel}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" className="gap-2 font-normal">
            Columns
            <ChevronDown className="h-4 w-4 opacity-50" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {offered.map((c) => (
            <DropdownMenuCheckboxItem
              key={c}
              checked={has(c)}
              onCheckedChange={(on) => setVmColumns(VM_COLUMNS.filter((v) => (v === c ? on : vmColumns.includes(v))))}
              // Open until clicked elsewhere: several are often changed in a row.
              onSelect={(e) => e.preventDefault()}
            >
              {VM_COLUMN_LABELS[c]}
            </DropdownMenuCheckboxItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={vmColumns.join() === DEFAULT_VM_COLUMNS.join()}
            onSelect={(e) => {
              e.preventDefault();
              setVmColumns(null);
            }}
          >
            Reset to default
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>,
    <div className="space-y-3">
      {canAct && (chosen.length > 0 || progress || result) && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border bg-zinc-50 px-3 py-2 text-sm dark:bg-zinc-900">
          {progress ? (
            <span className="flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              {progress}
            </span>
          ) : chosen.length > 0 ? (
            <>
              <span className="mr-1">{chosen.length} selected</span>
              {BULK.map((a) => (
                <Button key={a} size="sm" variant="outline" disabled={!fitting(a).length} onClick={() => setConfirm({ action: a, vms: fitting(a) })}>
                  <span className="mr-1.5">{ACTIONS[a].icon}</span> {ACTIONS[a].label} ({fitting(a).length})
                </Button>
              ))}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="outline">
                    <Folder className="mr-1.5 h-3.5 w-3.5" /> Move to Folder
                    <ChevronDown className="ml-1 h-3.5 w-3.5 opacity-50" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  {chosen.some((vm) => !isIn(vm, "")) && (
                    <>
                      <DropdownMenuItem onSelect={() => void moveTo("")}>
                        <FolderOpen className="h-4 w-4" />
                        Remove from Folder
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>
                  )}
                  {folders.map((f) => (
                    <DropdownMenuItem key={f} disabled={chosen.every((vm) => isIn(vm, f))} onSelect={() => void moveTo(f)}>
                      <Folder className="h-4 w-4" />
                      {f}
                    </DropdownMenuItem>
                  ))}
                  {folders.length === 0 && <DropdownMenuItem disabled>No folders yet. Right-click the pool to create one.</DropdownMenuItem>}
                </DropdownMenuContent>
              </DropdownMenu>
              <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                Clear
              </Button>
            </>
          ) : null}
          {result && !progress && <span className="basis-full text-xs text-muted-foreground">{result}</span>}
        </div>
      )}

      {/* Fixed shares: one long VM name must not push the other columns away. */}
      <Table className="table-fixed" style={{ minWidth: `${minWidth}rem` }}>
        <TableHeader>
          <TableRow>
            {canAct && (
              <TableHead className="w-10">
                <input
                  type="checkbox"
                  aria-label="Select all VMs"
                  checked={allSelected}
                  disabled={!!progress}
                  onChange={(e) => setSelected(e.target.checked ? new Set(shown.map((r) => r.vm.ref)) : new Set())}
                />
              </TableHead>
            )}
            {keys.map(head)}
            {canAct && <TableHead className="w-24">Actions</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.length === 0 && (
            <TableRow>
              <TableCell colSpan={keys.length + (canAct ? 2 : 0)} className="py-6 text-center text-zinc-400">
                No VM matches
              </TableCell>
            </TableRow>
          )}
          {shown.map((r) => {
            const { vm } = r;
            const vcpus = vm.vcpusAtStartup || vm.vcpusMax;
            const cpus = `${vcpus} vCPU${vcpus === 1 ? "" : "s"}`;
            const memory = formatBytes(r.now?.memoryTotal || vm.memoryDynamicMax || vm.memoryStaticMax);
            const menu = (Object.keys(ACTIONS) as Action[]).filter((a) => ACTIONS[a].fits(vm));
            return (
              <TableRow
                key={vm.ref}
                className="cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-900"
                onClick={() => selectVm(vm.ref)}
              >
                {canAct && (
                  // Shift marks VMs here, not the text between the two clicks.
                  <TableCell onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.shiftKey && e.preventDefault()}>
                    <input
                      type="checkbox"
                      aria-label={`Select ${vm.nameLabel}`}
                      checked={selected.has(vm.ref)}
                      disabled={!!progress}
                      onChange={(e) => toggle(vm.ref, e.target.checked, (e.nativeEvent as MouseEvent).shiftKey === true)}
                    />
                  </TableCell>
                )}
                <TableCell className="font-medium break-words whitespace-normal">
                  {vm.nameLabel}
                </TableCell>
                <TableCell>
                  <Badge variant="outline" className={`${powerStateBadge[vm.powerState]} gap-1`}>
                    {powerStateIcon[vm.powerState]}
                    {vm.powerState}
                  </Badge>
                </TableCell>
                {has("os") && (
                  <TableCell className="break-words whitespace-normal text-zinc-500" title={r.os ?? undefined}>
                    {r.os ? shortOs(r.os) : "–"}
                  </TableCell>
                )}
                {has("cpu") && (
                  <TableCell>
                    <UsageBar percent={r.cpu} title={cpus} />
                  </TableCell>
                )}
                {has("memory") && (
                  <TableCell>
                    <UsageBar
                      percent={r.memory}
                      title={
                        r.memory !== null
                          ? `${formatBytes(r.now!.memoryUsed!)} of ${memory} in use`
                          : r.now?.memoryTotal
                            ? `${memory}, how much is in use only the VM Tools tell`
                            : memory
                      }
                    />
                  </TableCell>
                )}
                {has("host") && (
                  <TableCell className="break-words whitespace-normal text-zinc-500" title={r.host && !r.on ? "Home server" : undefined}>
                    {r.host ?? "–"}
                  </TableCell>
                )}
                {has("uptime") && <TableCell className="text-zinc-500">{r.started ? formatUptime(r.started) : "–"}</TableCell>}
                {has("tools") && (
                  <TableCell
                    className={r.outdated ? "text-amber-600 dark:text-amber-500" : "text-zinc-500"}
                    title={
                      r.outdated
                        ? r.outdated.published
                          ? `${r.outdated.than} is available`
                          : `Older than ${r.outdated.than}, the newest in this pool`
                        : r.driversOnly
                          ? "I/O drivers installed, Management Agent not installed"
                          : undefined
                    }
                  >
                    {r.version ?? (r.driversOnly ? "No Agent" : tools && vm.powerState === "Running" ? "Not detected" : "–")}
                  </TableCell>
                )}
                {canAct && (
                  <TableCell onClick={(e) => e.stopPropagation()}>
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="outline"
                        size="icon"
                        className="h-8 w-8"
                        title="Console"
                        aria-label={`Console of ${vm.nameLabel}`}
                        disabled={vm.powerState !== "Running" || opening !== null}
                        onClick={() => openConsole(vm)}
                      >
                        {opening === vm.ref ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Terminal className="h-3.5 w-3.5" />}
                      </Button>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="outline"
                            size="icon"
                            className="h-8 w-8"
                            title="Power"
                            aria-label={`Power of ${vm.nameLabel}`}
                            disabled={!!progress}
                          >
                            <Power className="h-3.5 w-3.5" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          {menu.map((a) => (
                            <DropdownMenuItem key={a} onClick={() => setConfirm({ action: a, vms: [vm] })}>
                              {ACTIONS[a].icon}
                              <span className="ml-2">{labelFor(a, vm)}</span>
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </TableCell>
                )}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {missing.length > 0 && (
        <p className="text-xs text-muted-foreground">
          No performance data from {missing.map((ref) => conn.hostRecords[ref]?.nameLabel ?? "a host").join(", ")}
        </p>
      )}

      <AlertDialog open={confirm !== null} onOpenChange={(o) => !o && (setConfirm(null), setForce(false))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm &&
                (confirm.vms.length === 1
                  ? `${labelFor(confirm.action, confirm.vms[0])} ${confirm.vms[0].nameLabel}?`
                  : `${ACTIONS[confirm.action].label} ${confirm.vms.length} VMs?`)}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm &&
                `${confirm.vms.slice(0, 10).map((v) => v.nameLabel).join(", ")}${confirm.vms.length > 10 ? ", …" : ""} will be ${
                  confirm.vms.length === 1 && labelFor(confirm.action, confirm.vms[0]) === "Resume" ? "resumed" : ACTIONS[confirm.action].done
                }.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {confirm?.action === "shutdown" && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
              Force shut down
            </label>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => confirm && run(confirm.action, confirm.vms)}>
              {confirm ? (confirm.vms.length === 1 ? labelFor(confirm.action, confirm.vms[0]) : ACTIONS[confirm.action].label) : ""}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>,
  );
}
