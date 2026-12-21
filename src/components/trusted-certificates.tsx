"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, FileBadge, Plus, RefreshCw, Trash2, XCircle } from "lucide-react";
import { useDates } from "@/context/date-format-context";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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

interface TrustedCa {
  fingerprint: string;
  name: string;
  organization: string | null;
  issuer: string | null;
  validTo: string;
}

interface State {
  appliance: boolean;
  certificates?: TrustedCa[];
  request?: { id: string; state: "running" | "done" | "failed"; message: string } | null;
  requestPending?: boolean;
}

/** A file as PEM: PEM text as it is, DER (binary .cer, .crt) wrapped into PEM. */
async function fileToPem(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  if (text.includes("-----BEGIN CERTIFICATE-----")) return text;
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  const b64 = btoa(binary).replace(/(.{64})/g, "$1\n");
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

/**
 * Certificate authorities the appliance trusts beyond the public ones -- the
 * root of a firewall that inspects HTTPS, so that downloads from GitHub are
 * verified again. Added and removed by the root side.
 */
export function TrustedCertificates() {
  const dates = useDates();
  const [data, setData] = useState<State | null>(null);
  const [adding, setAdding] = useState(false);
  const [pem, setPem] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<TrustedCa | null>(null);
  const [submittedId, setSubmittedId] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/appliance/trusted-ca", { cache: "no-store" });
      if (res.ok) setData(await res.json());
    } catch {
      // the next poll will tell
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(load, 0);
    return () => clearTimeout(t);
  }, [load]);

  const busy = Boolean(data?.requestPending);
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(load, 1500);
    return () => clearInterval(t);
  }, [busy, load]);

  if (!data?.appliance) return null;

  async function send(method: "POST" | "DELETE", body: Record<string, string>) {
    setError(null);
    const res = await fetch("/api/appliance/trusted-ca", {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(json.error ?? "The request failed");
      return false;
    }
    setSubmittedId(json.id ?? null);
    setData((d) => (d ? { ...d, requestPending: true } : d));
    load();
    return true;
  }

  async function add() {
    if (await send("POST", { pem })) {
      setAdding(false);
      setPem("");
    }
  }

  async function remove() {
    if (!removing) return;
    const fp = removing.fingerprint;
    setRemoving(null);
    await send("DELETE", { fingerprint: fp });
  }

  const result = data.request && data.request.id === submittedId ? data.request : null;
  const certificates = data.certificates ?? [];

  return (
    <>
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-4">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <FileBadge className="h-4 w-4" /> Trusted Certificates
              </CardTitle>
              <CardDescription>
                Certificate authorities the appliance trusts besides the public ones, such as the one of a firewall
                that inspects HTTPS. Used when the appliance downloads XenMan updates.
              </CardDescription>
            </div>
            <Button size="sm" variant="outline" onClick={() => { setAdding(true); setError(null); }} disabled={busy}>
              <Plus className="mr-2 h-4 w-4" /> Add certificate
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {busy && (
            <p className="flex items-center gap-2 text-muted-foreground">
              <RefreshCw className="h-4 w-4 animate-spin" /> {result?.state === "running" ? result.message : "Processing the request"}
            </p>
          )}
          {!busy && result && result.state !== "running" && (
            <div
              className={`flex items-start gap-2 rounded-md border p-3 ${
                result.state === "failed" ? "border-destructive/40 bg-destructive/10" : "border-green-600/40 bg-green-600/10"
              }`}
            >
              {result.state === "failed" ? (
                <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
              ) : (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green-600" />
              )}
              <p>{result.message.replace(/^./, (c) => c.toUpperCase())}</p>
            </div>
          )}
          {error && !adding && (
            <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3">
              <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
              <p>{error}</p>
            </div>
          )}
          {certificates.length === 0 ? (
            <p className="text-muted-foreground">Only the public certificate authorities are trusted.</p>
          ) : (
            <div className="-mx-3 space-y-0.5">
              {certificates.map((c) => (
                <div key={c.fingerprint} className="flex items-center gap-3 px-3 py-2.5">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                    <FileBadge className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{c.name}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {[c.organization, `valid until ${dates.date(c.validTo)}`, `SHA-256 ${c.fingerprint.slice(0, 23)}…`]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  <Button size="sm" variant="outline" className="w-24 shrink-0" onClick={() => setRemoving(c)} disabled={busy}>
                    <Trash2 className="mr-2 h-4 w-4" /> Remove
                  </Button>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={adding} onOpenChange={(open) => !open && setAdding(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FileBadge className="h-4 w-4" /> Add Certificate
            </DialogTitle>
            <DialogDescription>
              The root certificate of your organization, as PEM text or a .crt, .cer or .pem file. Your IT department
              has it, or export it from the certificate chain your browser shows for github.com.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 text-sm">
            <Label htmlFor="trusted-ca-pem">Certificate</Label>
            <textarea
              id="trusted-ca-pem"
              className="min-h-40 w-full rounded-md border bg-background p-2 font-mono text-xs"
              placeholder={"-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----"}
              value={pem}
              onChange={(e) => setPem(e.target.value)}
            />
            <input
              ref={fileInput}
              type="file"
              accept=".crt,.cer,.pem,.der"
              className="hidden"
              onChange={async (e) => {
                const file = e.target.files?.[0];
                if (file) setPem(await fileToPem(file));
                if (fileInput.current) fileInput.current.value = "";
              }}
            />
            <Button size="sm" variant="outline" onClick={() => fileInput.current?.click()}>
              Choose file
            </Button>
            {error && (
              <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3">
                <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                <p>{error}</p>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button onClick={add} disabled={!pem.trim()}>
              Add
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              The appliance no longer trusts certificates issued by it. Downloads through a firewall that uses it are
              then no longer verified by their connection, only by the XenMan signature.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={remove}>Remove</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
