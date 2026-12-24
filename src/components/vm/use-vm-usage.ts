"use client";

import { useEffect, useState } from "react";
import type { HostConnection } from "@/lib/types";
import type { GuestTools, VmUsage } from "@/lib/vm-usage";

const USAGE_MS = 10_000;
const TOOLS_MS = 60_000;

export interface VmListData {
  /** By VM uuid. */
  usage: Record<string, VmUsage>;
  /** Hosts that gave no performance data. */
  missing: string[];
  /** By guest metrics ref, null until known. */
  tools: Record<string, GuestTools> | null;
  /** The newest VM Tools for Windows XenServer has published, where that is known. */
  published: string | null;
}

/**
 * What the VM list shows beside the VMs' records: CPU and memory every ten
 * seconds, the VM Tools once a minute. Only while the list is open and its
 * browser tab in view, and never a second request before the first is answered.
 */
export function useVmUsage(conn: HostConnection, xenHostRef?: string): VmListData {
  const address = conn.connectedVia || conn.host.address;
  const { port, useSsl } = conn.host;
  const sessionRef = conn.session?.sessionRef;
  const [data, setData] = useState<VmListData>({ usage: {}, missing: [], tools: null, published: null });

  useEffect(() => {
    if (!sessionRef) return;
    let stopped = false;
    const ask = async (body: Record<string, unknown>) => {
      const res = await fetch("/api/xen", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host: address, port, useSsl, sessionRef, ...body }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    };
    const poll = (every: number, body: Record<string, unknown>, take: (json: VmListData) => Partial<VmListData>, failed: Partial<VmListData>) => {
      let busy = false;
      let last = 0;
      const load = async () => {
        if (busy || document.hidden || Date.now() - last < every / 2) return;
        busy = true;
        last = Date.now();
        try {
          const json = await ask(body);
          if (!stopped) setData((d) => ({ ...d, ...take(json) }));
        } catch {
          // Old figures are not shown as current ones.
          if (!stopped) setData((d) => ({ ...d, ...failed }));
        } finally {
          busy = false;
        }
      };
      const first = setTimeout(load, 0);
      const timer = setInterval(load, every);
      document.addEventListener("visibilitychange", load);
      return () => {
        clearTimeout(first);
        clearInterval(timer);
        document.removeEventListener("visibilitychange", load);
      };
    };
    const stopUsage = poll(
      USAGE_MS,
      { action: "vm_usage", ...(xenHostRef ? { hostRef: xenHostRef } : {}) },
      (json) => ({ usage: json.usage, missing: json.missing }),
      { usage: {}, missing: [] },
    );
    const stopTools = poll(TOOLS_MS, { action: "vm_tools" }, (json) => ({ tools: json.tools, published: json.published }), {});
    return () => {
      stopped = true;
      stopUsage();
      stopTools();
    };
  }, [address, port, useSsl, sessionRef, xenHostRef]);

  return data;
}
