"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Crown, RefreshCw, Upload, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

interface PlanHost {
  ref: string;
  name: string;
  isCoordinator: boolean;
  from: string;
  steps: { kind: string; label: string }[];
}

interface Plan {
  hosts: PlanHost[];
  blockers: string[];
  warnings: string[];
  poolName: string;
  target: string | null;
  eua: string[];
  mail?: { smtpConfigured: boolean; adminsWithEmail: number };
}

type Method = "http" | "nfs" | "ftp";
const EXAMPLE: Record<Method, string> = { http: "www.example.com/", nfs: "server:path/", ftp: "ftp.example.com/" };
const PAGES = ["Before You Start", "Upgrade Mode", "Upgrade Options", "Pre-checks"] as const;
const PRECHECKS = 3;

interface Pack {
  id: string;
  name: string;
  size: number;
}

const sizeText = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${(n / 1024 ** 2).toFixed(1)} MB`);

/**
 * XenCenter's Rolling Pool Upgrade wizard for one pool: Before You Start,
 * Upgrade Mode, Upgrade Options, Pre-checks. Once started, the upgrade runs in
 * XenMan and its progress shows on the pool's Updates tab. A supplemental pack
 * chosen under Upgrade Options is uploaded to XenMan right away and kept there
 * until the upgrade installs it.
 */
export function RollingUpgradeDialog({
  open,
  onOpenChange,
  hostId,
  poolName,
  onStarted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  poolName: string;
  onStarted: () => void;
}) {
  const [page, setPage] = useState(0);
  const [mode, setMode] = useState<"automatic" | "manual">("automatic");
  const [method, setMethod] = useState<Method>("http");
  const [location, setLocation] = useState("");
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [mail, setMail] = useState(true);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [checking, setChecking] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [suppOn, setSuppOn] = useState(false);
  const [pack, setPack] = useState<Pack | null>(null);
  const [sent, setSent] = useState<number | null>(null);
  const [total, setTotal] = useState(0);
  const [packError, setPackError] = useState<string | null>(null);
  const xhr = useRef<XMLHttpRequest | null>(null);
  // The pack goes with the upgrade once it started; otherwise it is discarded with the wizard.
  const keepPack = useRef(false);
  useEffect(() => () => xhr.current?.abort(), []);

  const body = (dryRun: boolean) =>
    JSON.stringify({
      type: "upgrade",
      hostId,
      mode,
      method,
      location,
      user: method === "nfs" ? "" : user,
      password: method === "nfs" ? "" : password,
      euaAccepted: accepted,
      mail,
      ...(suppOn && pack ? { suppPack: pack.id } : {}),
      dryRun,
    });

  function discardPack(p: Pack | null) {
    if (p) void fetch(`/api/xen-updates/supp-pack?id=${p.id}`, { method: "DELETE" }).catch(() => {});
  }

  /** WizardHelpers.IsValidFile for an ISO, here and on XenMan; the file stays there until the upgrade. */
  function uploadPack(file: File) {
    setPackError(null);
    if (!file.name.toLowerCase().endsWith(".iso")) {
      setPackError("The selected file does not have a valid extension. The valid extension is *.iso.");
      return;
    }
    xhr.current?.abort();
    discardPack(pack);
    setPack(null);
    setSent(0);
    setTotal(file.size);
    const req = new XMLHttpRequest();
    xhr.current = req;
    req.open("POST", `/api/xen-updates/supp-pack?${new URLSearchParams({ hostId, name: file.name })}`);
    req.setRequestHeader("Content-Type", "application/octet-stream");
    req.upload.onprogress = (e) => e.lengthComputable && setSent(e.loaded);
    req.onload = () => {
      xhr.current = null;
      setSent(null);
      let data: { pack?: Pack; error?: string } = {};
      try {
        data = JSON.parse(req.responseText);
      } catch {}
      if (req.status === 200 && data.pack) setPack(data.pack);
      else setPackError(data.error ?? `The upload failed (HTTP ${req.status}).`);
    };
    req.onerror = () => {
      xhr.current = null;
      setSent(null);
      setPackError("The upload was interrupted.");
    };
    req.onabort = () => {
      xhr.current = null;
      setSent(null);
    };
    req.send(file);
  }

  function reset(next: boolean) {
    if (!next) {
      setPage(0);
      setPlan(null);
      setAccepted(false);
      setError(null);
      setPassword("");
      xhr.current?.abort();
      if (!keepPack.current) discardPack(pack);
      keepPack.current = false;
      setPack(null);
      setSuppOn(false);
      setPackError(null);
    }
    onOpenChange(next);
  }

  async function runPrechecks() {
    setPage(PRECHECKS);
    setChecking(true);
    setError(null);
    setPlan(null);
    setAccepted(false);
    try {
      const res = await fetch("/api/xen-updates/jobs", { method: "POST", headers: { "Content-Type": "application/json" }, body: body(true) });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) setError(json.error ?? "Pre-checks could not be completed.");
      else setPlan(json.plan);
    } catch {
      setError("No response from XenMan.");
    } finally {
      setChecking(false);
    }
  }

  async function start() {
    setStarting(true);
    setError(null);
    try {
      const res = await fetch("/api/xen-updates/jobs", { method: "POST", headers: { "Content-Type": "application/json" }, body: body(false) });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json.blockers?.join(" ") ?? json.error ?? "The upgrade could not be started.");
        return;
      }
      keepPack.current = suppOn && !!pack;
      reset(false);
      onStarted();
    } finally {
      setStarting(false);
    }
  }

  // Location typed with its prefix: the method follows it, as in XenCenter.
  function typeLocation(v: string) {
    setLocation(v);
    const m = /^(http|nfs|ftp):\/\//i.exec(v.trim());
    if (m) setMethod(m[1].toLowerCase() as Method);
  }

  const modeReady = mode === "manual" || location.trim() !== "";
  const optionsReady = !suppOn || (pack !== null && sent === null);
  const blocked = !plan || plan.blockers.length > 0 || (plan.eua.length > 0 && !accepted);

  return (
    <Dialog open={open} onOpenChange={reset}>
      <DialogContent className="flex max-h-[90vh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            Rolling Pool Upgrade
            <Badge variant="outline" className="font-normal">
              Experimental
            </Badge>
          </DialogTitle>
          <DialogDescription>
            {PAGES.map((p, i) => (
              <span key={p} className={i === page ? "font-medium text-foreground" : ""}>
                {i > 0 && <span className="mx-1.5 text-muted-foreground">›</span>}
                {p}
              </span>
            ))}
          </DialogDescription>
        </DialogHeader>

        {/* Only the page scrolls: the buttons stay in view, however many hosts. */}
        <div className="-mx-6 min-h-0 flex-1 overflow-y-auto px-6">
          {page === 0 && (
            <div className="space-y-4 text-sm">
              <p>
                A rolling upgrade upgrades all servers in pool {poolName}, one server at a time, in such a way that services and
                resources offered by the pool remain available throughout the upgrade process.
              </p>
              <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <div className="space-y-1">
                  <p className="font-medium">Before you start</p>
                  <p>
                    Before you begin a rolling pool upgrade, it is strongly recommended that you take a backup of the state of your
                    existing pool using the pool-dump-database CLI command (see the XenServer Administrator&apos;s Guide). This ensures
                    that you can revert a partially complete rolling upgrade back to its original state without losing any VM data.
                  </p>
                </div>
              </div>
              <p className="text-muted-foreground">
                Rolling Pool Upgrade is experimental in this version of XenMan. Try it on a test pool before you upgrade a production pool.
              </p>
            </div>
          )}

          {page === 1 && (
            <div className="space-y-4 text-sm">
              <p className="text-muted-foreground">
                Choose how the servers in the pool are upgraded. In both modes, a range of checks is performed before the upgrade begins,
                to ensure that the upgrade can be applied to all servers in the pool.
              </p>
              <label className="flex items-start gap-2">
                <input type="radio" name="rpu-mode" className="mt-1 accent-primary" checked={mode === "automatic"} onChange={() => setMode("automatic")} />
                <span>
                  <span className="font-medium">Automatic Mode: automated upgrade from network install files</span>
                  <span className="block text-muted-foreground">
                    The upgrade is applied automatically to all servers in the pool from install files stored on an HTTP, NFS or FTP server.
                  </span>
                </span>
              </label>
              {mode === "automatic" && (
                <div className="ml-6 space-y-3 rounded-md border p-3">
                  <p className="text-xs font-medium text-muted-foreground">Location of network install files</p>
                  <div className="flex gap-2">
                    <Select value={method} onValueChange={(v) => setMethod(v as Method)}>
                      <SelectTrigger className="w-24 shrink-0">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent position="popper">
                        <SelectItem value="http">HTTP</SelectItem>
                        <SelectItem value="nfs">NFS</SelectItem>
                        <SelectItem value="ftp">FTP</SelectItem>
                      </SelectContent>
                    </Select>
                    <Input value={location} onChange={(e) => typeLocation(e.target.value)} placeholder={EXAMPLE[method]} aria-label="Location" />
                  </div>
                  {method !== "nfs" && (
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor="rpu-user">Username</Label>
                        <Input id="rpu-user" value={user} onChange={(e) => setUser(e.target.value)} autoComplete="off" />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="rpu-pass">Password</Label>
                        <Input id="rpu-pass" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
                      </div>
                    </div>
                  )}
                </div>
              )}
              <label className="flex items-start gap-2">
                <input type="radio" name="rpu-mode" className="mt-1 accent-primary" checked={mode === "manual"} onChange={() => setMode("manual")} />
                <span>
                  <span className="font-medium">Manual Mode: manual upgrade from installation media or PXE</span>
                  <span className="block text-muted-foreground">
                    You apply the upgrade to each server in turn by running the XenServer installer from installation media or PXE network
                    boot and following the installer&apos;s instructions on the server console.
                  </span>
                </span>
              </label>
              <div className="flex items-start gap-2">
                <Switch id="rpu-mail" checked={mail} onCheckedChange={setMail} />
                <Label htmlFor="rpu-mail" className="block leading-snug">
                  Email administrators when the upgrade completes or needs attention
                </Label>
              </div>
            </div>
          )}

          {page === 2 && (
            <div className="space-y-4 text-sm">
              <p className="text-muted-foreground">
                Choose whether you want XenMan to install a supplemental pack from disk after the pool is upgraded. Please note that
                installation will fail if a file incompatible with the XenServer version you have upgraded to is selected.
              </p>
              <label className="flex items-center gap-2">
                <input type="checkbox" className="accent-primary" checked={suppOn} onChange={(e) => setSuppOn(e.target.checked)} />
                Install a supplemental pack from disk
              </label>
              {suppOn && (
                <div className="ml-6 space-y-2">
                  <label className="flex cursor-pointer items-center gap-3 rounded-md border border-dashed px-4 py-4 hover:bg-muted/40">
                    <Upload className="h-5 w-5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 break-all">
                      {sent !== null ? `Uploading to XenMan (${sizeText(sent)} of ${sizeText(total)})` : pack ? `${pack.name} (${sizeText(pack.size)})` : "Choose an ISO file"}
                    </span>
                    <input
                      type="file"
                      accept=".iso"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        e.target.value = "";
                        if (f) uploadPack(f);
                      }}
                    />
                  </label>
                  {packError && <p className="text-destructive">{packError}</p>}
                </div>
              )}
              <p className="text-muted-foreground">Click Run Pre-checks to begin running the upgrade pre-checks.</p>
            </div>
          )}

          {page === PRECHECKS && (
            <div className="space-y-4 text-sm">
              {checking && (
                <p className="flex items-center gap-2 text-muted-foreground">
                  <RefreshCw className="h-4 w-4 animate-spin" /> Running pre-checks
                </p>
              )}
              {plan && !checking && (
                <>
                  {plan.blockers.map((b) => (
                    <div key={b} className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3">
                      <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                      <p className="min-w-0 break-words">{b}</p>
                    </div>
                  ))}
                  {plan.warnings.map((w) => (
                    <div key={w} className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                      <p className="min-w-0 break-words">{w}</p>
                    </div>
                  ))}
                  {plan.blockers.length === 0 && plan.warnings.length === 0 && (
                    <p className="flex items-center gap-2 text-green-700 dark:text-green-500">
                      <CheckCircle2 className="h-4 w-4" /> All pre-checks passed.
                    </p>
                  )}
                  {plan.eua.length > 0 && (
                    <div className="space-y-2 rounded-md border p-3">
                      <p className="font-medium">End User Agreement</p>
                      {plan.eua.length > 1 && (
                        <p className="text-xs text-muted-foreground">More than one EUA was fetched. Read all of them before accepting.</p>
                      )}
                      {plan.eua.map((t, i) => (
                        <pre key={i} className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs">
                          {t}
                        </pre>
                      ))}
                      <label className="flex items-center gap-2">
                        <input type="checkbox" className="accent-primary" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
                        I accept the End User Agreement
                      </label>
                    </div>
                  )}
                  {plan.hosts.map((h, i) => (
                    <div key={h.ref} className="space-y-1">
                      <p className="flex items-center gap-2 font-medium">
                        <span className="text-muted-foreground">{i + 1}.</span>
                        {h.isCoordinator && <Crown className="h-3.5 w-3.5 text-amber-500" />}
                        {h.name}
                        <span className="font-normal text-muted-foreground">
                          {h.from}
                          {!h.steps.some((s) => s.kind === "upgrade") ? " (already upgraded)" : plan.target ? ` → XenServer ${plan.target}` : ""}
                        </span>
                      </p>
                      <ol className="ml-6 list-decimal space-y-0.5 text-muted-foreground">
                        {h.steps.map((s, j) => (
                          <li key={j}>{s.label}</li>
                        ))}
                      </ol>
                    </div>
                  ))}
                  {mail && plan.mail && !plan.mail.smtpConfigured && (
                    <p className="text-xs text-amber-600">No mail server is configured (Settings → Mail &amp; Logging → Mail Server).</p>
                  )}
                  {plan.blockers.length === 0 && (
                    <p className="text-xs text-muted-foreground">
                      The upgrade runs in XenMan and continues if this page is closed. Its progress shows on the pool&apos;s Updates tab.
                    </p>
                  )}
                </>
              )}
              {error && (
                <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3">
                  <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                  <p className="min-w-0 break-words">{error}</p>
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => reset(false)}>
            Cancel
          </Button>
          {page > 0 && (
            <Button variant="outline" onClick={() => setPage(page - 1)} disabled={checking || starting}>
              Previous
            </Button>
          )}
          {page === 0 && <Button onClick={() => setPage(1)}>Next</Button>}
          {page === 1 && (
            <Button onClick={() => setPage(2)} disabled={!modeReady}>
              Next
            </Button>
          )}
          {page === 2 && (
            <Button onClick={runPrechecks} disabled={!optionsReady}>
              Run Pre-checks
            </Button>
          )}
          {page === PRECHECKS && (
            <>
              <Button variant="outline" onClick={runPrechecks} disabled={checking || starting}>
                Check Again
              </Button>
              <Button onClick={start} disabled={blocked || checking || starting}>
                {starting ? "Starting" : "Start Upgrade"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
