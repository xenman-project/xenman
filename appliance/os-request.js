#!/usr/bin/env node
//
// Carries out what the web interface asks about the operating system: change
// the update policy or the proxy, look for new security updates, install them
// now, restart, look for and download XenMan releases. Runs as
// root, as xenman-os-request, started by xenman-os-request.path when the
// request file appears.
//
// XenMan runs unprivileged and never touches apt or systemctl itself. It
// writes a request into its own data directory, and this decides. Everything
// in that file is treated as hostile: the actions are a fixed list, values go
// on as arguments rather than through a shell, and the file is opened without
// following symlinks -- otherwise XenMan could point it at /etc/shadow and
// read the answer back from an error message.

"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");
const { writeFile } = require("./data-write");

const REQUEST_FILE =
  process.env.OS_REQUEST_FILE || "/var/lib/xenman/updates/os-request.json";
const RESULT_FILE =
  process.env.OS_RESULT_FILE || "/var/lib/xenman/updates/os-request-result.json";
const OS_POLICY = process.env.OS_POLICY || "/usr/local/sbin/xenman-os-policy";
const OS_UPDATE = process.env.OS_UPDATE || "/usr/local/sbin/xenman-os-update";
// Set by xenman-updater while it changes the appliance.
const APP_UPDATE_MARKER =
  process.env.APP_UPDATE_MARKER || "/var/backups/xenman-system/pending";
const AUDIT_FILE = process.env.AUDIT_FILE || "/var/lib/xenman/audit.jsonl";
const AUDIT_APPEND = process.env.AUDIT_APPEND || "/usr/local/lib/xenman/audit-append.js";
const APT_GET = process.env.APT_GET || "apt-get";
// apt's own record of the last successful refresh; XenMan shows it as "last checked".
const UPDATE_STAMP =
  process.env.UPDATE_STAMP || "/var/lib/apt/periodic/update-success-stamp";

// The proxy apt uses. Not shipped by any update package, so none resets it.
const PROXY_CONF = process.env.PROXY_CONF || "/etc/apt/apt.conf.d/90xenman-proxy";
const PROXY_INFO = process.env.PROXY_INFO || "/etc/xenman/proxy.json";

// The NTP servers set in the web interface; without the file, Debian's apply.
const NTP_CONF = process.env.NTP_CONF || "/etc/systemd/timesyncd.conf.d/50-xenman.conf";
const ZONEINFO = process.env.ZONEINFO || "/usr/share/zoneinfo";
const TIMEDATECTL = process.env.TIMEDATECTL || "timedatectl";
const MAX_NTP_SERVERS = 5;

const MAX_BYTES = 16 * 1024;
const NETWORK = process.env.XENMAN_NETWORK || "/usr/local/sbin/xenman-network";
const FIREWALL = process.env.XENMAN_FIREWALL || "/usr/local/sbin/xenman-firewall";
const ACTIONS = ["set-policy", "set-proxy", "set-time", "set-network", "set-firewall", "check", "install-now", "reboot",
  "release-check", "release-fetch", "set-ca"];

// Certificate authorities added in the web interface, such as the one of a
// firewall that inspects HTTPS. In Debian's place for local ones, so
// update-ca-certificates puts them into the bundle curl uses; and what the web
// interface may show, beside it.
const CA_DIR = process.env.CA_DIR || "/usr/local/share/ca-certificates/xenman";
const CA_INFO = process.env.CA_INFO || "/etc/xenman/trusted-ca.json";
const UPDATE_CA = process.env.UPDATE_CA || "update-ca-certificates";
const MAX_CAS = 10;

// XenMan releases. The API address and the extras below are for the tests:
// set in this unit's environment only, which XenMan cannot reach.
const RELEASES_API = process.env.RELEASES_API || "https://api.github.com/repos/xenman-project/xenman";
const RELEASE_HOSTS = (process.env.RELEASE_HOSTS || "").split(/\s+/).filter(Boolean);
const RELEASE_CA = process.env.RELEASE_CA || "";
const RELEASE_TMP = process.env.RELEASE_TMP || "/var/tmp";
const CURL = process.env.CURL || "curl";
// What a download is checked against before it is staged; the updater checks again.
const XENUP = process.env.XENUP || "/usr/local/lib/xenman/xenup.js";
const RELEASE_KEY = process.env.RELEASE_KEY || "/etc/xenman/release-key.pub";
// Both beside the result file, in the directory XenMan reads.
const RELEASE_CHECK_FILE = path.join(path.dirname(RESULT_FILE), "release-check.json");
const STAGED_PACKAGE = path.join(path.dirname(RESULT_FILE), "pending.xenup");
// The newest XenServer VM Tools for Windows, from the address their Management
// Agent asks for its own updates (9.4.0 and later). Only the version is taken.
const VM_TOOLS_URL = process.env.VM_TOOLS_URL || "https://pvupdates.vmd.citrix.com/";
const VM_TOOLS_FILE = path.join(path.dirname(RESULT_FILE), "vm-tools.json");
const VM_TOOLS_VERSION_RE = /^\d{1,5}(\.\d{1,5}){3}$/;
const RELEASE_TAG_RE = /^v\d{1,4}\.\d{1,4}\.\d{1,4}(?:-rc\.\d{1,4})?$/;
const MAX_LIST_BYTES = 8 * 1024 * 1024;
// As for an upload (appliance-update.ts); a package is about 60 MB.
const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;
const MAX_NOTES = 8000;
const INSTALL_TIMEOUT_MS = 45 * 60 * 1000;
const CHECK_TIMEOUT_MS = 10 * 60 * 1000;

