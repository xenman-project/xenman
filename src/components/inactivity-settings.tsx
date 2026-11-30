"use client";

import { useEffect, useState } from "react";
import { Loader2, Timer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SettingRow } from "@/components/setting-row";

/** The default when switched on. */
const DEFAULT_MINUTES = 60;

const describe = (minutes: number) => {
  if (minutes <= 0) return "Off";
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `After ${h ? `${h} h` : ""}${h && m ? " " : ""}${m ? `${m} min` : ""}`;
};

/** The inactivity timeout for every user: a row in Settings > Security, edited in a dialog. */
export function InactivitySettings() {
  const [saved, setSaved] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [hours, setHours] = useState("1");
  const [mins, setMins] = useState("0");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await fetch("/api/session-policy", { cache: "no-store" }).catch(() => null);
      if (cancelled || !res?.ok) return;
      setSaved((await res.json()).inactivityMinutes ?? 0);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  function edit() {
    const m = saved ?? 0;
    const shown = m > 0 ? m : DEFAULT_MINUTES;
    setEnabled(m > 0);
    setHours(String(Math.floor(shown / 60)));
    setMins(String(shown % 60));
    setError(null);
    setOpen(true);
  }

  async function save() {
    setSaving(true);
    setError(null);
    const total = enabled ? (Number(hours) || 0) * 60 + (Number(mins) || 0) : 0;
    try {
      const res = await fetch("/api/session-policy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ inactivityMinutes: total }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Not saved.");
      setSaved(total);
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <SettingRow
        icon={Timer}
        label="Inactivity timeout"
        value={saved === null ? "" : describe(saved)}
        tone={saved === null ? "text" : saved > 0 ? "on" : "off"}
        onAction={edit}
        disabled={saved === null}
      />

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Timer className="h-4 w-4" /> Inactivity Timeout
            </DialogTitle>
            <DialogDescription>Sign out users automatically after a period without input.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 text-sm">
            <div className="flex items-center gap-3">
              <Switch id="idle-on" checked={enabled} onCheckedChange={setEnabled} />
              <Label htmlFor="idle-on">Sign out inactive users</Label>
            </div>
            <div className={`flex flex-wrap items-center gap-2 ${enabled ? "" : "opacity-50"}`}>
              <Label htmlFor="idle-hours" className="mr-1 font-normal">
                Duration
              </Label>
              <Input id="idle-hours" type="number" min={0} max={24} value={hours} disabled={!enabled} onChange={(e) => setHours(e.target.value)} className="h-8 w-20" />
              <span>hours</span>
              <Input id="idle-minutes" aria-label="Minutes" type="number" min={0} max={59} value={mins} disabled={!enabled} onChange={(e) => setMins(e.target.value)} className="h-8 w-20" />
              <span>minutes</span>
            </div>
            <p className="text-xs text-muted-foreground">5 minutes to 24 hours. Applies to all users.</p>
            {error && <p className="text-sm text-red-500">{error}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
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
