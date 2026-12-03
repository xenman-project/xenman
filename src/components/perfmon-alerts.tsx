"use client";

// Performance alerts of a VM, host or SR and the pool's alert e-mail, as
// XenCenter's Properties > Alerts and Email Options (lib/xen-perfmon.ts).
// XenServer watches the values itself and raises the alerts, which appear
// under Notifications like any other.

import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, Loader2, Mail } from "lucide-react";
import type { HostConnection } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Kind = "host" | "vm" | "sr";
type AlertId = "cpu" | "network" | "disk" | "memory" | "dom0_memory" | "sr_throughput";
interface AlertSetting {
  id: AlertId;
  enabled: boolean;
  level: number;
  minutes: number;
}
interface AlertsView {
  kind: Kind;
  alerts: AlertSetting[];
  intervalMinutes: number;
}
interface AlertMail {
  enabled: boolean;
  to: string;
  server: string;
  port: number;
  language: string;
}

/** Name, how the level compares, unit and XenCenter's limits, per alert. */
const META: Record<AlertId, { label: string; op: ">" | "<"; unit: string; min: number; max?: number }> = {
  cpu: { label: "CPU usage", op: ">", unit: "%", min: 5, max: 100 },
  network: { label: "Network usage", op: ">", unit: "KB/s", min: 1 },
  disk: { label: "Disk usage", op: ">", unit: "KB/s", min: 1 },
  memory: { label: "Free memory", op: "<", unit: "MB", min: 1 },
  dom0_memory: { label: "Control domain memory usage", op: ">", unit: "%", min: 5, max: 100 },
  sr_throughput: { label: "Storage throughput", op: ">", unit: "KB/s", min: 1 },
};

const LANGUAGES = [
  { code: "en-US", name: "English (United States)" },
  { code: "zh-CN", name: "Chinese (Simplified)" },
  { code: "ja-JP", name: "Japanese (Japan)" },
];

/** A call on the pool's session, stable for as long as the component lives (reads the newest conn). */
function usePoolCall(conn: HostConnection) {
  const connRef = useRef(conn);
  useEffect(() => {
    connRef.current = conn;
  });
  return useCallback(async <T,>(body: Record<string, unknown>): Promise<T> => {
    const c = connRef.current;
    const res = await fetch("/api/xen", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...body,
        host: c.connectedVia || c.host.address,
        port: c.host.port,
        useSsl: c.host.useSsl,
        sessionRef: c.session?.sessionRef,
      }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
    return json as T;
  }, []);
}

