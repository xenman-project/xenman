// Custom server wrapper that hooks into the Next.js standalone server
// to add WebSocket upgrade handling for VNC console proxy and HTTPS.
//
// Strategy: Monkey-patch http.createServer so that when Next.js creates
// its HTTP server, we intercept the 'upgrade' event for /api/vnc-proxy
// and also create an HTTPS server on a separate port.

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const nodeCrypto = require("crypto");
const { execSync, spawnSync } = require("child_process");
const { WebSocketServer } = require("ws");
const { handleVncUpgrade } = require("./vnc-proxy");

// --- JWT secret initialization (before Next.js starts) ---
const DATA_DIR = process.env.DATA_DIR || "/app/data";
const JWT_SECRET_FILE = path.join(DATA_DIR, ".jwt-secret");

function readJwtSecret() {
  try {
    return fs.readFileSync(JWT_SECRET_FILE, "utf-8").trim() || null;
  } catch {
    return null;
  }
}

// Mirrors ensureJwtSecret() in src/lib/auth.ts, and must keep mirroring it.
//
// Both run on a first boot -- this one before Next.js exists, that one from
// instrumentation.ts -- so the creation is exclusive (`wx`) and the loser reads
// the winner's secret instead of keeping its own. Two processes each holding a
// different secret would not only invalidate sessions: deriveEncryptionKey() in
// auth.ts derives the AES key for the stored XAPI passwords from this value, so
// a divergence makes every host password undecryptable after the next restart.
function ensureJwtSecret() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = readJwtSecret();
    if (existing) return existing;

    const candidate = nodeCrypto.randomBytes(64).toString("hex");
    try {
      fs.writeFileSync(JWT_SECRET_FILE, candidate, {
        encoding: "utf-8",
        flag: "wx",
        mode: 0o600,
      });
      return candidate;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      // Created between our read and our write. Loop once to pick it up. An
      // existing but empty file means no secret was ever in use, so removing
      // the stub and retrying loses nothing.
      if (!readJwtSecret()) {
        try {
          fs.rmSync(JWT_SECRET_FILE, { force: true });
        } catch {
          // Fall through; the next read decides.
        }
      }
    }
  }

  const secret = readJwtSecret();
  if (!secret) {
    throw new Error(`Could not establish a JWT secret at ${JWT_SECRET_FILE}`);
  }
  return secret;
}

process.env.JWT_SECRET = ensureJwtSecret();

// --- JWT verification using Node.js crypto (no external deps) ---
//
// Returns the payload rather than a boolean: the console proxy needs to know
// *who* is connecting, not only that someone valid is. Callers that only care
// whether it verified can still treat the result as truthy.
function verifyJwtSync(token, secret) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const expected = nodeCrypto
      .createHmac("sha256", secret)
      .update(`${parts[0]}.${parts[1]}`)
      .digest();

    const signature = Buffer.from(
      parts[2].replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    );

    if (
      signature.length !== expected.length ||
      !nodeCrypto.timingSafeEqual(signature, expected)
    ) {
      return null;
    }

    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString(),
    );
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

// --- The signed-in user behind a token, as verifyToken() in src/lib/auth.ts ---
// The sign-in must still be recorded in sessions.json (lib/login-sessions.ts)
// and the account must exist; the role is the account's role now. Both files
// are read again only when they changed.
const jsonCache = new Map();
function readJsonCached(file) {
  let stamp = "none";
  try {
    const s = fs.statSync(file);
    stamp = `${s.mtimeMs}:${s.size}`;
  } catch {
    // Missing: nothing in it.
  }
  const hit = jsonCache.get(file);
  if (hit && hit.stamp === stamp) return hit.value;
  let value = [];
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    value = [];
  }
  jsonCache.set(file, { stamp, value });
  return value;
}

