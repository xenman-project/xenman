import fs from "fs";
import path from "path";
import { writeFileAtomic } from "./atomic-write";
import { currentVersion, installedRelease, isInstalling, updatesEnabled } from "./appliance-update";
import { readRequestResult, requestPending, submitRequest } from "./os-update";

// XenMan releases from the internet: which channel the appliance follows,
// what the last look at GitHub found, and the daily look itself. Looking and
// downloading are done by the root side (os-request.js); this only asks.

const DATA_DIR = process.env.DATA_DIR || "/app/data";
// In the data directory itself, not updates/: the data backup an update takes
// leaves updates/ out, and the channel is a setting worth keeping.
const SETTINGS_FILE = path.join(DATA_DIR, "release-updates.json");
// Written by root; read here.
const CHECK_FILE = path.join(DATA_DIR, "updates", "release-check.json");
const VM_TOOLS_FILE = path.join(DATA_DIR, "updates", "vm-tools.json");

export const CHANNELS = ["stable", "beta", "development"] as const;
export type Channel = (typeof CHANNELS)[number];

export const CHANNEL_LABEL: Record<Channel, string> = {
  stable: "Stable",
  beta: "Beta",
  development: "Development",
};

/** The first stable release. Until it is installed, an appliance follows Beta by default. */
const FIRST_STABLE = "1.1.0";

const DAY_MS = 24 * 60 * 60 * 1000;
const TICK_MS = 60 * 60 * 1000;

export interface ReleaseSettings {
  channel: Channel;
  /** Look once a day. Off: no connection to GitHub unless someone selects Check Now. */
  autoCheck: boolean;
}

export interface ReleaseInfo {
  tag: string;
  version: string;
  title: string;
  prerelease: boolean;
  beta: boolean;
  publishedAt: string | null;
  url: string | null;
  size: number | null;
  notes: string;
}

export interface ReleaseCheck {
  checkedAt: string;
  /** Who issued the certificate shown instead of GitHub's, when it could not be verified. */
  unverified?: string;
  releases?: ReleaseInfo[];
  error?: string;
}

// ─── versions ───────────────────────────────────────────────────────────────

/** [major, minor, patch, rc]; a final release sorts after its release candidates. null: not a release version. */
export function parseVersion(v: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(v.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? Infinity : Number(m[4])];
}

/** Negative, zero or positive, like a sort comparator. Unparsable versions sort first. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 0; i < 4; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export function inChannel(r: Pick<ReleaseInfo, "prerelease" | "beta">, channel: Channel): boolean {
  if (channel === "development") return true;
  if (r.prerelease) return false;
  return channel === "beta" || !r.beta;
}

/** The newest release of a channel, or null if it has none. */
export function newestIn(releases: ReleaseInfo[], channel: Channel): ReleaseInfo | null {
  const list = releases.filter((r) => parseVersion(r.version) && inChannel(r, channel));
  list.sort((a, b) => compareVersions(b.version, a.version));
  return list[0] ?? null;
}

/**
 * Whether `release` is worth offering on top of `installed`. A test build has
 * no release version: there a release counts as newer if it was published
 * after the test build was built -- the updater, which goes by build time,
 * would refuse anything older anyway.
 */
export function isNewer(release: ReleaseInfo, installed: string, installedBuiltAt?: string | null): boolean {
  if (parseVersion(installed)) return compareVersions(release.version, installed) > 0;
  const built = installedBuiltAt ? Date.parse(installedBuiltAt) : NaN;
  const published = release.publishedAt ? Date.parse(release.publishedAt) : NaN;
  return Number.isNaN(built) || Number.isNaN(published) || published > built;
}

export function defaultChannel(installed: string): Channel {
  const v = parseVersion(installed);
  return v && v[3] === Infinity && compareVersions(installed, FIRST_STABLE) >= 0 ? "stable" : "beta";
}

// ─── settings and the last check ────────────────────────────────────────────

