// Performance alerts and their e-mail, as XenCenter's Properties > Alerts and
// pool Email Options set them (XenAdmin: XenModel/Alerts/PerfmonDefinition.cs,
// Actions/Perfmon/PerfmonDefinitionAction.cs, PerfmonOptionsDefinitionAction.cs,
// SettingsPanels/PerfmonAlertEditPage.cs).
//
// XenServer watches the values itself (its perfmon daemon) and raises an
// ALARM message when one stays beyond its level for the period set. XenMan
// only writes the settings:
//   - other_config "perfmon" of the VM, host or SR: <config> with one
//     <variable> per alert -- name, alarm_trigger_level, alarm_trigger_period
//     and alarm_auto_inhibit_period, each a value attribute;
//   - a host's control domain memory alert on the control domain's VM;
//   - then the host plugin perfmon "refresh" on the hosts concerned, so the
//     daemon reads them at once ("start" first when it answers ERROR_111).
// The units are XAPI's: CPU and control domain memory as fractions, network
// and disk in B/s, free memory in KiB, SR throughput in MiB/s, periods in
// seconds. The interface shows XenCenter's: %, KB/s, MB and minutes.
//
// Alerts of other kinds already in the XML (set with xe, say) are kept as
// they are; XenCenter would drop them.

import type { XapiCall } from "./xen-network-actions";

export type PerfmonKind = "host" | "vm" | "sr";
export type AlertId = "cpu" | "network" | "disk" | "memory" | "dom0_memory" | "sr_throughput";

interface Spec {
  /** The variable's name in the XML. */
  name: string;
  kinds: PerfmonKind[];
  unit: string;
  toXapi: (gui: number) => number;
  fromXapi: (xapi: number) => number;
  /** XenCenter's defaults and limits (PerfmonAlertEditPage.Designer.cs). */
  def: number;
  min: number;
  max: number;
}

export const ALERT_SPECS: Record<AlertId, Spec> = {
  cpu: { name: "cpu_usage", kinds: ["host", "vm"], unit: "%", toXapi: (v) => v / 100, fromXapi: (v) => v * 100, def: 50, min: 5, max: 100 },
  network: { name: "network_usage", kinds: ["host", "vm"], unit: "KB/s", toXapi: (v) => v * 1024, fromXapi: (v) => v / 1024, def: 100, min: 1, max: 1e9 },
  disk: { name: "disk_usage", kinds: ["vm"], unit: "KB/s", toXapi: (v) => v * 1024, fromXapi: (v) => v / 1024, def: 1000, min: 1, max: 1e9 },
  memory: { name: "memory_free_kib", kinds: ["host"], unit: "MB", toXapi: (v) => v * 1024, fromXapi: (v) => v / 1024, def: 1000, min: 1, max: 1e9 },
  dom0_memory: { name: "mem_usage", kinds: ["host"], unit: "%", toXapi: (v) => v / 100, fromXapi: (v) => v * 100, def: 95, min: 5, max: 100 },
  sr_throughput: { name: "sr_io_throughput_total_per_host", kinds: ["sr"], unit: "KB/s", toXapi: (v) => v / 1024, fromXapi: (v) => v * 1024, def: 1000, min: 1, max: 1e9 },
};

/** Trigger period and alert interval limits in minutes (XenCenter's). */
export const PERIOD_MIN = 1;
export const PERIOD_MAX = 60;
export const INTERVAL_DEFAULT = 60;
export const INTERVAL_MIN = 5;
export const INTERVAL_MAX = 86400;

export interface AlertSetting {
  id: AlertId;
  enabled: boolean;
  level: number;
  minutes: number;
}

export interface AlertsView {
  kind: PerfmonKind;
  alerts: AlertSetting[];
  intervalMinutes: number;
}

export class PerfmonRefused extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

interface Variable {
  name: string;
  level?: number;
  period?: number;
  inhibit?: number;
  /** The element as it was, for variables XenMan does not edit. */
  raw: string;
}

const NULL_REF = "OpaqueRef:NULL";
const isRef = (r: unknown): r is string => typeof r === "string" && r.startsWith("OpaqueRef:") && r !== NULL_REF;
const num = (s: string | undefined) => (s === undefined || s.trim() === "" || !Number.isFinite(Number(s)) ? undefined : Number(s));
/** A number as XenCenter writes it (decimal, invariant culture): no exponent, no float noise. */
const fmt = (n: number) => String(Number(n.toFixed(10)));
const round = (n: number) => Math.round(n * 100) / 100;