/** The alerts of one object in a dialog, read when it opens. */
export function PerfmonAlertsDialog({
  conn,
  kind,
  objectRef,
  name,
  open,
  onOpenChange,
  onSaved,
}: {
  conn: HostConnection;
  kind: Kind;
  objectRef: string;
  name: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: (view: AlertsView) => void;
}) {
  const call = usePoolCall(conn);
  const [draft, setDraft] = useState<AlertsView | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const t = setTimeout(() => {
      setDraft(null);
      setError(null);
      call<AlertsView>({ action: "perfmon_get", kind, ref: objectRef })
        .then((v) => !cancelled && setDraft(v))
        .catch((e) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [open, call, kind, objectRef]);

  const setAlert = (id: AlertId, change: Partial<AlertSetting>) =>
    setDraft((d) => (d ? { ...d, alerts: d.alerts.map((a) => (a.id === id ? { ...a, ...change } : a)) } : d));

  async function save() {
    if (!draft) return;
    setSaving(true);
    setError(null);
    try {
      await call({ action: "perfmon_set", kind, ref: objectRef, name, alerts: draft.alerts, intervalMinutes: draft.intervalMinutes });
      onSaved?.(draft);
      onOpenChange(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Bell className="h-4 w-4" /> Alerts: {name}
          </DialogTitle>
          <DialogDescription>An alert is raised when a value stays beyond its level for the time set.</DialogDescription>
        </DialogHeader>
        {!draft && !error && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading
          </p>
        )}
        {draft && (
          <div className="space-y-3 text-sm">
            {draft.alerts.map((a) => {
              const m = META[a.id];
              return (
                <div key={a.id} className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 sm:flex-nowrap">
                  <Switch id={`al-${a.id}`} checked={a.enabled} onCheckedChange={(v) => setAlert(a.id, { enabled: v })} />
                  <Label htmlFor={`al-${a.id}`} className="min-w-0 flex-1">
                    {m.label} {m.op}
                  </Label>
                  <Input
                    type="number"
                    aria-label={`${m.label} level`}
                    className="h-8 w-24"
                    min={m.min}
                    max={m.max}
                    value={a.level}
                    disabled={!a.enabled}
                    onChange={(e) => setAlert(a.id, { level: Number(e.target.value) })}
                  />
                  <span className="w-10 text-muted-foreground">{m.unit}</span>
                  <span className="text-muted-foreground">for</span>
                  <Input
                    type="number"
                    aria-label={`${m.label} minutes`}
                    className="h-8 w-16"
                    min={1}
                    max={60}
                    value={a.minutes}
                    disabled={!a.enabled}
                    onChange={(e) => setAlert(a.id, { minutes: Number(e.target.value) })}
                  />
                  <span className="text-muted-foreground">min</span>
                </div>
              );
            })}
            <div className="flex flex-wrap items-center gap-2 px-1 pt-1">
              <Label htmlFor="al-interval" className="font-normal">
                Alert repeat interval
              </Label>
              <Input
                id="al-interval"
                type="number"
                className="h-8 w-24"
                min={5}
                max={86400}
                value={draft.intervalMinutes}
                onChange={(e) => setDraft({ ...draft, intervalMinutes: Number(e.target.value) })}
              />
              <span className="text-muted-foreground">min</span>
            </div>
          </div>
        )}
        {error && <p className="text-sm text-red-500">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={save} disabled={!draft || saving}>
            {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A button beside Edit graphs that opens the alerts of a VM or host. */
export function PerfmonAlertsButton({
  conn,
  kind,
  objectRef,
  name,
}: {
  conn: HostConnection;
  kind: "host" | "vm";
  objectRef: string;
  name: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <Bell className="h-4 w-4" />
        Alerts
      </Button>
      <PerfmonAlertsDialog conn={conn} kind={kind} objectRef={objectRef} name={name} open={open} onOpenChange={setOpen} />
    </>
  );
}

/** A button beside Edit graphs that opens the pool's alert e-mail (XenCenter's Email Options). */
export function AlertMailButton({ conn }: { conn: HostConnection }) {
  const call = usePoolCall(conn);
  const [draft, setDraft] = useState<AlertMail | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function openDialog() {
    setError(null);
    setLoading(true);
    try {
      setDraft(await call<AlertMail>({ action: "alert_mail_get" }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  async function save() {
    if (!draft) return;
    setSaving(true);
    setError(null);
    try {
      await call({ action: "alert_mail_set", mail: draft });
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <Button size="sm" variant="outline" onClick={() => void openDialog()} disabled={loading} title={error ?? undefined}>
        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Bell className="h-4 w-4" />}
        Alerts
      </Button>
      <Dialog open={draft !== null} onOpenChange={(o) => !o && setDraft(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Mail className="h-4 w-4" /> E-Mail Notifications
            </DialogTitle>
            <DialogDescription>
              The pool&apos;s hosts send performance alerts to this address. They must reach the SMTP server.
            </DialogDescription>
          </DialogHeader>
          {draft && (
            <div className="space-y-4 text-sm">
              <div className="flex items-center gap-2">
                <Switch id="am-on" checked={draft.enabled} onCheckedChange={(v) => setDraft({ ...draft, enabled: v })} />
                <Label htmlFor="am-on">Send alert e-mails</Label>
              </div>
              <div className={`grid gap-3 sm:grid-cols-[1fr_6rem] ${draft.enabled ? "" : "opacity-50"}`}>
                <div className="grid gap-1.5 sm:col-span-2">
                  <Label htmlFor="am-to">E-mail address</Label>
                  <Input id="am-to" type="email" value={draft.to} disabled={!draft.enabled} onChange={(e) => setDraft({ ...draft, to: e.target.value })} />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="am-server">SMTP server</Label>
                  <Input id="am-server" value={draft.server} disabled={!draft.enabled} onChange={(e) => setDraft({ ...draft, server: e.target.value })} />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="am-port">Port</Label>
                  <Input id="am-port" type="number" value={draft.port} disabled={!draft.enabled} onChange={(e) => setDraft({ ...draft, port: Number(e.target.value) })} />
                </div>
                <div className="grid gap-1.5 sm:col-span-2">
                  <Label>Language</Label>
                  <Select value={draft.language} onValueChange={(v) => setDraft({ ...draft, language: v })} disabled={!draft.enabled}>
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      {LANGUAGES.map((l) => (
                        <SelectItem key={l.code} value={l.code}>
                          {l.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              {error && <p className="text-red-500">{error}</p>}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDraft(null)}>
              Cancel
            </Button>
            <Button onClick={save} disabled={saving}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
