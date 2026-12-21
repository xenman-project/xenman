"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronRight, Clock, LayoutDashboard, Network, Package, ShieldAlert, ShieldCheck, ShieldHalf } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ApplianceUpdates } from "@/components/appliance-updates";
import { OsUpdates } from "@/components/os-updates";
import { NetworkSettings } from "@/components/network-settings";
import { AccessSettings } from "@/components/access-settings";
import { TimeSettings } from "@/components/time-settings";
import { DateFormatSettings } from "@/components/date-format-settings";
import { TlsCertificate } from "@/components/tls-certificate";
import { TrustedCertificates } from "@/components/trusted-certificates";

export type ApplianceSection = "overview" | "updates" | "network" | "access" | "time" | "certificate";

export const APPLIANCE_SECTIONS: { id: ApplianceSection; label: string; icon: typeof Package }[] = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "updates", label: "Updates", icon: Package },
  { id: "network", label: "Network", icon: Network },
  { id: "access", label: "Access", icon: ShieldHalf },
  { id: "time", label: "Date & Time", icon: Clock },
  { id: "certificate", label: "Certificate", icon: ShieldCheck },
];

export const isApplianceSection = (s: unknown): s is ApplianceSection =>
  typeof s === "string" && APPLIANCE_SECTIONS.some((x) => x.id === s);

/** Something an administrator should act on, and the section where that is done. */
interface Attention {
  id: string;
  level: "warn" | "critical";
  message: string;
  section: ApplianceSection | null;
}

/**
 * Settings > Appliance: a short menu of sections instead of one long page of
 * cards. Overview shows the appliance's state and what needs attention; each
 * other section holds the cards for one subject. Without the appliance (Docker)
 * only what applies there is shown: the date format and the certificate.
 */
export function ApplianceSettings({ section, onSection }: { section: ApplianceSection; onSection: (s: ApplianceSection) => void }) {
  const [appliance, setAppliance] = useState<boolean | null>(null);
  const [attention, setAttention] = useState<Attention[]>([]);
  const [pendingUpdates, setPendingUpdates] = useState(0);

  const load = useCallback(async () => {
    const items: Attention[] = [];
    try {
      const res = await fetch("/api/appliance/health", { cache: "no-store" });
      if (res.ok) {
        const body = await res.json();
        setAppliance(Boolean(body.appliance));
        for (const w of (body.warnings ?? []) as { id: string; level: "warn" | "critical"; message: string }[]) {
          items.push({ ...w, section: w.id === "cert" ? "certificate" : null });
        }
      } else {
        setAppliance(false);
      }
    } catch {
      setAppliance(false);
    }
    try {
      const res = await fetch("/api/os-update/alert", { cache: "no-store" });
      if (res.ok) {
        const a = (await res.json()).alert as { level: "none" | "warn" | "critical"; message: string | null } | undefined;
        if (a && a.level !== "none" && a.message) items.push({ id: "os", level: a.level, message: a.message, section: "updates" });
      }
    } catch {
      // No reminder is better than a broken page.
    }
    try {
      const res = await fetch("/api/os-update", { cache: "no-store" });
      if (res.ok) {
        const os = (await res.json()) as { pending?: unknown[] | null; reboot?: { required: boolean } };
        const n = Array.isArray(os.pending) ? os.pending.length : 0;
        setPendingUpdates(n);
        if (n > 0 && !items.some((i) => i.id === "os")) {
          items.push({ id: "pending", level: "warn", message: `${n} security update${n === 1 ? "" : "s"} pending`, section: "updates" });
        }
        if (os.reboot?.required) items.push({ id: "reboot", level: "warn", message: "A restart is needed to finish installed updates", section: "updates" });
      }
    } catch {
      // As above.
    }
    try {
      const res = await fetch("/api/update/release", { cache: "no-store" });
      if (res.ok) {
        const r = (await res.json()) as { available?: { version: string } | null };
        if (r.available) items.push({ id: "release", level: "warn", message: `XenMan ${r.available.version} is available`, section: "updates" });
      }
    } catch {
      // As above.
    }
    setAttention(items);
  }, []);

  // Read again on every change of section: after an update or a new certificate the
  // badges and the Overview say what is still open.
  useEffect(() => {
    const t = setTimeout(load, 0);
    return () => clearTimeout(t);
  }, [load, section]);

  if (appliance === null) return null;

  // Docker and other installations: no menu, only what applies there.
  if (!appliance) {
    return (
      <div className="space-y-6">
        <DateFormatSettings />
        <TlsCertificate />
      </div>
    );
  }

  const critical = attention.some((a) => a.level === "critical");

  const badge = (id: ApplianceSection) => {
    if (id === "updates" && pendingUpdates > 0) return String(pendingUpdates);
    if (attention.some((a) => a.section === id)) return "!";
    return null;
  };

  return (
    <div className="flex flex-col gap-6 md:flex-row md:items-start">
      <nav aria-label="Appliance settings" className="md:sticky md:top-4 md:w-48 md:shrink-0">
        <ul className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1 md:mx-0 md:flex-col md:overflow-visible md:px-0 md:pb-0">
          {APPLIANCE_SECTIONS.map(({ id, label, icon: Icon }) => {
            const active = id === section;
            const b = badge(id);
            return (
              <li key={id} className="shrink-0">
                <button
                  type="button"
                  onClick={() => onSection(id)}
                  aria-current={active ? "page" : undefined}
                  className={`flex w-full items-center gap-2 whitespace-nowrap rounded-md px-3 py-2 text-left text-sm transition-colors ${
                    active ? "bg-primary/10 font-medium text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground"
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span className="flex-1">{label}</span>
                  {b && (
                    <span className="rounded-full bg-amber-500/15 px-1.5 text-xs font-medium text-amber-700 dark:text-amber-300">{b}</span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>

      <div className="min-w-0 flex-1 space-y-6">
        {section === "overview" && (
          <>
            {attention.length === 0 ? (
              <p className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 className="h-4 w-4" />
                No action needed
              </p>
            ) : (
              <Card className={critical ? "border-red-500/50 bg-red-500/5" : "border-amber-500/50 bg-amber-500/5"}>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-base">
                    {critical ? (
                      <ShieldAlert className="h-4 w-4 text-red-600 dark:text-red-400" />
                    ) : (
                      <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                    )}
                    Action needed
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <ul className="divide-y">
                    {attention.map((a) => (
                      <li key={a.id} className="flex items-center gap-3 py-2 text-sm">
                        {a.level === "critical" ? (
                          <ShieldAlert className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
                        ) : (
                          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                        )}
                        <span className="flex-1">{a.message}</span>
                        {a.section && (
                          <button
                            type="button"
                            onClick={() => onSection(a.section!)}
                            className="flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                          >
                            {APPLIANCE_SECTIONS.find((s) => s.id === a.section)?.label}
                            <ChevronRight className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            )}
            <ApplianceUpdates part="status" />
          </>
        )}
        {section === "updates" && (
          <>
            <ApplianceUpdates part="updates" />
            <OsUpdates />
          </>
        )}
        {section === "network" && <NetworkSettings />}
        {section === "access" && <AccessSettings />}
        {section === "time" && (
          <>
            <TimeSettings />
            <DateFormatSettings />
          </>
        )}
        {section === "certificate" && (
          <div className="space-y-6">
            <TlsCertificate />
            <TrustedCertificates />
          </div>
        )}
      </div>
    </div>
  );
}