/** The <variable> elements of a perfmon XML; anything unreadable yields none. */
export function parsePerfmon(xml: string | undefined): Variable[] {
  if (!xml) return [];
  const out: Variable[] = [];
  for (const m of xml.matchAll(/<variable\b[^>]*>([\s\S]*?)<\/variable>/g)) {
    const fields: Record<string, string> = {};
    for (const f of m[1].matchAll(/<(name|alarm_trigger_level|alarm_trigger_period|alarm_auto_inhibit_period)\b[^>]*?\bvalue\s*=\s*"([^"]*)"/g)) {
      fields[f[1]] = f[2];
    }
    if (!fields.name) continue;
    out.push({
      name: fields.name,
      level: num(fields.alarm_trigger_level),
      period: num(fields.alarm_trigger_period),
      inhibit: num(fields.alarm_auto_inhibit_period),
      raw: m[0],
    });
  }
  return out;
}

function variableXml(name: string, level: number, period: number, inhibit: number): string {
  return (
    `<variable><name value="${name}" /><alarm_trigger_level value="${fmt(level)}" />` +
    `<alarm_trigger_period value="${fmt(period)}" /><alarm_auto_inhibit_period value="${fmt(inhibit)}" /></variable>`
  );
}

/** The whole XML, or null for none (the key is then removed). */
export function buildPerfmon(variables: string[]): string | null {
  return variables.length ? `<config>${variables.join("")}</config>` : null;
}

const classOf = (kind: PerfmonKind) => (kind === "vm" ? "VM" : kind === "host" ? "host" : "SR");

async function otherConfig(call: XapiCall, cls: string, ref: string): Promise<Record<string, string>> {
  return ((await call<Record<string, string>>(`${cls}.get_other_config`, [ref])) || {}) as Record<string, string>;
}

/** Helpers.SetOtherConfig / RemoveFromOtherConfig: remove, then add unless empty. */
async function writePerfmon(call: XapiCall, cls: string, ref: string, xml: string | null): Promise<void> {
  await call(`${cls}.remove_from_other_config`, [ref, "perfmon"]);
  if (xml) await call(`${cls}.add_to_other_config`, [ref, "perfmon", xml]);
}

/** The control domain VM of a host, where its control domain memory alert lives. */
async function controlDomainOf(call: XapiCall, hostRef: string): Promise<string | null> {
  const vms = await call<Record<string, Record<string, unknown>>>("VM.get_all_records", []);
  return Object.entries(vms).find(([, v]) => v.is_control_domain === true && v.resident_on === hostRef)?.[0] ?? null;
}

const specsFor = (kind: PerfmonKind) => (Object.keys(ALERT_SPECS) as AlertId[]).filter((id) => ALERT_SPECS[id].kinds.includes(kind));

/** The alerts of one VM, host or SR, in the interface's units. */
export async function readAlerts(call: XapiCall, kind: PerfmonKind, ref: string): Promise<AlertsView> {
  if (!isRef(ref)) throw new PerfmonRefused("No object given.");
  const vars = parsePerfmon((await otherConfig(call, classOf(kind), ref)).perfmon);
  if (kind === "host") {
    const dom0 = await controlDomainOf(call, ref);
    if (dom0) vars.push(...parsePerfmon((await otherConfig(call, "VM", dom0)).perfmon).filter((v) => v.name === ALERT_SPECS.dom0_memory.name));
  }
  let interval: number | undefined;
  const alerts = specsFor(kind).map((id): AlertSetting => {
    const spec = ALERT_SPECS[id];
    const v = vars.find((x) => x.name === spec.name && (x.level !== undefined || x.period !== undefined));
    if (v?.inhibit !== undefined) interval = v.inhibit / 60;
    return v
      ? { id, enabled: true, level: round(spec.fromXapi(v.level ?? spec.toXapi(spec.def))), minutes: round((v.period ?? 60) / 60) }
      : { id, enabled: false, level: spec.def, minutes: 1 };
  });
  return { kind, alerts, intervalMinutes: interval !== undefined ? round(interval) : INTERVAL_DEFAULT };
}