function log(message) {
  console.log(`xenman-os-request: ${message}`);
}

/**
 * The result the web interface polls; written whole, never half, and never
 * through a link XenMan could have put in its place (data-write.js).
 */
function writeResult(result) {
  writeFile(RESULT_FILE, JSON.stringify(result, null, 2) + "\n", { mode: 0o644 });
}

function audit(action, target, detail) {
  if (!fs.existsSync(path.dirname(AUDIT_FILE))) return;
  spawnSync(process.execPath, [AUDIT_APPEND, "--file", AUDIT_FILE, "--action", action,
    "--outcome", "success", "--target", target, "--detail", detail], { stdio: "ignore" });
}

/**
 * Opens without following a symlink and reads at most MAX_BYTES of a regular
 * file. The file is removed straight away, valid or not, so that the path unit
 * re-arms instead of starting this again and again on the same bad request.
 *
 * O_NONBLOCK because a named pipe put in its place would otherwise block the
 * open until something wrote to it, leaving this root service hanging; with
 * it the open returns, and the regular-file check below refuses the pipe.
 */
function takeRequest() {
  let fd;
  try {
    fd = fs.openSync(
      REQUEST_FILE,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (err) {
    try { fs.unlinkSync(REQUEST_FILE); } catch { /* already gone */ }
    return { error: err.code === "ENOENT" ? null : "the request file is not a regular file" };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { error: "the request file is not a regular file" };
    if (stat.size > MAX_BYTES) return { error: "the request is too large" };
    const buffer = Buffer.alloc(stat.size);
    fs.readSync(fd, buffer, 0, stat.size, 0);
    return { text: buffer.toString("utf-8") };
  } finally {
    fs.closeSync(fd);
    try { fs.unlinkSync(REQUEST_FILE); } catch { /* already gone */ }
  }
}

/** Anything that reaches the audit log or a message gets squeezed into shape. */
function label(value) {
  return typeof value === "string"
    ? value.replace(/[^\p{L}\p{N}_.@ -]/gu, "").slice(0, 64) || "unknown"
    : "unknown";
}

function policyFlags(policy) {
  if (!policy || typeof policy !== "object") return { error: "no policy in the request" };
  const flags = [];
  if (policy.mode !== undefined) flags.push("--mode", String(policy.mode));
  if (policy.days !== undefined) {
    if (!Array.isArray(policy.days) || !policy.days.every((d) => /^[A-Za-z]{3}$/.test(d))) {
      return { error: "days must be three-letter weekday names" };
    }
    flags.push("--days", policy.days.join(","));
  }
  if (policy.time !== undefined) flags.push("--time", String(policy.time));
  if (policy.timezone !== undefined) flags.push("--timezone", String(policy.timezone));
  if (policy.rebootInWindow !== undefined) {
    if (typeof policy.rebootInWindow !== "boolean") return { error: "rebootInWindow must be true or false" };
    flags.push("--reboot", policy.rebootInWindow ? "yes" : "no");
  }
  if (flags.length === 0) return { error: "the policy request changes nothing" };
  return { flags };
}

/**
 * apt-get update. Returns null on success, otherwise why not, in apt's words.
 * --error-on=any: without it apt reports success even when no source could be
 * reached, and "nothing pending" would be a lie.
 */
function refreshLists() {
  const run = spawnSync(APT_GET, ["update", "-q", "--error-on=any"], {
    encoding: "utf-8",
    timeout: CHECK_TIMEOUT_MS,
  });
  if (run.status === 0) {
    fs.mkdirSync(path.dirname(UPDATE_STAMP), { recursive: true });
    fs.writeFileSync(UPDATE_STAMP, "");
    return null;
  }
  const lines = (run.stderr || "").split("\n").map((l) => l.trim());
  // "E: Failed to fetch <url>  407  Proxy Authentication Required [IP: ...]":
  // the reason after the URL says more than apt's closing summary.
  const fetch = lines.find((l) => /^[EW]: Failed to fetch \S+\s{2,}\S/.test(l));
  const reason = fetch
    ? fetch.replace(/^[EW]: Failed to fetch \S+\s+/, "")
    : (lines.filter((l) => /^[EW]:/.test(l)).pop() || "").replace(/^[EW]:\s*/, "");
  if (run.error && run.error.code === "ETIMEDOUT") return "no answer within ten minutes";
  return reason.replace(/\s{2,}/g, " ").slice(0, 300) || "apt-get update failed";
}

// ─── proxy ──────────────────────────────────────────────────────────────────

const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$|^\[[0-9A-Fa-f:.]{2,45}\]$/;

/**
 * Checks the proxy the request asks for; null means "connect directly". A
 * missing password with an unchanged login keeps the one already stored, so
 * the web interface never has to know it.
 */
function proxyFromRequest(p) {
  if (p === null) return { proxy: null };
  if (!p || typeof p !== "object") return { error: "no proxy in the request" };
  const host = typeof p.host === "string" ? p.host.trim() : "";
  if (!host || host.length > 253 || !HOST_RE.test(host)) return { error: "the proxy host is not a valid name or address" };
  const port = Number(p.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: "the proxy port must be between 1 and 65535" };
  const printable = (v, max) => typeof v === "string" && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);
  const username = p.username === undefined || p.username === "" ? "" : p.username;
  if (username && !printable(username, 128)) return { error: "the proxy login is not valid" };
  let password = "";
  if (p.password !== undefined && p.password !== "") {
    if (!printable(p.password, 256)) return { error: "the proxy password is not valid" };
    password = p.password;
  } else if (username) {
    const current = readProxy();
    if (current && current.username === username) password = current.password;
  }
  return { proxy: { host, port, username, password: username ? password : "" } };
}

/** The proxy as stored, password included -- root only. */
function readProxy() {
  try {
    const text = fs.readFileSync(PROXY_CONF, "utf-8");
    const m = /^Acquire::http::Proxy "([^"]+)";$/m.exec(text);
    if (!m) return null;
    const url = new URL(m[1]);
    return {
      host: url.hostname,
      port: Number(url.port) || 80,
      username: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    };
  } catch {
    return null;
  }
}

