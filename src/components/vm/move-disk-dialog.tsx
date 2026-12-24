"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import type { HostConnection } from "@/lib/types";
import type { MovePlan } from "@/lib/vdi-move";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { xenNet } from "@/components/networking/host-networking";
import { useTask } from "@/context/task-context";

/** XenCenter's Move Virtual Disk (lib/vdi-move.ts): the SR to move it to. */
export function MoveDiskDialog({
  conn,
  hostId,
  vmRef,
  vdiRef,
  diskName,
  onClose,
}: {
  conn: HostConnection;
  hostId: string;
  vmRef: string;
  vdiRef: string;
  diskName: string;
  onClose: () => void;
}) {
  const { addTask } = useTask();
  const [plan, setPlan] = useState<MovePlan | null>(null);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [srRef, setSrRef] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sessionRef = conn.session?.sessionRef;
  const read = useCallback(
    () => xenNet(conn, { action: "vdi_move_check", vmRef, vdiRef }) as Promise<{ blocked: string | null; plan: MovePlan }>,
    // The connection is a new object at every refresh of the pool: read once, then by Rescan.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionRef, vmRef, vdiRef],
  );
  const take = (res: { blocked: string | null; plan: MovePlan }) => {
    setPlan(res.plan);
    setBlocked(res.blocked);
    // After a rescan: keep the choice while the SR can still take the disk.
    setSrRef((cur) => (cur && res.plan.srs.some((s) => s.ref === cur && s.enabled) ? cur : res.plan.defaultSr));
  };

  useEffect(() => {
    let gone = false;
    read()
      .then((res) => !gone && take(res))
      .catch((e) => !gone && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      gone = true;
    };
  }, [read]);

  async function rescan() {
    if (!plan) return;
    setScanning(true);
    setError(null);
    try {
      await Promise.all(plan.srs.map((s) => xenNet(conn, { action: "sr_scan", srRef: s.ref }).catch(() => {})));
      take(await read());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setScanning(false);
    }
  }

  async function move() {
    setBusy(true);
    setError(null);
    try {
      const res = await xenNet(conn, { action: "vdi_move", vmRef, vdiRef, srRef });
      const to = plan?.srs.find((s) => s.ref === srRef)?.name ?? "?";
      addTask({
        taskRef: res.taskRef,
        hostId,
        type: "vdi_move",
        // MigrateVirtualDiskAction's title.
        label: `Moving Virtual Disk '${diskName}' from SR '${plan?.from}' to SR '${to}'`,
        description: "Move disk",
        meta: { vmRef, vdiRef },
      });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Move Virtual Disk</DialogTitle>
          <DialogDescription className="break-words">
            {plan ? `Move '${diskName}' (${plan.size}) from '${plan.from}' to this storage repository:` : diskName}
          </DialogDescription>
        </DialogHeader>

        {!plan && !error && (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading…
          </div>
        )}

        {plan && (
          <div className="min-w-0 space-y-3 text-sm">
            {blocked && <p className="rounded-md bg-amber-500/10 px-3 py-2 text-amber-700 dark:text-amber-400">{blocked}</p>}
            <div className={`max-h-64 overflow-y-auto rounded-md border ${blocked ? "pointer-events-none opacity-50" : ""}`}>
              {plan.srs.length === 0 && <p className="px-3 py-2 text-xs text-muted-foreground">No storage repository can take the disk.</p>}
              {plan.srs.map((s) => (
                <button
                  key={s.ref}
                  type="button"
                  disabled={!s.enabled || !!blocked}
                  aria-pressed={srRef === s.ref}
                  onClick={() => setSrRef(s.ref)}
                  className={`flex w-full flex-wrap items-center justify-between gap-x-3 border-b px-3 py-1.5 text-left last:border-b-0 ${
                    srRef === s.ref ? "bg-primary/10" : "hover:bg-muted/60"
                  } ${s.enabled ? "" : "cursor-not-allowed opacity-50"}`}
                >
                  <span className="min-w-0 break-words">{s.name}</span>
                  <span className="text-xs text-muted-foreground">{s.description}</span>
                </button>
              ))}
            </div>
            <Button type="button" variant="outline" size="sm" onClick={rescan} disabled={scanning || busy || plan.srs.length === 0}>
              <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${scanning ? "animate-spin" : ""}`} />
              Rescan
            </Button>
            <p className="text-xs text-muted-foreground">Snapshots of the disk move with it and need space there too.</p>
          </div>
        )}

        {error && <p className="text-sm text-red-600">{error}</p>}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={move} disabled={!plan || !!blocked || !srRef || busy || scanning}>
            {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
            Move
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