/** What a save sends, checked against the kind's alerts and XenCenter's limits. */
export function parseAlertsInput(kind: unknown, body: unknown): { kind: PerfmonKind; alerts: AlertSetting[]; intervalMinutes: number } {
  if (kind !== "host" && kind !== "vm" && kind !== "sr") throw new PerfmonRefused("Invalid object type.");
  const b = (body ?? {}) as { alerts?: unknown; intervalMinutes?: unknown };
  const interval = Number(b.intervalMinutes);
  if (!Number.isFinite(interval) || interval < INTERVAL_MIN || interval > INTERVAL_MAX) {
    throw new PerfmonRefused(`The alert interval must be ${INTERVAL_MIN} to ${INTERVAL_MAX} minutes.`);
  }
  const given = Array.isArray(b.alerts) ? (b.alerts as Record<string, unknown>[]) : [];
  const alerts = specsFor(kind).map((id): AlertSetting => {
    const spec = ALERT_SPECS[id];
    const a = given.find((x) => x?.id === id);
    if (!a || a.enabled !== true) return { id, enabled: false, level: spec.def, minutes: 1 };
    const level = Number(a.level);
    const minutes = Number(a.minutes);
    if (!Number.isFinite(level) || level < spec.min || level > spec.max) throw new PerfmonRefused(`Invalid level for ${id}.`);
    if (!Number.isFinite(minutes) || minutes < PERIOD_MIN || minutes > PERIOD_MAX) {
      throw new PerfmonRefused(`The duration must be ${PERIOD_MIN} to ${PERIOD_MAX} minutes.`);
    }
    return { id, enabled: true, level, minutes };
  });
  return { kind, alerts, intervalMinutes: interval };
}

/** The hosts whose perfmon must re-read: the host, the VM's, the SR's. */
async function hostsConcerned(call: XapiCall, kind: PerfmonKind, ref: string): Promise<string[]> {
  if (kind === "host") return [ref];
  if (kind === "vm") {
    const home = await call<string>("VM.get_resident_on", [ref]).catch(() => NULL_REF);
    return isRef(home) ? [home] : [];
  }
  const pbds = await call<Record<string, Record<string, unknown>>>("PBD.get_all_records", []).catch(() => ({}) as Record<string, Record<string, unknown>>);
  return [...new Set(Object.values(pbds).filter((p) => p.SR === ref && isRef(p.host)).map((p) => p.host as string))];
}

const mentions = (err: unknown, code: string) => {
  const e = err as { message?: unknown; data?: unknown };
  return [e?.message, ...(Array.isArray(e?.data) ? e.data : [])].some((x) => String(x ?? "").includes(code));
};

/**
 * perfmon refresh on each host, as XenCenter: start first if the daemon is not
 * running (ERROR_111). A refresh that fails otherwise is not an error -- the
 * daemon reads the settings on its own within half an hour.
 */
async function refreshPerfmon(call: XapiCall, hosts: string[]): Promise<void> {
  for (const host of hosts) {
    try {
      await call("host.call_plugin", [host, "perfmon", "refresh", {}]);
    } catch (err) {
      if (!mentions(err, "ERROR_111")) continue;
      try {
        await call("host.call_plugin", [host, "perfmon", "start", {}]);
        await call("host.call_plugin", [host, "perfmon", "refresh", {}]);
      } catch {
        // As XenCenter: alerts start within half an hour anyway.
      }
    }
  }
}