function signedInUser(token) {
  const payload = verifyJwtSync(token, process.env.JWT_SECRET);
  if (!payload || typeof payload.sub !== "string" || typeof payload.sid !== "string") return null;
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const sessions = readJsonCached(path.join(DATA_DIR, "sessions.json"));
  const session = Array.isArray(sessions) && sessions.find((s) => s && s.sid === payload.sid);
  if (!session || !same(session.user, payload.sub) || Date.parse(session.expiresAt) <= Date.now()) return null;
  const users = readJsonCached(path.join(DATA_DIR, "users.json"));
  const user = Array.isArray(users) && users.find((u) => u && same(u.username, payload.sub));
  if (!user || (!user.passwordHash && !user.sso)) return null;
  // As lib/sso-config.ts ssoActive(): Entra ID switched off ends its accounts' sign-ins.
  if (user.sso) {
    const sso = readJsonCached(path.join(DATA_DIR, "sso.json"));
    if (!(sso && sso.enabled === true && sso.tenantId && sso.clientId && sso.clientSecret && sso.address)) return null;
    // Nor does an account of another tenant than the one set up now.
    if (String(user.sso.tid).toLowerCase() !== String(sso.tenantId).toLowerCase()) return null;
  }
  // As lib/twofactor-policy.ts: covered by the two-factor policy and not set up yet
  // (not an Entra ID account: its second factor is Entra's).
  const policy = readJsonCached(path.join(DATA_DIR, "twofactor.json"));
  const role = user.role || "admin";
  const required = policy && (policy.require === "all" || (policy.require === "admins" && role === "admin"));
  const tfe = Boolean(required && !user.totp && !user.sso);
  const pools = Array.isArray(user.pools) ? user.pools : [];
  return { sub: user.username, role, pwc: Boolean(payload.pwc || user.mustChangePassword), tfe, pools };
}

// --- Who may keep a console ---
// Asked when a console opens and again every half minute while it is open: a
// console takes keyboard and mouse, so signing out, losing the role or the
// pool, or the account's removal ends it -- not only the next one. As
// lib/xen-sessions.ts: a binding untouched for a day is gone; a host's own
// console (dom0) is for administrators; other users only reach the pools
// granted to them (lib/pool-access.ts).
const XEN_SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
const CONSOLE_RECHECK_MS = Number(process.env.XENMAN_CONSOLE_RECHECK_MS) || 30 * 1000;

function consoleRefusal(token, req) {
  const user = token ? signedInUser(token) : null;
  if (!user || user.pwc || user.tfe) return "Signed out";
  if (user.role !== "admin" && user.role !== "operator") return "Not allowed";
  const params = new URL(req.url, "http://localhost").searchParams;
  const sessionId = params.get("sessionId");
  const consoleUrl = params.get("consoleUrl");
  // Left to the console proxy, which says what is missing.
  if (!sessionId || !consoleUrl) return null;
  // sessionId is the browser's handle; the XAPI session behind it stays here (lib/xen-sessions.ts).
  const xapiRef = globalThis._xenSessionHandles && globalThis._xenSessionHandles.get(sessionId);
  const bound = xapiRef && globalThis._xenSessions && globalThis._xenSessions.get(xapiRef);
  if (!bound || String(bound.actor).toLowerCase() !== user.sub.toLowerCase()) return "Unknown session";
  if (Date.now() - bound.lastUsed > XEN_SESSION_IDLE_MS) return "Unknown session";
  if (bound.hostConsoles && bound.hostConsoles.has(consoleUrl) && user.role !== "admin") return "Not allowed";
  if (user.role !== "admin" && !user.pools.includes(bound.hostId)) return "Not allowed";
  return null;
}

/** The consoles open now, each checked again every CONSOLE_RECHECK_MS. */
const openConsoles = new Set();
setInterval(() => {
  for (const c of openConsoles) {
    const why = consoleRefusal(c.token, c.req);
    if (!why) continue;
    openConsoles.delete(c);
    try {
      c.ws.close(1008, why);
    } catch {
      // gone already
    }
  }
}, CONSOLE_RECHECK_MS).unref();

function getTokenFromCookies(cookieHeader) {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(/(?:^|;\s*)xenman-auth=([^;]*)/);
  return match ? match[1] : null;
}

// --- Self-signed TLS certificate ---
const TLS_PFX_PASSPHRASE = "xenman";

// The private key is readable by XenMan alone: openssl writes it with the
// umask, and a PFX holds its key behind a passphrase everyone can read here.
// (Not on Windows, where the data directory's ACL decides.)
function keyFileOnlyForUs(file) {
  if (process.platform === "win32") return;
  try {
    if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
  } catch {
    // Missing, or not ours to change: HTTPS still starts.
  }
}

