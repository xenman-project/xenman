import type { HostConnection } from "@/lib/types";

/** Asks for the VM's console and opens it in a window of its own. */
export async function openVmConsole(conn: HostConnection, vmRef: string, vmName: string): Promise<void> {
  const host = conn.connectedVia || conn.host.address;
  const res = await fetch("/api/xen", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "vm_console",
      host,
      port: conn.host.port,
      useSsl: conn.host.useSsl,
      sessionRef: conn.session!.sessionRef,
      vmRef,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  if (!data.available || !data.url) throw new Error("The VM has no console");
  const params = new URLSearchParams({
    consoleUrl: data.url,
    sessionId: conn.session!.sessionRef,
    useSsl: String(conn.host.useSsl),
    label: `Console: ${vmName}`,
    host,
    port: String(conn.host.port),
    vmRef,
  });
  window.open(`/console?${params}`, "_blank", "width=1024,height=768,noopener,noreferrer");
}
