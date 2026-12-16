// Rolling pool upgrade, the XenServer side: the host plugin XenCenter's
// Rolling Pool Upgrade wizard uses (prepare_host_upgrade.py), and the install
// location as XenCenter builds it. Only the plugin's functions XenCenter calls,
// with the one argument it passes ("url"):
//
//   testUrl               "true", or a failure whose 4th field is a key (PREPARE_ERRORS)
//   testSafe2Upgrade      "true", or not_enough_space / vdi_present /
//                         utility_part_present / legacy_partition_table
//   getVersion            JSON: product-version, platform-version
//   getEUA                JSON: eua (the end user agreement's text)
//   getDom0DefaultMemory  the control domain's memory after the upgrade, in bytes
//   main                  "true" once the host boots the installer at its next restart
//
// The job that drives it (host by host, the coordinator first) is the update
// job's runner in xen-update-jobs.ts.

import { XenApiError } from "./xen-client";
import { call, type PoolSession } from "./xen-updates";

export const UPGRADE_PLUGIN = "prepare_host_upgrade.py";

export type InstallMethod = "http" | "nfs" | "ftp";
export const INSTALL_METHODS: InstallMethod[] = ["http", "nfs", "ftp"];

/**
 * Where the hosts install from, as XenCenter builds it: the method's prefix,
 * user and password (HTTP and FTP only, URL-encoded) and the location ending
 * in "/". A prefix typed into the location is dropped.
 */
export function installUrl(method: InstallMethod, location: string, user = "", password = ""): string {
  let rest = location.replace(/\s+/g, "");
  const typed = /^(https?|nfs|ftp):\/\//i.exec(rest);
  if (typed) rest = rest.slice(typed[0].length);
  if (!rest.endsWith("/")) rest += "/";
  const withLogin = method !== "nfs" && user.trim() && password;
  return withLogin ? `${method}://${encodeURIComponent(user.trim())}:${encodeURIComponent(password)}@${rest}` : `${method}://${rest}`;
}

/** The URL without its password, for the job file, the audit log and messages. */
export function maskUrl(url: string): string {
  return url.replace(/(\b[a-z]+:\/\/[^:@/\s]*):[^@/\s]*@/gi, "$1@");
}

function plugin(s: PoolSession, host: string, fn: string, url: string): Promise<string> {
  return call<string>(s, "host.call_plugin", host, UPGRADE_PLUGIN, fn, { url });
}

/** What a failed plugin call said: the 4th field of the failure when there is one, as XenCenter reads it. */
export function pluginError(err: unknown): string {
  if (err instanceof XenApiError && err.data && err.data.length === 3 && String(err.data[2]).trim()) {
    return maskUrl(String(err.data[2]).trim());
  }
  if (err instanceof XenApiError) {
    const said = (err.data ?? []).map(String).filter((d) => d && !d.startsWith("OpaqueRef:"));
    return maskUrl(`${err.message}${said.length ? ` (${said.join(", ")})` : ""}`);
  }
  return maskUrl(err instanceof Error ? err.message : "Unknown error");
}

/** XenCenter's texts for the keys testUrl fails with (FriendlyNames: PREPARE_HOST_UPGRADE_<key>). */
const PREPARE_ERRORS: Record<string, string> = {
  ERROR_PREPARING_HOST: "There was an error in preparing the host for upgrade.",
  FORBIDDEN: "Access to the specified network location is forbidden.",
  INVALID_URL: "Invalid URL to installer files.",
  INVALID_VER: "The specified location contains a non-applicable version of the installer files.",
  MISSING_URL: "Missing URL.",
  NOT_FOUND: "The specified network location was not found.",
  "PROXY AUTH FAILURE": "Access to the specified network location requires proxy authentication.",
  REPO_IOERROR: "An error occurred while opening the installer files.",
  REPO_SERVER_ERROR_5XX: "The server hosting the installer files has encountered an error.",
  TIMEOUT: "The request has timed out.",
  UNAUTH_URL: "You are not authorized to access the specified network location with the credentials entered.",
};

/**
 * null when the host reaches the installation files, otherwise the problem as
 * XenCenter's PrepareToUpgradeCheck words it: the failure's 4th field is a
 * key; without a known key, the install files were not found.
 */