export function readSettings(): ReleaseSettings {
  let stored: Partial<ReleaseSettings> = {};
  try {
    stored = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf-8"));
  } catch {
    // never changed: the defaults
  }
  return {
    channel: CHANNELS.includes(stored.channel as Channel) ? (stored.channel as Channel) : defaultChannel(currentVersion()),
    autoCheck: stored.autoCheck !== false,
  };
}

export function writeSettings(settings: ReleaseSettings): void {
  writeFileAtomic(SETTINGS_FILE, JSON.stringify(settings, null, 2) + "\n");
}

/** What root wrote, checked for shape: it sits where XenMan could write it too. */
export function readCheck(): ReleaseCheck | null {
  try {
    const raw = JSON.parse(fs.readFileSync(CHECK_FILE, "utf-8"));
    if (!raw || typeof raw.checkedAt !== "string") return null;
    const releases = Array.isArray(raw.releases)
      ? (raw.releases as ReleaseInfo[]).filter((r) => r && typeof r.tag === "string" && typeof r.version === "string")
      : undefined;
    return {
      checkedAt: raw.checkedAt,
      releases,
      error: typeof raw.error === "string" ? raw.error : undefined,
      unverified: typeof raw.unverified === "string" ? raw.unverified : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * The newest VM Tools for Windows XenServer has published, as of the last look
 * for releases. null: never found, or not on the appliance.
 */
export function publishedVmTools(): string | null {
  try {
    const { windows } = JSON.parse(fs.readFileSync(VM_TOOLS_FILE, "utf-8"));
    return typeof windows === "string" && /^\d{1,5}(\.\d{1,5}){3}$/.test(windows) ? windows : null;
  } catch {
    return null;
  }
}

export interface ReleaseOffer {
  installed: string;
  settings: ReleaseSettings;
  check: ReleaseCheck | null;
  /** Newest release per channel, for the channel dialog. */
  newest: Record<Channel, string | null>;
  /** The release to offer in the chosen channel, if it is newer than what runs. */
  available: ReleaseInfo | null;
}

export function releaseOffer(): ReleaseOffer {
  const installed = currentVersion();
  const settings = readSettings();
  const check = readCheck();
  const releases = check?.releases ?? [];
  const newest = Object.fromEntries(
    CHANNELS.map((c) => [c, newestIn(releases, c)?.version ?? null]),
  ) as Record<Channel, string | null>;
  const top = newestIn(releases, settings.channel);
  const builtAt = installedRelease()?.builtAt ?? null;
  return { installed, settings, check, newest, available: top && isNewer(top, installed, builtAt) ? top : null };
}

/** The release-check or release-fetch the root side is working on or last finished. */
export function releaseRequest() {
  const r = readRequestResult();
  return r && (r.action === "release-check" || r.action === "release-fetch") ? r : null;
}

// ─── the daily look ─────────────────────────────────────────────────────────

let started = false;

/**
 * Due when the last look is a day old. Also once after a start while the VM
 * Tools version is not known: the look before an update may have been by a
 * XenMan that did not ask for it yet.
 */
export function lookDue(last: string | undefined, toolsKnown: boolean, lookedSinceStart: boolean, now = Date.now()): boolean {
  if (!last || !(now - Date.parse(last) < DAY_MS)) return true;
  return !toolsKnown && !lookedSinceStart;
}

/**
 * Once a day, at a minute of its own: each appliance picks a random start, so
 * a fleet does not ask GitHub all at the same moment. Never across another
 * request or an application update; the next tick tries again.
 */
export function startReleaseChecker(): void {
  if (started || !updatesEnabled()) return;
  started = true;
  let looked = false;
  const tick = () => {
    try {
      if (!readSettings().autoCheck || requestPending() || isInstalling()) return;
      if (!lookDue(readCheck()?.checkedAt, publishedVmTools() !== null, looked)) return;
      submitRequest("release-check", "system");
      looked = true;
    } catch (err) {
      console.error(`[release-check] ${err instanceof Error ? err.message : err}`);
    }
  };
  setTimeout(() => {
    tick();
    setInterval(tick, TICK_MS).unref();
  }, Math.floor(Math.random() * TICK_MS)).unref();
}
