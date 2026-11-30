"use client";

// Settings > Security: signing in with Microsoft Entra ID, a row that opens
// its settings in a dialog. The app registration's tenant, client and secret,
// where XenMan is reached (the redirect URI is made from it), and whether
// passwords are left to administrators. The secret is only ever sent, never
// shown again.

import { useEffect, useState } from "react";
import { Check, Copy, KeyRound, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SettingRow } from "@/components/setting-row";

interface View {
  enabled: boolean;
  tenantId: string;
  clientId: string;
  address: string;
  localAdminsOnly: boolean;
  secretSet: boolean;
  redirectUri: string;
  suggestedAddress?: string;
}

export function SsoSettingsCard() {
  const [view, setView] = useState<View | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ enabled: false, tenantId: "", clientId: "", clientSecret: "", address: "", localAdminsOnly: false });
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState(false);

  function formOf(v: View) {
    return {
      enabled: v.enabled,
      tenantId: v.tenantId,
      clientId: v.clientId,
      clientSecret: "",
      address: v.address || v.suggestedAddress || "",
      localAdminsOnly: v.localAdminsOnly,
    };
  }

  useEffect(() => {
    fetch("/api/sso-config", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setView(d))
      .catch(() => {});
  }, []);

  function edit() {
    if (!view) return;
    setForm(formOf(view));
    setMessage(null);
    setOpen(true);
  }

  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    setMessage(null);
  };

  async function save() {
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch("/api/sso-config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "Not saved.");
      setView({ ...d, suggestedAddress: view?.suggestedAddress });
      setOpen(false);
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  }

  async function test() {
    setTesting(true);
    setMessage(null);
    try {
      const res = await fetch("/api/sso-config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "test", tenantId: form.tenantId }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "Test failed.");
      setMessage({ ok: d.ok === true, text: d.detail });
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  }

  // Shown as it will be once saved.
  const redirectUri = form.address ? `${form.address.trim().replace(/\/+$/, "")}/api/auth/sso/callback` : "";
  const summary = !view ? "" : !view.enabled ? "Off" : view.localAdminsOnly ? "On · passwords for administrators only" : "On";

  return (
    <>
      <SettingRow icon={KeyRound} label="Microsoft Entra ID" value={summary} tone={!view ? "text" : view.enabled ? "on" : "off"} action={view?.enabled ? "Change" : "Configure"} onAction={edit} disabled={!view} />

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <KeyRound className="h-4 w-4" /> Microsoft Entra ID
            </DialogTitle>
            <DialogDescription>
              Sign in with a Microsoft account. Roles come from the Entra app roles XenMan.Admin, XenMan.Operator and XenMan.Viewer.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-4 text-sm">
            <label className="flex items-center justify-between gap-3">
              <span className="font-medium">Sign in with Microsoft</span>
              <Switch checked={form.enabled} disabled={saving} onCheckedChange={(v) => set("enabled", v)} />
            </label>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor="sso-tenant">Directory (tenant) ID</Label>
                <Input id="sso-tenant" value={form.tenantId} onChange={(e) => set("tenantId", e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" className="font-mono text-xs" />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="sso-client">Application (client) ID</Label>
                <Input id="sso-client" value={form.clientId} onChange={(e) => set("clientId", e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" className="font-mono text-xs" />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="sso-secret">Client secret</Label>
                <Input
                  id="sso-secret"
                  type="password"
                  autoComplete="new-password"
                  value={form.clientSecret}
                  onChange={(e) => set("clientSecret", e.target.value)}
                  placeholder={view?.secretSet ? "Saved. Leave empty to keep it." : "The secret value"}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="sso-address">XenMan address</Label>
                <Input id="sso-address" value={form.address} onChange={(e) => set("address", e.target.value)} placeholder="https://xenman.example.org" />
              </div>
            </div>

            <div className="grid gap-1.5">
              <Label>Redirect URI</Label>
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate rounded bg-zinc-100 px-2 py-1.5 text-xs dark:bg-zinc-800">{redirectUri || "Enter the XenMan address first"}</code>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!redirectUri}
                  aria-label="Copy redirect URI"
                  onClick={() => {
                    void navigator.clipboard?.writeText(redirectUri);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  }}
                >
                  {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                In Entra ID, register an app with platform Web and this redirect URI. Create a client secret and the app roles above, then
                assign users or groups. XenMan must reach login.microsoftonline.com over HTTPS.
              </p>
            </div>

            <label className="flex items-start justify-between gap-3">
              <span>
                <span className="font-medium">Password sign-in for administrators only</span>
                <span className="block text-muted-foreground">
                  All other users sign in with Microsoft. Administrators keep their password in case Entra ID is unavailable.
                </span>
              </span>
              <Switch checked={form.localAdminsOnly} disabled={saving || !form.enabled} onCheckedChange={(v) => set("localAdminsOnly", v)} />
            </label>

            {message && <p className={message.ok ? "text-emerald-600" : "text-red-500"}>{message.text}</p>}
          </div>

          <DialogFooter>
            <Button variant="outline" className="sm:mr-auto" disabled={!form.tenantId || testing} onClick={() => void test()}>
              {testing && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Test
            </Button>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button disabled={saving} onClick={() => void save()}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