export async function testUrl(s: PoolSession, host: string, hostName: string, url: string): Promise<string | null> {
  let key: string | null = null;
  try {
    const r = await plugin(s, host, "testUrl", url);
    if (r.toLowerCase() === "true") return null;
  } catch (err) {
    if (err instanceof XenApiError && err.data?.length === 3) key = String(err.data[2]);
  }
  if (key?.startsWith("REPO_SERVER_ERROR_")) key = "REPO_SERVER_ERROR_5XX";
  const friendly = key ? PREPARE_ERRORS[key] : undefined;
  return friendly ? `${hostName}: ${friendly}` : `${hostName}: Could not find install files at the specified network location`;
}

/** XenCenter's short texts for what testSafe2Upgrade answers (HostNotSafeToUpgradeProblem). */
const NOT_SAFE: Record<string, string> = {
  not_enough_space: "The disk size of the local storage prevents repartitioning.",
  vdi_present: "VMs on local disk will prevent disk repartitioning.",
  utility_part_present: "A utility partition prevents repartitioning.",
  legacy_partition_table: "The partition table type prevents repartitioning.",
};

/**
 * null when the host's disk layout allows the upgrade, otherwise
 * "<host>: <why>". A plugin that does not know the check holds nothing up,
 * as in XenCenter.
 */
export async function testSafe(s: PoolSession, host: string, hostName: string, url: string): Promise<string | null> {
  let r: string;
  try {
    r = await plugin(s, host, "testSafe2Upgrade", url);
  } catch {
    return null;
  }
  r = r.toLowerCase();
  if (r === "true") return null;
  return `${hostName}: ${NOT_SAFE[r] ?? "Disk repartitioning is not possible."}`;
}

/** The control domain's memory after the upgrade, in bytes; null when the plugin does not say. */
export async function dom0MemoryAfterUpgrade(s: PoolSession, host: string, url: string): Promise<number | null> {
  try {
    const r = await plugin(s, host, "getDom0DefaultMemory", url);
    return /^\d+$/.test(r.trim()) ? Number(r.trim()) : null;
  } catch {
    return null;
  }
}

/** XenCenter's version thresholds on platform_version: Cloud (8.x) and Nile (8.4 and later). */
export const CLOUD_PLATFORM = "3.2.50";
export const NILE_PLATFORM = "3.3.50";
export const atLeast = (platform: string | null | undefined, min: string) => !!platform && compareVersions(platform, min) >= 0;

/** The XenServer version on the installation files: product version, e.g. "9.0.0". */
export async function installVersion(s: PoolSession, host: string, url: string): Promise<{ product: string | null; platform: string | null }> {
  const r = await plugin(s, host, "getVersion", url);
  const v = JSON.parse(r) as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
  return { product: str(v["product-version"]), platform: str(v["platform-version"]) };
}

/** The end user agreement on the installation files. */
export async function installEua(s: PoolSession, host: string, url: string): Promise<string | null> {
  const r = await plugin(s, host, "getEUA", url);
  const v = JSON.parse(r) as { eua?: unknown };
  return typeof v.eua === "string" && v.eua.trim() ? v.eua : null;
}

/**
 * Prepares the host to boot the installer at its next restart. As XenCenter:
 * anything but "true" is the error.
 */
export async function prepareHost(s: PoolSession, host: string, url: string): Promise<void> {
  let r: string;
  try {
    r = await plugin(s, host, "main", url);
  } catch (err) {
    throw new Error(pluginError(err));
  }
  if (r.toLowerCase() !== "true") throw new Error(maskUrl(r));
}

/** "8.4.0" < "9.0.0": negative, zero or positive. Non-numeric parts count as 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((x) => parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** A host's XenServer version as the job compares it before and after: product and platform version. */
export function versionKey(sv: Record<string, unknown> | undefined): string {
  const v = sv ?? {};
  return `${String(v.product_version ?? "")}|${String(v.platform_version ?? "")}`;
}

/** "XenServer 8.4.0" from a host's software_version. */
export function versionText(sv: Record<string, unknown> | undefined): string {
  const v = sv ?? {};
  return `${String(v.product_brand ?? "XenServer")} ${String(v.product_version ?? "")}`.trim();
}