function generateCertOpenssl(certFile, keyFile) {
  execSync(
    `openssl req -x509 -newkey rsa:2048 -keyout "${keyFile}" -out "${certFile}" -days 3650 -nodes -subj "/CN=XenMan"`,
    { stdio: "pipe" },
  );
  return "pem";
}

function generateCertPowershell(pfxFile) {
  const ps = `
$cert = New-SelfSignedCertificate -Subject 'CN=XenMan' -CertStoreLocation 'Cert:\\CurrentUser\\My' -NotAfter (Get-Date).AddYears(10) -KeyExportPolicy Exportable
$pfxBytes = $cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, '${TLS_PFX_PASSPHRASE}')
[IO.File]::WriteAllBytes('${pfxFile.replace(/'/g, "''").replace(/\\/g, "\\\\")}', $pfxBytes)
Remove-Item "Cert:\\CurrentUser\\My\\$($cert.Thumbprint)" -ErrorAction SilentlyContinue
`.trim();
  // spawnSync with an argument array, not execSync with a command string.
  //
  // execSync routes through cmd.exe, and this script is multi-line: cmd.exe
  // ends the command at the first newline, so PowerShell received only the
  // New-SelfSignedCertificate line. It created a certificate, wrote no file,
  // never reached the Remove-Item, and exited 0 — so the caller logged success,
  // then failed to read the file it believed it had just written. HTTPS was
  // silently off on Windows, and a certificate accumulated in the store on
  // every start.
  const result = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  // PowerShell exits 0 even when a statement inside the script throws, so its
  // exit code proves nothing. The file is the only trustworthy evidence.
  if (!fs.existsSync(pfxFile)) {
    const reason = (result.stderr || "").trim().split("\n")[0] || "no error reported";
    throw new Error(`PowerShell produced no certificate: ${reason}`);
  }
  return "pfx";
}

function ensureTlsCert() {
  const certFile = path.join(DATA_DIR, "cert.pem");
  const keyFile = path.join(DATA_DIR, "key.pem");
  const pfxFile = path.join(DATA_DIR, "cert.pfx");

  keyFileOnlyForUs(keyFile);
  keyFileOnlyForUs(pfxFile);
  // Check for existing PEM files
  if (fs.existsSync(certFile) && fs.existsSync(keyFile)) {
    return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
  }
  // Check for existing PFX file
  if (fs.existsSync(pfxFile)) {
    return { pfx: fs.readFileSync(pfxFile), passphrase: TLS_PFX_PASSPHRASE };
  }

  // Try openssl first (Linux/Docker), fall back to PowerShell PFX (Windows)
  if (process.platform !== "win32") {
    try {
      generateCertOpenssl(certFile, keyFile);
      keyFileOnlyForUs(keyFile);
      console.log("> Self-signed TLS certificate generated (PEM)");
      return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
    } catch {
      // openssl not available
    }
  }

  try {
    generateCertPowershell(pfxFile);
    console.log("> Self-signed TLS certificate generated (PFX)");
    return { pfx: fs.readFileSync(pfxFile), passphrase: TLS_PFX_PASSPHRASE };
  } catch {
    // PowerShell not available or failed
  }

  if (process.platform === "win32") {
    try {
      generateCertOpenssl(certFile, keyFile);
      console.log("> Self-signed TLS certificate generated (PEM)");
      return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
    } catch {
      // openssl not available
    }
  }

  console.warn("> HTTPS disabled: could not generate certificate (no openssl or powershell)");
  return null;
}

