"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Loader2, Monitor, Server, XCircle } from "lucide-react";
import type { HostConnection } from "@/lib/types";
import { memorySize, type HostMemory, type MemoryOverview, type VmMemoryRow } from "@/lib/xen-memory";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { xenNet } from "@/components/networking/host-networking";
import { KIND_COLOR, MemoryBar, RangeMark, RangeMarkKey, type BarSegment, type MemoryKind } from "./memory-bar";
import { MemoryEditDialog } from "./memory-edit";
import { Dom0MemoryDialog } from "./dom0-memory-dialog";

// XenCenter's Memory tab (BallooningPage, HostMemoryRow, HostMemoryControls,
// VMMemoryRow, VMMemoryControlsNoEdit, MemoryRowLabel) with a bar of its own
// (memory-bar.tsx) in place of XenCenter's glossy one.
// A pool: a row per live host, the coordinator first, with its bar and figures.
// A host: its row, then its VMs, those with the same settings in one row.

const RELOAD_MS = 30_000;
const BRAND = "XenServer";

export function MemoryTab({
  conn,
  hostRef = null,
  vmRef = null,
  canEdit = false,
  isAdmin = false,
}: {
  conn: HostConnection;
  hostRef?: string | null;
  /** A VM's own tab: only its row. */
  vmRef?: string | null;
  /** Operators and admins: "Edit..." on the VM rows. */
  canEdit?: boolean;
  /** Admins: the control domain's memory (it reboots the server). */
  isAdmin?: boolean;
}) {
  const [data, setData] = useState<MemoryOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<VmMemoryRow | null>(null);
  // The row as it was when opened: the server drops out of the list while it reboots.
  const [editingDom0, setEditingDom0] = useState<HostMemory | null>(null);

  const loaded = useRef(false);

  const load = useCallback(async () => {
    try {
      setData(await xenNet(conn, { action: "memory_overview", ...(hostRef ? { hostRef } : vmRef ? { vmRef } : {}) }));
      loaded.current = true;
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [conn, hostRef, vmRef]);

  // Now and then, and shortly after VMs start, stop or move (several events at once count as one).
  useEffect(() => {
    const timer = setInterval(load, RELOAD_MS);
    return () => clearInterval(timer);
  }, [load]);
  useEffect(() => {
    const soon = setTimeout(load, loaded.current ? 2000 : 0);
    return () => clearTimeout(soon);
  }, [load, conn.vms]);

  if (!data) {
    return (
      <Card>
        <CardContent className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
          {error ? <XCircle className="h-4 w-4 text-destructive" /> : <Loader2 className="h-4 w-4 animate-spin" />}
          {error ?? "Loading memory…"}
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-2.5">
      {data.hosts.map((h) => (
        <HostRow key={h.hostRef} host={h} onEditControlDomain={isAdmin && h.controlDomain ? () => setEditingDom0(h) : undefined} />
      ))}
      {(() => {
        // The row as it is now (maintenance mode may have begun meanwhile), else as it was.
        const h = editingDom0 ? (data.hosts.find((x) => x.hostRef === editingDom0.hostRef) ?? editingDom0) : undefined;
        if (!h?.controlDomain) return null;
        const rec = conn.hostRecords[h.hostRef];
        return (
          <Dom0MemoryDialog
            conn={conn}
            host={h}
            canEnterMaintenance={Boolean(rec?.enabled) && Object.keys(conn.hostRecords).length > 1}
            onClose={() => setEditingDom0(null)}
            onChanged={load}
          />
        );
      })()}
      {data.vmRows.map((row) => (
        <VmRow
          key={row.vms.map((v) => v.ref).join()}
          row={row}
          onEdit={canEdit && data.edit && row.editable ? () => setEditing(row) : undefined}
        />
      ))}
      {editing && data.edit && (
        <MemoryEditDialog conn={conn} row={editing} ctx={data.edit} onClose={() => setEditing(null)} onChanged={load} />
      )}
    </div>
  );
}

const POWER_COLOR: Record<string, string> = {
  Running: "text-emerald-600",
  Paused: "text-amber-500",
  Suspended: "text-amber-500",
};

/** VMMemoryRow: the VMs' names (MemoryRowLabel), their bar and settings. */
function VmRow({ row, onEdit }: { row: VmMemoryRow; onEdit?: () => void }) {
  const [expanded, setExpanded] = useState(false);
  // MemoryRowLabel: one line, faded out and "Show All" when the names do not fit.
  // Measured on the line and on the names (their natural width), whichever changes.
  const namesRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const line = namesRef.current;
    const inner = innerRef.current;
    if (!line || !inner) return;
    const ro = new ResizeObserver(() => {
      if (!expanded) setOverflows(inner.scrollWidth > line.clientWidth + 1);
    });
    ro.observe(line);
    ro.observe(inner);
    return () => ro.disconnect();
  }, [expanded]);

  const figures: [string, number, "min" | "max" | null][] = row.ballooning
    ? [
        ["Minimum memory", row.dynamicMin, "min"],
        ["Maximum memory", row.dynamicMax, "max"],
        ...(row.dynamicMax !== row.staticMax ? [["Static maximum", row.staticMax, null] as [string, number, null]] : []),
      ]
    : [["Memory", row.staticMax, null]];

  return (
    <MemoryCard
      figures={
        <>
          {onEdit && (
            <div className="mb-2 flex justify-end">
              <Button variant="outline" size="sm" onClick={onEdit}>
                Edit
              </Button>
            </div>
          )}
          <Figures
            rows={figures.map(([label, bytes, mark]) => ({
              label,
              mark: mark === "min" || (mark === "max" && marksMaximum(row)),
              value: memorySize(bytes, true),
            }))}
          />
        </>
      }
    >
      <div className="flex items-start gap-3 text-sm font-medium">
        <div
          ref={namesRef}
          className={`min-w-0 flex-1 ${expanded ? "" : "overflow-hidden"}`}
          style={!expanded && overflows ? { maskImage: "linear-gradient(to right, black calc(100% - 3rem), transparent)" } : undefined}
        >
          <div ref={innerRef} className={`flex gap-x-4 gap-y-1.5 ${expanded ? "flex-wrap" : "w-max"}`}>
            {row.vms.map((vm, i) => (
              <span key={vm.ref} className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                <Monitor className={`h-4 w-4 ${POWER_COLOR[vm.power] ?? "text-zinc-400"}`} />
                {vm.name}
                {i < row.vms.length - 1 ? "," : ""}
              </span>
            ))}
          </div>
        </div>
        {(overflows || expanded) && (
          <button type="button" className={`shrink-0 font-normal ${LINK}`} onClick={() => setExpanded(!expanded)}>
            {expanded ? "Show Fewer" : "Show All"}
          </button>
        )}
      </div>
      <VmBar row={row} />
    </MemoryCard>
  );
}

/** Below the end of the bar the maximum has a mark of its own; at the end the bar says it. */
const marksMaximum = (row: VmMemoryRow) => row.dynamicMax < row.staticMax * 0.995;

/** VMShinyBar's content: the memory in use up to the static maximum, with ballooning its range. */
function VmBar({ row }: { row: VmMemoryRow }) {
  const max = row.staticMax;
  if (max <= 0) return null;
  const at = (bytes: number) => `${Math.min(100, (Math.max(0, bytes) / max) * 100)}%`;
  const usage = `Current memory usage: ${memorySize(row.used, true)}${row.vms.length > 1 ? " per VM" : ""}`;
  const names = row.vms.map((v) => v.name).join(", ");
  return (
    <MemoryBar
      total={max}
      label={`${names}: ${usage} of ${memorySize(max, true)}`}
      segments={[{ key: "used", kind: "vm", bytes: row.used, caption: memorySize(row.used, true), tip: [names, usage] }]}
    >
      {row.ballooning && <RangeMark at={at(row.dynamicMin)} tip={`Minimum memory: ${memorySize(row.dynamicMin, true)}`} />}
      {row.ballooning && marksMaximum(row) && <RangeMark at={at(row.dynamicMax)} tip={`Maximum memory: ${memorySize(row.dynamicMax, true)}`} />}
    </MemoryBar>
  );
}

const LINK = "text-primary underline underline-offset-2 dark:text-[var(--memory-vm)]";

/** A row of the tab: name, bar and what belongs to it on the left, the figures on the right. */
function MemoryCard({ children, figures }: { children: ReactNode; figures: ReactNode }) {
  return (
    <Card className="gap-0 py-4 sm:gap-0 sm:py-4">
      <CardContent className="grid gap-x-8 gap-y-4 lg:grid-cols-[minmax(0,1fr)_16.5rem] lg:items-center">
        <div className="min-w-0 space-y-3">{children}</div>
        <div className="text-sm">{figures}</div>
      </CardContent>
    </Card>
  );
}

function Figures({ rows }: { rows: { label: string; value: ReactNode; mark?: boolean }[] }) {
  return (
    <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-0.5">
      {rows.map((r) => (
        <div key={r.label} className="contents">
          <dt className="flex items-center gap-2 text-muted-foreground">
            {r.label}
            {r.mark && <RangeMarkKey />}
          </dt>
          <dd className="text-right tabular-nums">{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function HostRow({ host, onEditControlDomain }: { host: HostMemory; onEditControlDomain?: () => void }) {
  return (
    <MemoryCard
      figures={
        <Figures
          rows={[
            { label: "Total memory", value: memorySize(host.total, true) },
            { label: "Currently used", value: memorySize(host.used, true) },
            {
              label: "Control domain memory",
              // HostMemoryControls: the control domain's memory is a link to its settings.
              value: onEditControlDomain ? (
                <button type="button" className={LINK} onClick={onEditControlDomain}>
                  {memorySize(host.dom0, true)}
                </button>
              ) : (
                memorySize(host.dom0, true)
              ),
            },
            { label: "Available memory", value: memorySize(host.available, true) },
            {
              label: "Total max memory",
              value: (
                <span
                  className={host.overcommit > 100 ? "text-amber-700 dark:text-amber-400" : undefined}
                  title={`${host.overcommit}% of total memory${host.overcommit > 100 ? ". Not every VM can have its maximum at the same time." : ""}`}
                >
                  {memorySize(host.totalMax, true)} ({host.overcommit}%)
                </span>
              ),
            },
          ]}
        />
      }
    >
      <p className="flex items-center gap-2 text-sm font-medium">
        <Server className="h-4 w-4 text-emerald-600" />
        {host.hostName}
      </p>
      <HostBar host={host} />
    </MemoryCard>
  );
}

/** So many VMs are listed under a bar until one asks for all. */
const LISTED = 6;
const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

/** HostShinyBar's content: Xen, the control domain, each VM (the largest first) and the free rest, and below it who is who. */
function HostBar({ host }: { host: HostMemory }) {
  const [all, setAll] = useState(false);
  if (host.total <= 0) return null;
  // By whole GiB: a ballooning VM does not change places with every reading.
  const gib = (bytes: number) => Math.round(bytes / 1024 ** 3);
  const vms = [...host.vms].sort((a, b) => gib(b.bytes) - gib(a.bytes) || byName(a.name, b.name));
  const usage = (bytes: number) => `Current memory usage: ${memorySize(bytes, true)}`;
  const segments: BarSegment[] = [
    { key: "xen", kind: "xen", bytes: host.xen, tip: [BRAND, usage(host.xen)] },
    { key: "dom0", kind: "dom0", bytes: host.dom0, tip: [`Control domain on host ${host.hostName}`, usage(host.dom0)] },
    ...vms.map((vm): BarSegment => {
      const tip: BarSegment["tip"] = [vm.name, usage(vm.bytes)];
      if (vm.dynamicMin !== undefined && vm.dynamicMax !== undefined) {
        tip.push(`Minimum memory: ${memorySize(vm.dynamicMin, true)}`, `Maximum memory: ${memorySize(vm.dynamicMax, true)}`);
        if (vm.staticMax !== undefined) tip.push(`Static maximum: ${memorySize(vm.staticMax, true)}`);
      }
      return { key: vm.vmRef, kind: "vm", bytes: vm.bytes, caption: vm.name, tip };
    }),
  ];
  // One more alone is listed as well: "1 more VM" would take the same room.
  const few = vms.length <= LISTED + 1;
  const listed = few || all ? vms : vms.slice(0, LISTED);
  const rest = vms.slice(listed.length);
  return (
    <>
      <MemoryBar total={host.total} segments={segments} label={`${host.hostName}: ${memorySize(host.used, true)} of ${memorySize(host.total, true)} in use`} />
      <div className="flex flex-wrap gap-x-[18px] gap-y-1 text-[13px]">
        {host.xen > 0 && <Entry kind="xen" name={BRAND} bytes={host.xen} />}
        {host.dom0 > 0 && <Entry kind="dom0" name="Control domain" bytes={host.dom0} />}
        {listed.map((vm) => (
          <Entry key={vm.vmRef} kind="vm" name={vm.name} bytes={vm.bytes} />
        ))}
        {!few && (
          <button type="button" className={LINK} aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? "Show Fewer" : `${rest.length} more VMs, ${memorySize(rest.reduce((n, v) => n + v.bytes, 0), true)}`}
          </button>
        )}
      </div>
    </>
  );
}

function Entry({ kind, name, bytes }: { kind: MemoryKind; name: string; bytes: number }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span aria-hidden className={`h-[9px] w-[9px] shrink-0 rounded-[3px] ${KIND_COLOR[kind]}`} />
      <span className="min-w-0 break-words text-muted-foreground">{name}</span>
      <span className="shrink-0 tabular-nums">{memorySize(bytes, true)}</span>
    </span>
  );
}