function writeAtomic(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.xenman-new`;
  fs.writeFileSync(tmp, content, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

/**
 * The apt configuration, readable by root only because it carries the
 * password, and next to it what the web interface may show: no password.
 * Everything in the URL is percent-encoded, so nothing can end the quoted
 * value and add configuration of its own.
 */
function writeProxy(proxy) {
  if (!proxy) {
    for (const f of [PROXY_CONF, PROXY_INFO]) {
      try { fs.unlinkSync(f); } catch { /* not there */ }
    }
    return;
  }
  const auth = proxy.username
    ? `${encodeURIComponent(proxy.username)}${proxy.password ? `:${encodeURIComponent(proxy.password)}` : ""}@`
    : "";
  const url = `http://${auth}${proxy.host}:${proxy.port}/`;
  writeAtomic(PROXY_CONF,
    "// Managed by XenMan (Settings > Security Updates > Proxy); changes here are overwritten.\n" +
    `Acquire::http::Proxy "${url}";\nAcquire::https::Proxy "${url}";\n`, 0o600);
  writeAtomic(PROXY_INFO, JSON.stringify({
    host: proxy.host,
    port: proxy.port,
    username: proxy.username || null,
    hasPassword: Boolean(proxy.password),
    changedAt: new Date().toISOString(),
  }, null, 2) + "\n", 0o644);
}

// ─── time ───────────────────────────────────────────────────────────────────

const ZONE_RE = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+){0,2}$/;
const IPV6_RE = /^[0-9A-Fa-f:.]{2,45}$/;

/** Checks the time settings the request asks for. */
function timeFromRequest(t) {
  if (!t || typeof t !== "object") return { error: "no time settings in the request" };
  const time = {};
  if (t.timezone !== undefined) {
    // A real file under zoneinfo, reached without ".." or a symlink out of it.
    const file = path.join(ZONEINFO, String(t.timezone));
    let ok = typeof t.timezone === "string" && ZONE_RE.test(t.timezone);
    try {
      ok = ok && fs.statSync(file).isFile() && fs.realpathSync(file).startsWith(fs.realpathSync(ZONEINFO) + path.sep);
    } catch {
      ok = false;
    }
    if (!ok) return { error: "unknown time zone" };
    time.timezone = t.timezone;
  }
  if (t.ntpServers !== undefined) {
    if (!Array.isArray(t.ntpServers) || t.ntpServers.length > MAX_NTP_SERVERS) {
      return { error: `at most ${MAX_NTP_SERVERS} NTP servers` };
    }
    for (const s of t.ntpServers) {
      const ok = typeof s === "string" && s.length <= 253 &&
        (HOST_RE.test(s) && !s.startsWith("[") || (s.includes(":") && IPV6_RE.test(s)));
      if (!ok) return { error: "an NTP server is not a valid name or address" };
    }
    time.ntpServers = [...new Set(t.ntpServers)];
  }
  if (time.timezone === undefined && time.ntpServers === undefined) return { error: "the time request changes nothing" };
  return { time };
}

function writeNtp(servers) {
  if (servers.length === 0) {
    try { fs.unlinkSync(NTP_CONF); } catch { /* not there */ }
    return;
  }
  writeAtomic(NTP_CONF,
    "# Managed by XenMan (Settings > Date & Time); changes here are overwritten.\n" +
    `[Time]\nNTP=${servers.join(" ")}\n`, 0o644);
}

// ─── XenMan releases ────────────────────────────────────────────────────────
//
// The web interface asks; this connects. Two reasons it is not XenMan itself:
// only root can read the proxy password, and what is installed stays decided
// here and in xenman-updater -- XenMan cannot name a URL, only a tag, and the
// download is staged exactly as an upload is, to be checked against the
// release key by the updater like any other package.

/** github.com, its API and its download servers; nothing a redirect may lead elsewhere to. */
function releaseHostAllowed(url) {
  if (url.protocol !== "https:") return false;
  if (RELEASE_HOSTS.length) return RELEASE_HOSTS.includes(url.host);
  const h = url.hostname;
  return h === "github.com" || h === "api.github.com" || h.endsWith(".githubusercontent.com");
}

/**
 * curl's environment: the appliance's proxy, if one is set, and nothing else
 * that could send it elsewhere. Through the environment rather than the
 * command line, where every user on the machine could read the password.
 */
function curlEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(https?|all|no)_proxy$/i.test(k)) delete env[k];
  }
  const proxy = readProxy();
  if (proxy) {
    const auth = proxy.username
      ? `${encodeURIComponent(proxy.username)}${proxy.password ? `:${encodeURIComponent(proxy.password)}` : ""}@`
      : "";
    env.https_proxy = `http://${auth}${proxy.host}:${proxy.port}/`;
  }
  return env;
}

/**
 * curl's own words: the "curl: (N) ..." line, not the explanation some errors
 * add after it. Never the proxy URL, which carries the password.
 */
function curlMessage(stderr) {
  const lines = String(stderr || "").trim().split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /^curl: \(\d+\)/.test(l)) || lines[0] || "";
  const code = (/^curl: \((\d+)\)/.exec(line) || [])[1];
  const text = line.replace(/^curl: \(\d+\)\s*/, "").replace(/\s*More details here:.*$/, "")
    .replace(/https?:\/\/[^\s@]*@/g, "").slice(0, 200) || "the connection failed";
  // 60: the certificate GitHub presented could not be verified -- most often
  // a firewall that inspects HTTPS with a certificate of its own, or a clock
  // far enough off that GitHub's certificate is not valid yet.
  if (code === "60") return `${text} -- a firewall that inspects HTTPS, or a wrong appliance time, can cause this`;
  return text;
}

const CA_BUNDLE = process.env.CA_BUNDLE || "/etc/ssl/certs/ca-certificates.crt";
const OPENSSL = process.env.OPENSSL || "openssl";

/**
 * After a certificate error: who issued the certificate this appliance was
 * shown. A firewall that inspects HTTPS names itself here; GitHub's own chain
 * ends at Sectigo or USERTrust. Asked through the same proxy, its password
 * passed to openssl through the environment, not the command line.
 */
function certificateIssuer(url) {
  if (!fs.existsSync(CA_BUNDLE)) return "an unknown authority (this appliance has no list of trusted certificates)";
  const host = url.hostname;
  const port = url.port || "443";
  const args = ["s_client", "-connect", `${host}:${port}`, "-servername", host, "-showcerts"];
  const env = { ...process.env };
  const proxy = readProxy();
  if (proxy) {
    args.push("-proxy", `${proxy.host}:${proxy.port}`);
    if (proxy.username) {
      args.push("-proxy_user", proxy.username);
      if (proxy.password) {
        env.XENMAN_PROXY_PASS = proxy.password;
        args.push("-proxy_pass", "env:XENMAN_PROXY_PASS");
      }
    }
  }
  if (RELEASE_CA) args.push("-CAfile", RELEASE_CA);
  const run = spawnSync(OPENSSL, args, { input: "", encoding: "utf-8", timeout: 20000, env });
  const issuers = String(run.stdout || "").split("\n").map((l) => /^\s*i:(.*)$/.exec(l)).filter(Boolean).map((m) => m[1].trim());
  if (!issuers.length) return null;
  const top = issuers[issuers.length - 1];
  const cn = (/CN\s*=\s*([^,\/]+)/.exec(top) || [])[1] || top;
  const org = (/O\s*=\s*([^,\/]+)/.exec(top) || [])[1];
  return `${label(cn.trim())}${org && org.trim() !== cn.trim() ? ` (${label(org.trim())})` : ""}`;
}

/**
 * Downloads `url` to `out`, following redirects one at a time so that each
 * hop's host is checked before it is contacted. Calls `progress(bytes)` about
 * once a second; stops at `maxBytes` whether or not the server announced the size.
 *
 * A certificate this appliance cannot verify -- a firewall that inspects HTTPS
 * shows its own -- does not stop it: `tls.unverified` records who issued it,
 * and this and every later download of the same request go on without the
 * check. What makes a package safe to install is its signature, checked
 * against the release key right after the download and again by the updater,
 * as apt relies on Debian's signatures over plain HTTP. The worst a party in
 * between can do is offer a wrong list.
 */
async function fetchTo(url, out, { maxBytes, maxSeconds, accept, progress, tls, from = "GitHub", allowed = releaseHostAllowed }) {
  const { spawn } = require("child_process");
  let current = url;
  for (let hop = 0; hop < 6; hop++) {
    let u;
    try { u = new URL(current); } catch { throw new Error(`${from} sent an invalid address`); }
    if (!allowed(u)) throw new Error(`refusing to connect to ${label(u.host)}`);
    const args = ["-sS", "--proto", "=https", "--connect-timeout", "30", "--max-time", String(maxSeconds),
      "--max-filesize", String(maxBytes), "-o", out, "-w", "%{http_code} %{redirect_url}",
      "-H", "User-Agent: XenMan-Appliance", "-H", `Accept: ${accept}`];
    if (RELEASE_CA) args.push("--cacert", RELEASE_CA);
    if (tls.unverified) args.push("--insecure");
    args.push(u.href);
    const { code, stdout, stderr } = await new Promise((resolve) => {
      const child = spawn(CURL, args, { env: curlEnv(), stdio: ["ignore", "pipe", "pipe"] });
      let so = "", se = "", tooBig = false;
      child.stdout.on("data", (d) => { so += d; });
      child.stderr.on("data", (d) => { se += d; });
      const timer = setInterval(() => {
        let size = 0;
        try { size = fs.statSync(out).size; } catch { /* not yet */ }
        if (size > maxBytes) { tooBig = true; child.kill("SIGTERM"); }
        else if (progress) progress(size);
      }, 1000);
      child.on("error", (err) => { se += err.message; });
      child.on("close", (c) => {
        clearInterval(timer);
        resolve({ code: tooBig ? -1 : c, stdout: so, stderr: tooBig ? "the download is larger than expected" : se });
      });
    });
    if (code === 60 && !tls.unverified) {
      tls.unverified = certificateIssuer(u) || "an unknown authority";
      log(`${u.host}: certificate issued by ${tls.unverified}, not verifiable here -- going on, the package signature decides`);
      continue; // the same hop again, without the check
    }
    if (code !== 0) throw new Error(curlMessage(stderr));
    const [status, redirect] = stdout.trim().split(/\s+/);
    if (/^30[12378]$/.test(status) && redirect) {
      current = new URL(redirect, u).href;
      continue;
    }
    if (status !== "200") {
      let reason = "";
      try { reason = String(JSON.parse(fs.readFileSync(out, "utf-8")).message || ""); } catch { /* not JSON */ }
      throw new Error(`${from} answered HTTP ${label(status)}${reason ? ` (${label(reason)})` : ""}`);
    }
    return;
  }
  throw new Error("too many redirects");
}