// A certificate installed in the web interface (or by hand) takes effect
// without a restart: the files are polled, and once both are readable and
// belong together the server switches to them. New connections get the new
// certificate; open ones keep theirs until they close.
function watchTlsFiles(httpsServer) {
  const certFile = path.join(DATA_DIR, "cert.pem");
  const keyFile = path.join(DATA_DIR, "key.pem");
  let timer = null;
  const reload = () => {
    timer = null;
    try {
      const opts = { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
      httpsServer.setSecureContext(opts);
      console.log("> TLS certificate reloaded");
    } catch (err) {
      // Mid-write, or a pair that does not match: keep serving the old one.
      console.warn(`> TLS certificate not reloaded: ${err.message}`);
    }
  };
  const changed = (curr, prev) => {
    if (curr.mtimeMs === prev.mtimeMs) return;
    // Key and certificate are two writes; wait for the second.
    if (timer) clearTimeout(timer);
    timer = setTimeout(reload, 1000);
  };
  for (const f of [certFile, keyFile]) {
    fs.watchFile(f, { interval: 2000, persistent: false }, changed);
  }
}

// --- WebSocket upgrade handler ---
// transportOk: whether the connection came in a way a console may use (see overHttp).
function createUpgradeHandler(wss, transportOk) {
  return (req, socket, head) => {
    // Gone while it is being answered: nothing to do, and no reason to stop XenMan.
    socket.on("error", () => {});
    // Read before anyone is signed in, and it need not be a URL at all: what
    // cannot be read is answered and closed like everything else that is no console.
    let pathname;
    try {
      pathname = new URL(req.url, "http://localhost").pathname;
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (pathname === "/api/vnc-proxy") {
      if (!transportOk(req)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      const token = getTokenFromCookies(req.headers.cookie);
      const payload = token ? signedInUser(token) : null;
      // pwc: still on the default password, which has to be changed first;
      // tfe: two-factor sign-in has to be set up first.
      if (!payload || payload.pwc || payload.tfe) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      // A console takes keyboard and mouse: not for viewers.
      if (payload.role !== "admin" && payload.role !== "operator") {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      // Still this user's pool, and a host's own console only for an administrator.
      if (consoleRefusal(token, req)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      // The actor comes from the verified token, never from the request: the
      // viewer list is only worth anything if the names in it are trustworthy.
      wss.handleUpgrade(req, socket, head, (ws) => {
        // Before anything else: a message over the limit is an error, too.
        ws.on("error", () => {});
        const open = { ws, token, req };
        openConsoles.add(open);
        ws.on("close", () => openConsoles.delete(open));
        handleVncUpgrade(ws, req, payload.sub);
      });
      return;
    }
    // Nothing else here is a WebSocket: answered and closed, never left open
    // -- held sockets would count against the connection limit for good.
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
  };
}

// A console sends keys, pointer moves and clipboard text, at most 10 KB at once
// (noVNC's send buffer). A larger message closes that console: reading one of
// many megabytes along would take the memory everybody's XenMan runs in.
const MAX_CONSOLE_MESSAGE = 256 * 1024;

function newWss() {
  return new WebSocketServer({
    noServer: true,
    maxPayload: MAX_CONSOLE_MESSAGE,
    handleProtocols: (protocols) =>
      protocols.has("binary") ? "binary" : false,
  });
}

// --- The client's address ---
// The app reads the client IP from X-Forwarded-For (audit log, login throttle).
// Reaching XenMan directly, that header is whatever the client chose to send,
// so it is replaced with the address of the connection itself. Behind a proxy
// that sets it, XENMAN_TRUST_PROXY=1 keeps the proxy's value.
const TRUST_PROXY = process.env.XENMAN_TRUST_PROXY === "1";

function withClientAddress(handler) {
  if (TRUST_PROXY || typeof handler !== "function") return handler;
  return function (req, res) {
    const addr = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
    req.headers["x-forwarded-for"] = addr;
    delete req.headers["x-real-ip"];
    return handler.call(this, req, res);
  };
}

// --- HTTPS only ---
// Plain HTTP carries the password and the session cookie in the clear, so with
// HTTPS running, a request over HTTP is sent to the same address over HTTPS.
// Left alone: requests from this machine (the appliance updater's health check,
// tests), and requests a trusted proxy (XENMAN_TRUST_PROXY=1) says it received
// over HTTPS. The app learns how a request came in from x-xenman-transport,
// which only this file sets: "https", "http-local" or "http" (HTTPS off).
const TRANSPORT_HEADER = "x-xenman-transport";
// The HTTPS port browsers reach, when a port mapping makes it differ from HTTPS_PORT.
const PUBLIC_HTTPS_PORT = parseInt(process.env.XENMAN_PUBLIC_HTTPS_PORT || "0", 10);
const HSTS = "max-age=31536000";
// No page of XenMan in a frame: another site could lay it under its own and
// have a signed-in administrator click there. Consoles open as windows, not frames.
const SECURITY_HEADERS = {
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};
// Open connections per server: event polls and consoles hold one each, a
// handful of administrators never come near it.
const MAX_CONNECTIONS = parseInt(process.env.XENMAN_MAX_CONNECTIONS || "1000", 10);

function withSecurityHeaders(res) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
}

function isLoopback(req) {
  const a = String(req.socket.remoteAddress || "");
  return a === "::1" || a === "127.0.0.1" || a === "::ffff:127.0.0.1";
}

function forwardedHttps(req) {
  if (!TRUST_PROXY) return false;
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return proto === "https";
}

/** Where a plain HTTP request is sent instead; null when it cannot be said. */
function httpsLocation(req, httpsPort) {
  const host = String(req.headers.host || "");
  const m = host.match(/^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::\d+)?$/);
  if (!m) return null;
  const port = PUBLIC_HTTPS_PORT || httpsPort;
  const url = String(req.url || "/");
  return `https://${m[1]}${port === 443 ? "" : `:${port}`}${url.startsWith("/") ? url : "/"}`;
}

function overHttps(handler) {
  return function (req, res) {
    req.headers[TRANSPORT_HEADER] = "https";
    res.setHeader("Strict-Transport-Security", HSTS);
    withSecurityHeaders(res);
    return handler.call(this, req, res);
  };
}

function overHttp(handler, httpsPort) {
  return function (req, res) {
    withSecurityHeaders(res);
    if (forwardedHttps(req)) {
      req.headers[TRANSPORT_HEADER] = "https";
      res.setHeader("Strict-Transport-Security", HSTS);
    } else if (isLoopback(req)) {
      req.headers[TRANSPORT_HEADER] = "http-local";
    } else if (httpsPort > 0) {
      const location = httpsLocation(req, httpsPort);
      res.statusCode = location ? 308 : 400;
      if (location) res.setHeader("Location", location);
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(location ? `XenMan is served over HTTPS: ${location}\n` : "Bad Request\n");
      return;
    } else {
      req.headers[TRANSPORT_HEADER] = "http";
    }
    return handler.call(this, req, res);
  };
}

// --- Monkey-patch http.createServer ---
const originalCreateServer = http.createServer.bind(http);

let patched = false;

http.createServer = function (...args) {
  const last = args.length - 1;
  const handler = typeof args[last] === "function" ? withClientAddress(args[last]) : null;
  // Only this file says how a request came in.
  const clean = handler && function (req, res) {
    delete req.headers[TRANSPORT_HEADER];
    return handler.call(this, req, res);
  };
  if (patched || !clean) {
    if (clean) args[last] = clean;
    return originalCreateServer(...args);
  }
  patched = true;

  // Start HTTPS server on separate port
  let httpsPort = parseInt(process.env.HTTPS_PORT || "3001", 10);
  let httpsUp = false;
  if (httpsPort > 0) {
    const tlsOpts = ensureTlsCert();
    if (tlsOpts) {
      const httpsServer = https.createServer(tlsOpts, overHttps(clean));
      if (MAX_CONNECTIONS > 0) httpsServer.maxConnections = MAX_CONNECTIONS;
      const wssHttps = newWss();
      httpsServer.on("upgrade", createUpgradeHandler(wssHttps, () => true));
      watchTlsFiles(httpsServer);
      const hostname = process.env.HOSTNAME || "0.0.0.0";
      httpsServer.listen(httpsPort, hostname, () => {
        console.log(`> HTTPS server listening on https://${hostname}:${httpsPort}`);
      });
      httpsUp = true;
    }
  }
  if (!httpsUp) httpsPort = 0;

  args[last] = overHttp(clean, httpsPort);
  const server = originalCreateServer(...args);
  if (MAX_CONNECTIONS > 0) server.maxConnections = MAX_CONNECTIONS;
  // A console over plain HTTP only from this machine, a trusted HTTPS proxy, or with HTTPS off.
  const wss = newWss();
  server.on("upgrade", createUpgradeHandler(wss, (req) => httpsPort === 0 || isLoopback(req) || forwardedHttps(req)));
  console.log("> VNC proxy WebSocket handler attached on /api/vnc-proxy");
  if (httpsPort > 0) console.log(`> Plain HTTP is redirected to HTTPS (port ${PUBLIC_HTTPS_PORT || httpsPort})`);

  return server;
};

// Now load and run the original Next.js standalone server
require("./standalone-server.js");
