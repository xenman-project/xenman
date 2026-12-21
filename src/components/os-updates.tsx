"use client";

import { useDates } from "@/context/date-format-context";
import { formatDateTime, type DateFormat } from "@/lib/date-format";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Bell,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Globe,
  Power,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { InstallLog } from "@/components/os-install-log";
import { SettingRow } from "@/components/setting-row";
import { RestartOverlay } from "@/components/restart-overlay";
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

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/**
 * What the appliance applies while no policy has been written yet -- the
 * DEFAULTS in appliance/os-policy.js. Only the starting point of the editor:
 * saving sends a complete policy, and the root side validates it.
 */
const DEFAULT_POLICY = {
  mode: "window",
  days: ["Sun"],
  time: "02:00",
  timezone: "Europe/Berlin",
  rebootInWindow: false,
} as const;

/** How long a request may wait for the root side before the card says so. */
const REQUEST_PICKUP_MS = 60_000;

interface Policy {
  mode: "window" | "manual";
  days: string[];
  time: string;
  timezone: string;
  rebootInWindow: boolean;
}

interface PendingPackage {
  name: string;
  from: string | null;
  to: string;
}

interface RequestResult {
  id: string | null;
  action: string | null;
  state: "running" | "done" | "failed";
  message: string;
}

interface Reminders {
  alert: { level: "none" | "warn" | "critical"; message: string | null; days: number };
  thresholds: { warnDays: number; criticalDays: number };
  settings: { enabled: boolean; emailAdmins: boolean };
  mail: { smtpConfigured: boolean; adminsWithEmail: number };
}

interface ProxyInfo {
  host: string;
  port: number;
  username: string | null;
  hasPassword: boolean;
}

interface ProxyDraft {
  host: string;
  port: string;
  username: string;
  password: string;
}

interface OsState {
  appliance: boolean;
  policy?: Policy | null;
  status?: {
    lastRun?: string;
    lastCheck?: string;
    outcome?: "installed" | "nothing" | "failed";
    packages?: string[];
    deferred?: string;
  } | null;
  pending?: PendingPackage[] | null;
  listsUpdatedAt?: string | null;
  proxy?: ProxyInfo | null;
  installLog?: boolean;
  reboot?: { required: boolean; packages: string[] };
  boot?: { bootId: string | null; kernel: string | null };
  nextRun?: string | null;
  request?: RequestResult | null;
  requestPending?: boolean;
}

function describe(policy: {
  mode: Policy["mode"];
  days: readonly string[];
  time: string;
  timezone: string;
}): string {
  if (policy.mode === "manual") return "Manual, updates are installed only on request";
  const days = policy.days.length === 7 ? "Every day" : `Every ${policy.days.join(", ")}`;
  return `${days} at ${policy.time} (${policy.timezone})`;
}

function when(iso: string | undefined, fmt: DateFormat): string | null {
  return iso ? formatDateTime(iso, fmt) : null;
}

/** A moment shown in the window's own zone, the way the window itself is set. */
function inZone(iso: string, timezone: string, fmt: DateFormat): string {
  try {
    const weekday = new Date(iso).toLocaleDateString(fmt === "iso" ? "en-US" : fmt, { weekday: "short", timeZone: timezone });
    return `${weekday} ${formatDateTime(iso, fmt, { seconds: false, timeZone: timezone })} (${timezone})`;
  } catch {
    return formatDateTime(iso, fmt);
  }
}