/** What the web interface may know about a release that carries an update package. */
function releaseInfo(r) {
  if (!r || typeof r !== "object" || r.draft) return null;
  const tag = String(r.tag_name || "");
  if (!RELEASE_TAG_RE.test(tag)) return null;
  const assets = Array.isArray(r.assets) ? r.assets : [];
  const pkg = assets.find((a) => a && a.name === `xenman-${tag}.xenup`);
  const sum = assets.find((a) => a && a.name === `xenman-${tag}.xenup.sha256`);
  if (!pkg || !sum) return null;
  const title = String(r.name || tag).slice(0, 120);
  const page = String(r.html_url || "");
  return {
    tag,
    version: tag.slice(1),
    title,
    prerelease: Boolean(r.prerelease),
    beta: /\(Beta\)/i.test(title),
    publishedAt: typeof r.published_at === "string" ? r.published_at : null,
    url: /^https:\/\/github\.com\//.test(page) ? page : null,
    size: Number(pkg.size) || null,
    notes: String(r.body || "").slice(0, MAX_NOTES),
  };
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(RELEASE_TMP, "xenman-release-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

/**
 * The newest VM Tools for Windows, for the VM list to compare with. On the way
 * with the look for XenMan releases, never in its way: without an answer the
 * last known version stays.
 */
async function vmToolsCheck() {
  try {
    const version = await withTempDir(async (dir) => {
      const file = path.join(dir, "vm-tools.json");
      await fetchTo(VM_TOOLS_URL, file, {
        maxBytes: 64 * 1024, maxSeconds: 30, accept: "application/json", tls: { unverified: null }, from: "XenServer",
        allowed: (u) => u.protocol === "https:" && u.host === new URL(VM_TOOLS_URL).host,
      });
      let v;
      try { v = JSON.parse(fs.readFileSync(file, "utf-8")).version; } catch { /* below */ }
      if (typeof v !== "string" || !VM_TOOLS_VERSION_RE.test(v)) throw new Error("XenServer sent no version");
      return v;
    });
    writeFile(VM_TOOLS_FILE, JSON.stringify({ checkedAt: new Date().toISOString(), windows: version }, null, 2) + "\n", { mode: 0o644 });
  } catch (err) {
    log(`VM Tools version: ${err.message}`);
  }
}

async function releaseCheck(base, done) {
  writeResult({ ...base, state: "running", message: "looking for XenMan releases" });
  const vmTools = vmToolsCheck();
  const checkedAt = new Date().toISOString();
  const tls = { unverified: null };
  try {
    const releases = await withTempDir(async (dir) => {
      const file = path.join(dir, "releases.json");
      await fetchTo(`${RELEASES_API}/releases?per_page=50`, file,
        { maxBytes: MAX_LIST_BYTES, maxSeconds: 60, accept: "application/vnd.github+json", tls });
      let list;
      try { list = JSON.parse(fs.readFileSync(file, "utf-8")); } catch { list = null; }
      if (!Array.isArray(list)) throw new Error("GitHub sent no release list");
      return list.map(releaseInfo).filter(Boolean);
    });
    await vmTools;
    writeFile(RELEASE_CHECK_FILE, JSON.stringify({ checkedAt, unverified: tls.unverified, releases }, null, 2) + "\n", { mode: 0o644 });
    return done("done", `${releases.length} release${releases.length === 1 ? "" : "s"} found`);
  } catch (err) {
    await vmTools;
    writeFile(RELEASE_CHECK_FILE, JSON.stringify({ checkedAt, error: err.message }, null, 2) + "\n", { mode: 0o644 });
    return done("failed", `could not reach GitHub: ${err.message}`);
  }
}

async function releaseFetch(base, request, done) {
  const tag = typeof request.tag === "string" ? request.tag : "";
  if (!RELEASE_TAG_RE.test(tag)) return done("failed", "not a XenMan release");
  const running = (message) => writeResult({ ...base, state: "running", message });
  running(`downloading ${tag}`);
  const tls = { unverified: null };
  try {
    const sha = await withTempDir(async (dir) => {
      // The release asked for GitHub again, not the list the web interface
      // read: that file sits where XenMan can write it.
      const meta = path.join(dir, "release.json");
      await fetchTo(`${RELEASES_API}/releases/tags/${tag}`, meta,
        { maxBytes: MAX_LIST_BYTES, maxSeconds: 60, accept: "application/vnd.github+json", tls });
      let release;
      try { release = JSON.parse(fs.readFileSync(meta, "utf-8")); } catch { release = null; }
      if (!release || release.tag_name !== tag || release.draft) throw new Error(`GitHub has no release ${tag}`);
      const assets = Array.isArray(release.assets) ? release.assets : [];
      const asset = (name) => {
        const a = assets.find((x) => x && x.name === name);
        if (!a || typeof a.browser_download_url !== "string") throw new Error(`release ${tag} has no ${name}`);
        return a;
      };
      const pkgAsset = asset(`xenman-${tag}.xenup`);
      const sumAsset = asset(`xenman-${tag}.xenup.sha256`);
      if (Number(pkgAsset.size) > MAX_PACKAGE_BYTES) throw new Error("the package is larger than expected");

      const sumFile = path.join(dir, "package.sha256");
      await fetchTo(sumAsset.browser_download_url, sumFile,
        { maxBytes: 4096, maxSeconds: 60, accept: "application/octet-stream", tls });
      const m = /^([0-9a-f]{64})\b/i.exec(fs.readFileSync(sumFile, "utf-8").trim());
      if (!m) throw new Error("the checksum file is not valid");
      const expected = m[1].toLowerCase();

      const pkgFile = path.join(dir, "package.xenup");
      const total = Number(pkgAsset.size) || 0;
      const mb = (n) => Math.round(n / 1048576);
      let lastMb = -1;
      await fetchTo(pkgAsset.browser_download_url, pkgFile, {
        maxBytes: MAX_PACKAGE_BYTES,
        maxSeconds: 30 * 60,
        accept: "application/octet-stream",
        tls,
        progress: (bytes) => {
          if (mb(bytes) === lastMb) return;
          lastMb = mb(bytes);
          running(total ? `downloading ${tag}: ${mb(bytes)} of ${mb(total)} MB` : `downloading ${tag}: ${mb(bytes)} MB`);
        },
      });

      const actual = await new Promise((resolve, reject) => {
        const hash = require("crypto").createHash("sha256");
        fs.createReadStream(pkgFile).on("data", (d) => hash.update(d)).on("error", reject)
          .on("end", () => resolve(hash.digest("hex")));
      });
      if (actual !== expected) throw new Error("the download does not match its checksum");

      // The signature, now rather than only at installation: a package that
      // is not a genuine release of exactly this version is never staged --
      // whatever the connection was, and whoever sent the checksum.
      running(`checking the signature of ${tag}`);
      const verify = spawnSync(process.execPath, [XENUP, "verify", "--file", pkgFile, "--key", RELEASE_KEY],
        { encoding: "utf-8", timeout: 5 * 60 * 1000 });
      if (verify.status !== 0) throw new Error("the package is not signed with the XenMan release key");
      let manifest = null;
      try { manifest = JSON.parse(verify.stdout); } catch { /* checked below */ }
      if (!manifest || manifest.version !== tag) throw new Error(`the package is not release ${tag}`);

      // Staged under the one name the updater installs from, as an upload is;
      // through data-write.js, so a link XenMan put there is replaced, not followed.
      writeFile(STAGED_PACKAGE, fs.readFileSync(pkgFile), { mode: 0o644, ownerOf: path.dirname(STAGED_PACKAGE) });
      return actual;
    });
    const via = tls.unverified ? `, signature checked, certificate issued by ${tls.unverified}` : ", signature checked";
    audit("appliance_release_downloaded", tag, `sha256 ${sha}${via}, requested by ${base.requestedBy} in the web interface`);
    return done("done", `${tag} downloaded and ready to install${tls.unverified ? ` (signature checked, the connection went through a certificate issued by ${tls.unverified})` : ""}`);
  } catch (err) {
    return done("failed", `could not download ${tag}: ${err.message}`);
  }
}

// ─── trusted certificate authorities ────────────────────────────────────────

function nameOf(dn, key) {
  const m = new RegExp(`^${key}=(.*)$`, "m").exec(String(dn || ""));
  return m ? m[1].trim() : "";
}

/** The authorities added here, as the web interface shows them. */
function listCas() {
  const { X509Certificate } = require("crypto");
  let files = [];
  try { files = fs.readdirSync(CA_DIR).filter((f) => /^[0-9a-f]{64}\.crt$/.test(f)); } catch { /* none yet */ }
  const list = [];
  for (const f of files.sort()) {
    try {
      const c = new X509Certificate(fs.readFileSync(path.join(CA_DIR, f)));
      list.push({
        fingerprint: c.fingerprint256,
        name: nameOf(c.subject, "CN") || nameOf(c.subject, "O") || c.subject.split("\n")[0],
        organization: nameOf(c.subject, "O") || null,
        issuer: nameOf(c.issuer, "CN") || nameOf(c.issuer, "O") || null,
        validFrom: new Date(c.validFrom).toISOString(),
        validTo: new Date(c.validTo).toISOString(),
      });
    } catch { /* not readable as a certificate: not listed */ }
  }
  return list;
}

function writeCaInfo() {
  writeAtomic(CA_INFO, JSON.stringify(listCas(), null, 2) + "\n", 0o644);
}

/** Rebuilds the bundle; null on success, otherwise why not. */
function updateBundle() {
  const run = spawnSync(UPDATE_CA, ["--fresh"], { encoding: "utf-8", timeout: 120000 });
  if (run.status === 0) return null;
  return ((run.stderr || run.stdout || "").trim().split("\n").pop() || "update-ca-certificates failed").slice(0, 200);
}

function setCa(base, request, done) {
  const { X509Certificate } = require("crypto");
  const ca = request.ca;
  if (!ca || typeof ca !== "object") return done("failed", "no certificate in the request");

  if (ca.action === "add") {
    // One PEM block, and nothing else of the text: it is parsed, and what is
    // written is the certificate as parsed, never the bytes that came in.
    const m = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/.exec(String(ca.pem || ""));
    if (!m) return done("failed", "no PEM certificate in the request");
    let cert;
    try { cert = new X509Certificate(m[0]); } catch { return done("failed", "the certificate cannot be read"); }
    if (!cert.ca) return done("failed", "this is not a certificate authority -- add the root certificate the firewall issues its certificates with");
    if (Date.parse(cert.validTo) < Date.now()) return done("failed", "the certificate has expired");
    const hex = cert.fingerprint256.replace(/:/g, "").toLowerCase();
    const file = path.join(CA_DIR, `${hex}.crt`);
    const name = label(nameOf(cert.subject, "CN") || nameOf(cert.subject, "O") || "certificate");
    if (fs.existsSync(file)) return done("done", `${name} is already trusted`);
    if (listCas().length >= MAX_CAS) return done("failed", `at most ${MAX_CAS} certificates can be added`);
    writeAtomic(file, cert.toString(), 0o644);
    const failure = updateBundle();
    if (failure) {
      try { fs.unlinkSync(file); } catch { /* gone */ }
      updateBundle();
      writeCaInfo();
      return done("failed", `the certificate was not added: ${failure}`);
    }
    writeCaInfo();
    audit("os_ca_added", name, `fingerprint ${cert.fingerprint256}, requested by ${base.requestedBy} in the web interface`);
    return done("done", `${name} is now trusted`);
  }

  if (ca.action === "remove") {
    const fp = typeof ca.fingerprint === "string" ? ca.fingerprint.toUpperCase() : "";
    if (!/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fp)) return done("failed", "not a certificate fingerprint");
    const entry = listCas().find((c) => c.fingerprint === fp);
    if (!entry) return done("failed", "no such certificate");
    fs.unlinkSync(path.join(CA_DIR, `${fp.replace(/:/g, "").toLowerCase()}.crt`));
    const failure = updateBundle();
    writeCaInfo();
    audit("os_ca_removed", label(entry.name), `fingerprint ${fp}, requested by ${base.requestedBy} in the web interface`);
    if (failure) return done("failed", `removed, but the certificate list could not be rebuilt: ${failure}`);
    return done("done", `${label(entry.name)} is no longer trusted`);
  }

  return done("failed", "unknown certificate action");
}

async function main() {
  const taken = takeRequest();
  if (!taken.text && !taken.error) return; // nothing to do
  const base = { id: null, action: null, requestedBy: null, startedAt: new Date().toISOString() };

  const done = (state, message) => {
    writeResult({ ...base, state, message, finishedAt: new Date().toISOString() });
    log(`${base.action || "request"}: ${state}: ${message}`);
  };

  if (taken.error) return done("failed", taken.error);

  let request;
  try {
    request = JSON.parse(taken.text);
  } catch {
    // Not echoed back: whatever it was, it is not ours to repeat.
    return done("failed", "the request is not valid JSON");
  }

  base.id = typeof request.id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(request.id) ? request.id : null;
  base.action = ACTIONS.includes(request.action) ? request.action : null;
  base.requestedBy = label(request.requestedBy);
  if (!base.id) return done("failed", "the request has no valid id");
  if (!base.action) return done("failed", "unknown action");

  // An application update restarts and replaces things; nothing here should
  // run across it, least of all a restart of the whole appliance.
  if (fs.existsSync(APP_UPDATE_MARKER)) {
    return done("failed", "an application update is in progress -- try again when it has finished");
  }

  if (base.action === "release-check") return releaseCheck(base, done);
  if (base.action === "release-fetch") return releaseFetch(base, request, done);
  if (base.action === "set-ca") return setCa(base, request, done);

  if (base.action === "set-policy") {
    const { flags, error } = policyFlags(request.policy);
    if (error) return done("failed", error);
    const run = spawnSync(OS_POLICY, ["set", ...flags, "--by", base.requestedBy], { encoding: "utf-8" });
    if (run.status !== 0) {
      return done("failed", (run.stderr || "").trim().replace(/^xenman-os-policy:\s*/, "") || "policy refused");
    }
    return done("done", (run.stdout || "").split("\n")[0].replace(/^policy:\s*/, "").trim());
  }

  if (base.action === "check") {
    writeResult({ ...base, state: "running", message: "checking for security updates" });
    const failure = refreshLists();
    if (failure) return done("failed", `could not refresh the package lists: ${failure}`);
    return done("done", "package lists refreshed");
  }

  if (base.action === "set-time") {
    const { time, error } = timeFromRequest(request.time);
    if (error) return done("failed", error);
    const changes = [];
    if (time.timezone !== undefined) {
      const run = spawnSync(TIMEDATECTL, ["set-timezone", time.timezone], { encoding: "utf-8" });
      if (run.status !== 0) return done("failed", `could not set the time zone: ${(run.stderr || "").trim().slice(0, 200)}`);
      changes.push(`time zone ${time.timezone}`);
    }
    if (time.ntpServers !== undefined) {
      writeNtp(time.ntpServers);
      // timesyncd reads its configuration only at start.
      spawnSync(TIMEDATECTL, ["set-ntp", "true"], { encoding: "utf-8" });
      const run = spawnSync("systemctl", ["restart", "systemd-timesyncd"], { encoding: "utf-8" });
      if (run.status !== 0) return done("failed", "NTP servers saved, but the time service did not restart");
      changes.push(time.ntpServers.length ? `NTP ${time.ntpServers.join(", ")}` : "NTP: Debian defaults");
    }
    audit("os_time_changed", changes.join("; "), `requested by ${base.requestedBy} in the web interface`);
    return done("done", `saved: ${changes.join("; ")}`);
  }

  if (base.action === "set-network") {
    const n = request.network;
    if (!n || typeof n !== "object") return done("failed", "no network settings in the request");
    if (typeof request.confirmToken !== "string") return done("failed", "no confirmation token in the request");
    // Values go on as separate arguments, never through a shell; xenman-network
    // checks each of them.
    const str = (v) => (typeof v === "string" ? v : Array.isArray(v) ? v.filter((x) => typeof x === "string").join(" ") : "");
    const args = ["set", "--mode", str(n.mode), "--dns", str(n.dns), "--domains", str(n.domains),
      "--hostname", str(n.hostname), "--by", base.requestedBy, "--confirm", request.confirmToken, "--id", base.id];
    if (n.mode === "static") args.push("--address", str(n.address), "--gateway", str(n.gateway));
    writeResult({ ...base, state: "running", message: "applying the network settings" });
    const run = spawnSync(NETWORK, args, { encoding: "utf-8", timeout: 60000 });
    if (run.status !== 0) {
      return done("failed", (run.stderr || "").trim().replace(/^xenman-network:\s*/, "").slice(0, 300) || "the network settings were refused");
    }
    return done("done", (run.stdout || "").trim().slice(0, 300));
  }

  if (base.action === "set-firewall") {
    const f = request.firewall;
    if (!f || typeof f !== "object") return done("failed", "no access rules in the request");
    if (typeof request.confirmToken !== "string") return done("failed", "no confirmation token in the request");
    // As separate arguments, never through a shell; xenman-firewall checks each.
    const str = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").join(" ") : "");
    const args = ["set", "--enabled", f.enabled === true ? "yes" : "no", "--allow", str(f.allow), "--ssh-allow", str(f.sshAllow),
      "--by", base.requestedBy, "--confirm", request.confirmToken, "--id", base.id];
    writeResult({ ...base, state: "running", message: "applying the access rules" });
    // Long enough for nftables to be installed the first time.
    const run = spawnSync(FIREWALL, args, { encoding: "utf-8", timeout: 12 * 60 * 1000 });
    if (run.status !== 0) {
      return done("failed", (run.stderr || "").trim().replace(/^xenman-firewall:\s*/, "").slice(0, 300) || "the access rules were refused");
    }
    return done("done", (run.stdout || "").trim().slice(0, 300));
  }

  if (base.action === "set-proxy") {
    const { proxy, error } = proxyFromRequest(request.proxy);
    if (error) return done("failed", error);
    writeProxy(proxy);
    const where = proxy ? `${proxy.host}:${proxy.port}` : "direct connection";
    audit("os_proxy_changed", where,
      `${proxy && proxy.username ? `with login ${label(proxy.username)}, ` : ""}requested by ${base.requestedBy} in the web interface`);
    // Saved either way; the refresh only says whether it works.
    writeResult({ ...base, state: "running", message: "proxy saved, testing the connection" });
    const failure = refreshLists();
    const saved = proxy ? `proxy ${where} saved` : "proxy removed";
    if (failure) return done("failed", `${saved}, but the package lists could not be refreshed: ${failure}`);
    return done("done", `${saved}, package lists refreshed`);
  }

  if (base.action === "install-now") {
    writeResult({ ...base, state: "running", message: "installing security updates" });
    const run = spawnSync(OS_UPDATE, [], {
      encoding: "utf-8",
      timeout: INSTALL_TIMEOUT_MS,
      // Named in the head of the live log; already squeezed by label().
      env: { ...process.env, XENMAN_REQUESTED_BY: base.requestedBy },
    });
    const last = (run.stdout || "").trim().split("\n").pop() || "";
    if (run.status !== 0) {
      return done("failed", last.replace(/^xenman-os-update:\s*/, "") || "the installation failed");
    }
    return done("done", last.replace(/^xenman-os-update:\s*/, "") || "finished");
  }

  // reboot: recorded before it happens -- afterwards there is no one to write it.
  audit("os_restart", "web interface", `requested by ${base.requestedBy}`);
  done("done", "restarting");
  try {
    execFileSync("systemctl", ["reboot"], { stdio: "ignore" });
  } catch {
    done("failed", "systemctl reboot failed");
  }
}

main().catch((err) => {
  // The request is already gone; say so rather than leave the UI waiting.
  try {
    writeResult({ state: "failed", message: `internal error: ${err.message}`, finishedAt: new Date().toISOString() });
  } catch { /* nowhere left to report */ }
  process.exitCode = 1;
});