/** PerfmonDefinitionAction: the alerts written, perfmon told to re-read them. */
export async function saveAlerts(
  call: XapiCall,
  ref: string,
  input: { kind: PerfmonKind; alerts: AlertSetting[]; intervalMinutes: number },
): Promise<{ summary: string }> {
  if (!isRef(ref)) throw new PerfmonRefused("No object given.");
  const { kind } = input;
  const cls = classOf(kind);
  const inhibit = input.intervalMinutes * 60;
  const xmlOf = (a: AlertSetting) => {
    const spec = ALERT_SPECS[a.id];
    return variableXml(spec.name, spec.toXapi(a.level), a.minutes * 60, inhibit);
  };
  const own = input.alerts.filter((a) => a.enabled && a.id !== "dom0_memory");
  const ownNames = new Set(specsFor(kind).filter((id) => id !== "dom0_memory").map((id) => ALERT_SPECS[id].name));
  // Kept: whatever else the object carries.
  const kept = parsePerfmon((await otherConfig(call, cls, ref)).perfmon).filter((v) => !ownNames.has(v.name)).map((v) => v.raw);
  await writePerfmon(call, cls, ref, buildPerfmon([...kept, ...own.map(xmlOf)]));

  if (kind === "host") {
    const dom0 = await controlDomainOf(call, ref);
    if (dom0) {
      const d = input.alerts.find((a) => a.id === "dom0_memory");
      const name = ALERT_SPECS.dom0_memory.name;
      const before = parsePerfmon((await otherConfig(call, "VM", dom0)).perfmon);
      const had = before.some((v) => v.name === name);
      if (d?.enabled || had) {
        const rest = before.filter((v) => v.name !== name).map((v) => v.raw);
        await writePerfmon(call, "VM", dom0, buildPerfmon([...rest, ...(d?.enabled ? [xmlOf(d)] : [])]));
      }
    }
  }
  await refreshPerfmon(call, await hostsConcerned(call, kind, ref));
  const on = input.alerts.filter((a) => a.enabled);
  return {
    summary: on.length
      ? on.map((a) => `${a.id} ${a.level} ${ALERT_SPECS[a.id].unit} for ${a.minutes} min`).join(", ") + `, interval ${input.intervalMinutes} min`
      : "none",
  };
}

// ── pool e-mail (Email Options) ──────────────────────────────────────────

export const MAIL_LANGUAGES = [
  { code: "en-US", name: "English (United States)" },
  { code: "zh-CN", name: "Chinese (Simplified)" },
  { code: "ja-JP", name: "Japanese (Japan)" },
] as const;

export interface AlertMail {
  enabled: boolean;
  to: string;
  server: string;
  port: number;
  language: string;
}

const EMAIL = /^\w+([-+.]\w+)*@\w+([-.]\w+)*\.\w+([-.]\w+)*$/i;

async function poolRef(call: XapiCall): Promise<string> {
  const pools = await call<string[]>("pool.get_all", []);
  if (!pools.length) throw new PerfmonRefused("No pool found.", 409);
  return pools[0];
}

/** mail-destination, ssmtp-mailhub ("server:port") and mail-language of the pool. */
export async function readAlertMail(call: XapiCall): Promise<AlertMail> {
  const oc = await otherConfig(call, "pool", await poolRef(call));
  const to = (oc["mail-destination"] ?? "").trim();
  const hub = (oc["ssmtp-mailhub"] ?? "").trim();
  const [server = "", port = ""] = hub.split(":");
  return {
    enabled: Boolean(to && hub),
    to,
    server,
    port: Number(port) || 25,
    language: (oc["mail-language"] ?? "").trim() || "en-US",
  };
}

export function parseAlertMailInput(body: unknown): AlertMail {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.enabled !== true) return { enabled: false, to: "", server: "", port: 25, language: "en-US" };
  const to = String(b.to ?? "").trim();
  const server = String(b.server ?? "").trim();
  const port = Number(b.port);
  const language = String(b.language ?? "en-US");
  if (!EMAIL.test(to) || to.length > 254) throw new PerfmonRefused("Enter a valid e-mail address.");
  if (!/^[A-Za-z0-9.-]{1,253}$/.test(server)) throw new PerfmonRefused("Enter the SMTP server's name or address.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PerfmonRefused("Invalid port.");
  if (!MAIL_LANGUAGES.some((l) => l.code === language)) throw new PerfmonRefused("Invalid language.");
  return { enabled: true, to, server, port, language };
}

/** PerfmonOptionsDefinitionAction: each key removed, then set again where given. */
export async function saveAlertMail(call: XapiCall, mail: AlertMail): Promise<void> {
  const pool = await poolRef(call);
  const set = async (key: string, value: string | null) => {
    await call("pool.remove_from_other_config", [pool, key]);
    if (value !== null) await call("pool.add_to_other_config", [pool, key, value]);
  };
  await set("mail-destination", mail.enabled ? mail.to : null);
  await set("ssmtp-mailhub", mail.enabled ? `${mail.server}:${mail.port}` : null);
  await set("mail-language", mail.enabled ? mail.language : null);
}