export function OsUpdates() {
  const { format: dateFmt } = useDates();
  const [data, setData] = useState<OsState | null>(null);
  // Set while the appliance is restarting at our request, so the dropped
  // connection reads as expected rather than as an error.
  const [restarting, setRestarting] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  // What the restart page compares against: the boot and kernel before it.
  const [restartFrom, setRestartFrom] = useState<{
    bootId: string | null;
    kernelBefore: string | null;
    kernelExpected: string | null;
    requestId: string | null;
  } | null>(null);
  const [submittedId, setSubmittedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Policy | null>(null);
  const [confirm, setConfirm] = useState<"install" | "reboot" | null>(null);
  // Set when a request has gone unanswered too long: the root side is not
  // picking it up, and spinning on would only hide that.
  const [stale, setStale] = useState(false);
  const submitted = useRef<{ id: string | null; at: number } | null>(null);
  const [reminders, setReminders] = useState<Reminders | null>(null);
  const [proxyDraft, setProxyDraft] = useState<ProxyDraft | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [showPackages, setShowPackages] = useState(false);
  const [remindersOpen, setRemindersOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/os-update", { cache: "no-store" });
      if (!res.ok) {
        if (res.status === 403) setData({ appliance: false });
        return;
      }
      const next: OsState = await res.json();
      setData(next);
      if (next.appliance) {
        const r = await fetch("/api/os-update/alert", { cache: "no-store" });
        if (r.ok) setReminders(await r.json());
      }
      setUnreachable(false);
      if (!next.reboot?.required) setRestarting(false);
      const mine = submitted.current;
      setStale(
        Boolean(
          mine &&
            next.requestPending &&
            next.request?.id !== mine.id &&
            Date.now() - mine.at > REQUEST_PICKUP_MS,
        ),
      );
    } catch {
      setUnreachable(true);
    }
  }, []);

  // Started from a timer, not the effect body: setState inside an effect
  // cascades renders.
  useEffect(() => {
    const timer = setTimeout(load, 0);
    return () => clearTimeout(timer);
  }, [load]);

  const busy = Boolean(data?.requestPending) || restarting || unreachable;
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(load, 2000);
    return () => clearInterval(timer);
  }, [busy, load]);

  const timezones = useMemo(() => {
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    return intl.supportedValuesOf?.("timeZone") ?? [];
  }, []);

  if (!data || !data.appliance) return null;

  const policy = data.policy ?? null;
  const pending = data.pending;
  const result = data.request && data.request.id === submittedId ? data.request : null;
  // An installation started here is followed live, and its log stays open.
  const installResult = result?.action === "install-now" ? result : null;

  async function submit(url: string, body?: unknown) {
    setError(null);
    const res = await fetch(url, {
      method: "POST",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(json.error ?? "The request failed");
      return false;
    }
    setSubmittedId(json.id ?? null);
    submitted.current = { id: json.id ?? null, at: Date.now() };
    setStale(false);
    setData((prev) => (prev ? { ...prev, requestPending: true } : prev));
    return true;
  }

  function startEditing() {
    setDraft(policy ? { ...policy } : { ...DEFAULT_POLICY, days: [...DEFAULT_POLICY.days] });
    setEditing(true);
  }

  async function save() {
    if (!draft) return;
    if (draft.mode === "window" && draft.days.length === 0) {
      setError("Choose at least one weekday");
      return;
    }
    if (await submit("/api/os-update/policy", draft)) setEditing(false);
  }

  function editProxy() {
    const p = data?.proxy;
    setProxyDraft({
      host: p?.host ?? "",
      port: p ? String(p.port) : "8080",
      username: p?.username ?? "",
      password: "",
    });
  }

  async function saveProxy(remove = false) {
    if (!proxyDraft) return;
    const proxy = remove
      ? null
      : {
          host: proxyDraft.host.trim(),
          port: Number(proxyDraft.port),
          ...(proxyDraft.username ? { username: proxyDraft.username } : {}),
          ...(proxyDraft.username && proxyDraft.password ? { password: proxyDraft.password } : {}),
        };
    if (await submit("/api/os-update/proxy", { proxy })) setProxyDraft(null);
  }

  async function saveReminders(change: { enabled?: boolean; emailAdmins?: boolean }) {
    setError(null);
    const res = await fetch("/api/os-update/alert", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(change),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(json.error ?? "Could not save the setting");
      return;
    }
    setReminders((prev) => (prev ? { ...prev, settings: json.settings } : prev));
    // Let the banner follow at once instead of at its next poll.
    window.dispatchEvent(new Event("xenman-os-alert-changed"));
  }

  async function confirmed() {
    const action = confirm;
    setConfirm(null);
    if (action === "install") await submit("/api/os-update/install");
    if (action === "reboot") {
      const before = data?.boot;
      // Debian names each kernel package after its version: linux-image-6.12.111+deb13-amd64.
      const kernelPackage = data?.reboot?.packages.find((p) => /^linux-image-\d/.test(p));
      if (await submit("/api/os-update/reboot")) {
        setRestarting(true);
        setRestartFrom({
          bootId: before?.bootId ?? null,
          kernelBefore: before?.kernel ?? null,
          kernelExpected: kernelPackage ? kernelPackage.replace(/^linux-image-/, "") : null,
          requestId: submitted.current?.id ?? null,
        });
      }
    }
  }

  const toggleDay = (day: string) =>
    setDraft((d) =>
      d ? { ...d, days: d.days.includes(day) ? d.days.filter((x) => x !== day) : [...d.days, day] } : d,
    );

  const pendingCount = pending?.length ?? 0;
  const schedule = policy ?? DEFAULT_POLICY;
  const lastRunText = data.status?.lastRun
    ? `${when(data.status.lastRun, dateFmt)} · ${
        data.status.outcome === "installed"
          ? `${data.status.packages?.length ?? 0} package${(data.status.packages?.length ?? 0) === 1 ? "" : "s"} installed`
          : data.status.outcome === "failed"
            ? "failed"
            : "nothing to install"
      }`
    : "Not run yet";
  const scheduleText =
    describe(schedule) +
    (schedule.mode === "window" ? (schedule.rebootInWindow ? " · restarts automatically" : " · no automatic restart") : "") +
    (policy ? "" : " (default)");
  const proxyText = data.proxy
    ? `${data.proxy.host}:${data.proxy.port}${data.proxy.username ? ` as ${data.proxy.username}` : ""}`
    : "Direct connection";
  const remindersText = !reminders
    ? "Not available"
    : !reminders.settings.enabled
      ? "Off"
      : `On${reminders.settings.emailAdmins ? " · email to administrators" : ""}`;

  const fact = (label: string, value: ReactNode) => (
    <div className="flex gap-3">
      <dt className="w-24 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{value}</dd>
    </div>
  );
  const errorBox = error && (
    <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm">
      <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
      <p>{error}</p>
    </div>
  );

  return (
    <>
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1.5">
              <CardTitle className="text-base flex items-center gap-2">
                <ShieldCheck className="h-4 w-4" />
                Security Updates
              </CardTitle>
              <CardDescription>Debian security updates for the appliance. Hosts and VMs are not affected.</CardDescription>
            </div>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => submit("/api/os-update/check")} disabled={busy}>
                <RefreshCw className="mr-2 h-4 w-4" /> Check now
              </Button>
              <Button size="sm" onClick={() => setConfirm("install")} disabled={busy || pendingCount === 0}>
                Install now
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-5 text-sm">
          {(restarting || unreachable) && (
            <div className="flex items-center gap-2">
              <RefreshCw className="h-4 w-4 animate-spin" />
              <span>
                {restarting
                  ? "The appliance is restarting. This page reconnects automatically."
                  : "The appliance is not responding. Retrying."}
              </span>
            </div>
          )}

          {/* ── status ─────────────────────────────────────────────────── */}
          <div className="grid gap-4 rounded-md border p-4 md:grid-cols-[minmax(0,14rem)_1fr]">
            <div className="space-y-2">
              {pending === null ? (
                <p className="flex items-center gap-2 font-medium text-muted-foreground">
                  <AlertTriangle className="h-4 w-4" /> Status unknown
                </p>
              ) : pendingCount === 0 ? (
                <p className="flex items-center gap-2 font-medium text-green-700 dark:text-green-400">
                  <CheckCircle2 className="h-4 w-4" /> No updates pending
                </p>
              ) : (
                <p className="flex items-center gap-2 font-medium text-amber-700 dark:text-amber-400">
                  <AlertTriangle className="h-4 w-4" /> {pendingCount} update{pendingCount === 1 ? "" : "s"} pending
                </p>
              )}
              {pendingCount > 0 && (
                <button
                  type="button"
                  onClick={() => setShowPackages((v) => !v)}
                  className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                >
                  {showPackages ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  {showPackages ? "Hide packages" : `Show packages (${pendingCount})`}
                </button>
              )}
            </div>
            <dl className="space-y-1">
              {fact(
                schedule.mode === "window" ? "Next window" : "Installation",
                schedule.mode === "window"
                  ? data.nextRun
                    ? inZone(data.nextRun, schedule.timezone, dateFmt)
                    : "Not scheduled"
                  : "Manual",
              )}
              {fact(
                "Last run",
                <span className={data.status?.outcome === "failed" ? "text-destructive" : undefined}>
                  {lastRunText}
                  {data.installLog && !installResult && (
                    <button
                      type="button"
                      onClick={() => setShowLog((v) => !v)}
                      className="ml-2 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                    >
                      {showLog ? "Hide log" : "Show log"}
                    </button>
                  )}
                </span>,
              )}
              {fact(
                "Last check",
                <>
                  {data.listsUpdatedAt ? when(data.listsUpdatedAt, dateFmt) : "Not checked yet"}
                  <span className="text-muted-foreground"> · checked daily</span>
                </>,
              )}
              {data.status?.deferred && fact("Deferred", data.status.deferred)}
            </dl>
            {showPackages && pending && pending.length > 0 && (
              <ul className="divide-y rounded-md border md:col-span-2">
                {pending.map((p) => (
                  <li key={p.name} className="flex justify-between gap-4 px-3 py-1.5 text-xs">
                    <span className="font-mono">{p.name}</span>
                    <span className="font-mono text-muted-foreground">{p.from ? `${p.from} → ${p.to}` : `${p.to} (new)`}</span>
                  </li>
                ))}
              </ul>
            )}
            {showLog && !installResult && (
              <div className="md:col-span-2">
                <InstallLog live={false} />
              </div>
            )}
          </div>

          {/* ── restart ────────────────────────────────────────────────── */}
          {data.reboot?.required && !restarting && (
            <div className="flex flex-wrap items-center gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
              <div className="min-w-0 flex-1">
                <p className="font-medium">Restart required</p>
                <p className="text-muted-foreground">
                  {data.reboot.packages.length > 0
                    ? `Installed updates for ${data.reboot.packages.join(", ")} take effect after a restart.`
                    : "Installed updates for the kernel or libraries take effect after a restart."}
                </p>
              </div>
              <Button size="sm" variant="outline" onClick={() => setConfirm("reboot")} disabled={busy}>
                <Power className="mr-2 h-4 w-4" /> Restart now
              </Button>
            </div>
          )}

          {/* ── what happened ──────────────────────────────────────────── */}
          {data.requestPending && !result && !stale && (
            <p className="flex items-center gap-2 text-muted-foreground">
              <RefreshCw className="h-4 w-4 animate-spin" /> Processing the request
            </p>
          )}
          {stale && (
            <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
              <p>
                The appliance has not picked up the request within a minute. Its service may not be running. To start
                it, run <code>systemctl enable --now xenman-os-request.path</code> on the console.
              </p>
            </div>
          )}
          {installResult && <InstallLog live={installResult.state === "running"} />}
          {result && (
            <div
              className={`flex items-start gap-2 rounded-md border p-3 ${
                result.state === "failed" ? "border-destructive/40 bg-destructive/10" : "border-green-600/40 bg-green-600/10"
              }`}
            >
              {result.state === "running" ? (
                <RefreshCw className="mt-0.5 h-4 w-4 shrink-0 animate-spin" />
              ) : result.state === "failed" ? (
                <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
              ) : (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green-600" />
              )}
              <p>{result.message}</p>
            </div>
          )}
          {!editing && !proxyDraft && !remindersOpen && errorBox}

          {/* ── settings ───────────────────────────────────────────────── */}
          <section>
            <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">Settings</h3>
            <div className="-mx-3 space-y-0.5">
              <SettingRow icon={CalendarClock} label="Schedule" value={scheduleText} onAction={startEditing} disabled={busy} />
              <SettingRow icon={Globe} label="Proxy" value={proxyText} onAction={editProxy} disabled={busy} />
              {reminders && (
                <SettingRow
                  icon={Bell}
                  label="Reminders"
                  value={remindersText}
                  tone={reminders.settings.enabled ? "on" : "off"}
                  onAction={() => setRemindersOpen(true)}
                  disabled={busy}
                />
              )}
            </div>
          </section>
        </CardContent>
      </Card>

      {/* ── schedule dialog ─────────────────────────────────────────── */}
      <Dialog open={editing && draft !== null} onOpenChange={(open) => !open && setEditing(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CalendarClock className="h-4 w-4" /> Update Schedule
            </DialogTitle>
            <DialogDescription>When security updates are installed.</DialogDescription>
          </DialogHeader>
          {draft && (
            <div className="space-y-4 text-sm">
              <div className="flex gap-2">
                <Button size="sm" variant={draft.mode === "window" ? "default" : "outline"} onClick={() => setDraft({ ...draft, mode: "window" })}>
                  Maintenance window
                </Button>
                <Button size="sm" variant={draft.mode === "manual" ? "default" : "outline"} onClick={() => setDraft({ ...draft, mode: "manual" })}>
                  Manual
                </Button>
              </div>
              {draft.mode === "manual" ? (
                <p className="text-muted-foreground">Updates are installed only when you select Install now.</p>
              ) : (
                <>
                  <div className="space-y-2">
                    <Label>Days</Label>
                    <div className="flex flex-wrap gap-1">
                      {WEEKDAYS.map((day) => (
                        <Button key={day} size="sm" variant={draft.days.includes(day) ? "default" : "outline"} onClick={() => toggleDay(day)}>
                          {day}
                        </Button>
                      ))}
                      <Button size="sm" variant="ghost" onClick={() => setDraft({ ...draft, days: [...WEEKDAYS] })}>
                        Every day
                      </Button>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-4">
                    <div className="space-y-1">
                      <Label htmlFor="os-window-time">Time</Label>
                      <Input id="os-window-time" type="time" className="w-32" value={draft.time} onChange={(e) => setDraft({ ...draft, time: e.target.value })} />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="os-window-tz">Time zone</Label>
                      <select
                        id="os-window-tz"
                        className="h-9 rounded-md border bg-transparent px-2 text-sm"
                        value={draft.timezone}
                        onChange={(e) => setDraft({ ...draft, timezone: e.target.value })}
                      >
                        {[draft.timezone, ...timezones.filter((t) => t !== draft.timezone)].map((tz) => (
                          <option key={tz} value={tz}>
                            {tz}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <Switch id="os-window-reboot" checked={draft.rebootInWindow} onCheckedChange={(v) => setDraft({ ...draft, rebootInWindow: v })} />
                      <Label htmlFor="os-window-reboot">Restart automatically if required</Label>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Some updates, such as a new kernel, take effect only after a restart. When this is on, the appliance
                      restarts within the window. When it is off, you restart it yourself. Hosts and VMs are not affected.
                    </p>
                  </div>
                </>
              )}
              {errorBox}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button onClick={save} disabled={busy}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── proxy dialog ────────────────────────────────────────────── */}
      <Dialog open={proxyDraft !== null} onOpenChange={(open) => !open && setProxyDraft(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Globe className="h-4 w-4" /> Proxy Server
            </DialogTitle>
            <DialogDescription>Used to download Debian updates and new XenMan releases. The connection is tested after saving.</DialogDescription>
          </DialogHeader>
          {proxyDraft && (
            <div className="space-y-4 text-sm">
              <div className="flex flex-wrap gap-4">
                <div className="min-w-48 flex-1 space-y-1">
                  <Label htmlFor="os-proxy-host">Host</Label>
                  <Input id="os-proxy-host" placeholder="proxy.example.com" value={proxyDraft.host} onChange={(e) => setProxyDraft({ ...proxyDraft, host: e.target.value })} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="os-proxy-port">Port</Label>
                  <Input id="os-proxy-port" inputMode="numeric" className="w-24" value={proxyDraft.port} onChange={(e) => setProxyDraft({ ...proxyDraft, port: e.target.value })} />
                </div>
              </div>
              <div className="flex flex-wrap gap-4">
                <div className="min-w-40 flex-1 space-y-1">
                  <Label htmlFor="os-proxy-user">Login (optional)</Label>
                  <Input id="os-proxy-user" autoComplete="off" value={proxyDraft.username} onChange={(e) => setProxyDraft({ ...proxyDraft, username: e.target.value })} />
                </div>
                <div className="min-w-40 flex-1 space-y-1">
                  <Label htmlFor="os-proxy-password">Password (optional)</Label>
                  <Input
                    id="os-proxy-password"
                    type="password"
                    autoComplete="new-password"
                    placeholder={data.proxy?.hasPassword && proxyDraft.username === data.proxy.username ? "unchanged" : ""}
                    disabled={!proxyDraft.username}
                    value={proxyDraft.password}
                    onChange={(e) => setProxyDraft({ ...proxyDraft, password: e.target.value })}
                  />
                </div>
              </div>
              {errorBox}
            </div>
          )}
          <DialogFooter>
            {data.proxy && (
              <Button variant="outline" className="sm:mr-auto" onClick={() => saveProxy(true)} disabled={busy}>
                Remove proxy
              </Button>
            )}
            <Button variant="outline" onClick={() => setProxyDraft(null)}>
              Cancel
            </Button>
            <Button onClick={() => saveProxy()} disabled={busy || !proxyDraft?.host.trim()}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── reminders dialog ────────────────────────────────────────── */}
      <Dialog open={remindersOpen && reminders !== null} onOpenChange={setRemindersOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reminders</DialogTitle>
            <DialogDescription>Notices for administrators when security updates are overdue.</DialogDescription>
          </DialogHeader>
          {reminders && (
            <div className="space-y-4 text-sm">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Switch id="os-remind" checked={reminders.settings.enabled} onCheckedChange={(enabled) => saveReminders({ enabled })} />
                  <Label htmlFor="os-remind">Show reminders for overdue updates</Label>
                </div>
                <p className="text-xs text-muted-foreground">
                  After {reminders.thresholds.warnDays} days, administrators see a notice on every page. After{" "}
                  {reminders.thresholds.criticalDays} days, it turns red and cannot be dismissed.
                </p>
              </div>
              {reminders.settings.enabled && (
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <Switch id="os-remind-email" checked={reminders.settings.emailAdmins} onCheckedChange={(emailAdmins) => saveReminders({ emailAdmins })} />
                    <Label htmlFor="os-remind-email">Email administrators</Label>
                  </div>
                  {reminders.settings.emailAdmins && (
                    <p className="text-xs text-muted-foreground">
                      Sent when the notice appears and when it turns red, then weekly.
                      {!reminders.mail.smtpConfigured && " No mail server is configured. Set one up under Settings > Mail & Logging."}
                      {reminders.mail.smtpConfigured && reminders.mail.adminsWithEmail === 0 && " No administrator has an email address."}
                      {reminders.mail.smtpConfigured &&
                        reminders.mail.adminsWithEmail > 0 &&
                        ` Recipients: ${reminders.mail.adminsWithEmail} administrator${reminders.mail.adminsWithEmail === 1 ? "" : "s"}.`}
                    </p>
                  )}
                </div>
              )}
              {reminders.settings.enabled && reminders.alert.level !== "none" && reminders.alert.message && (
                <p className={reminders.alert.level === "critical" ? "text-red-600 dark:text-red-400" : "text-amber-700 dark:text-amber-400"}>
                  {reminders.alert.message}.
                </p>
              )}
              {errorBox}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setRemindersOpen(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {restartFrom && (
        <RestartOverlay
          {...restartFrom}
          onFailed={(message) => {
            setRestartFrom(null);
            setRestarting(false);
            setError(message);
          }}
        />
      )}

      <AlertDialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm === "reboot" ? "Restart the appliance?" : "Install security updates now?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm === "reboot"
                ? "XenMan is unavailable for about a minute. Hosts and VMs are not affected."
                : `This installs ${pending?.length ?? 0} package(s) now, outside the maintenance window. The action is recorded in the audit log.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirmed}>
              {confirm === "reboot" ? "Restart" : "Install"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
