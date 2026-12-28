import fs from "fs";
import path from "path";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { writeFileAtomic } from "./atomic-write";
import { loginSessionValid } from "./login-sessions";
import { passwordProblem } from "./password-policy";
import { seal, unseal } from "./secret-box";
import { matchTotp, newRecoveryCodes, newTotpSecret, normalizeRecoveryCode } from "./totp";
import { readTwoFactorPolicy, twoFactorRequiredFor } from "./twofactor-policy";
import { readSsoConfig, ssoActive } from "./sso-config";
import type { VmColumn } from "./vm-columns";

const DATA_DIR = process.env.DATA_DIR || "/app/data";
const USERS_FILE = path.join(DATA_DIR, "users.json");
const JWT_SECRET_FILE = path.join(DATA_DIR, ".jwt-secret");

export const COOKIE_NAME = "xenman-auth";
const JWT_EXPIRY = "24h";
const BCRYPT_ROUNDS = 10;

export type UserRole = "admin" | "operator" | "viewer";

/**
 * Validate a new password against the password policy (lib/password-policy.ts),
 * for the account it is for. Returns null if valid, or an error message.
 */
export function validatePassword(password: string, username?: string): string | null {
  if (typeof password !== "string") return "Password is required";
  return passwordProblem(password, username);
}

export interface UserSettings {
  autoRefresh?: boolean;
  /** The VM list's columns this user shows, absent for the default ones. */
  vmColumns?: VmColumn[];
}

export interface StoredUser {
  username: string;
  passwordHash: string;
  createdAt: string;
  role: UserRole;
  email?: string;
  settings?: UserSettings;
  /**
   * Host ids (one per pool) this user may access. Absent or empty means no
   * access — pool grants are deny-by-default. Ignored for admins, who always
   * see every configured pool. See lib/pool-access.ts for the rule itself.
   */
  pools?: string[];
  inviteToken?: string;
  inviteTokenExpiry?: string;
  resetToken?: string;
  resetTokenExpiry?: string;
  /** Set for the admin/admin account created on first start: changed before anything else. */
  mustChangePassword?: boolean;
  /**
   * Two-factor sign-in (lib/totp.ts): the authenticator secret, sealed with
   * lib/secret-box.ts, and the last time step a code was taken for -- a code
   * is good once. Further apps are in `more`, inside this field: whatever
   * resets two-factor sign-in by removing it (the appliance console, an older
   * version after a rollback) removes them all.
   */
  totp?: TotpApp & { more?: TotpApp[] };
  /** A secret shown for setting up, not confirmed with a code yet (sealed). */
  totpSetup?: string;
  /** The recovery codes, bcrypt hashes; each one is removed when used. */
  recoveryCodes?: string[];
  /**
   * An account that signs in with Microsoft Entra ID (lib/entra-oidc.ts): no
   * password, its role from Entra's app roles at every sign-in. Found again by
   * tenant and object id only, never by name.
   */
  sso?: { provider: "entra"; tid: string; oid: string; name?: string; lastLogin: string };
}

/** What an account that signs in with Entra ID is told when it tries something only passwords have. */
export const SSO_ACCOUNT_TEXT = "This account signs in with Microsoft Entra ID";

/**
 * Who a valid session token belongs to. The role is the user's role now, not
 * the one in the token: a changed role counts at once.
 */
export interface TokenPayload {
  sub: string;
  role: UserRole;
  /** The password has to be changed before anything else is allowed. */
  pwc?: boolean;
  /**
   * The two-factor policy covers this user, who has not set it up yet: setting
   * it up is all that is allowed (lib/twofactor-policy.ts).
   */
  tfe?: boolean;
  /** The sign-in (lib/login-sessions.ts): ended by signing out, a new password, or the account's removal. */
  sid: string;
}

/**
 * Whether this login has to change its password first: the account created on
 * first start, and -- on installations from before that flag -- whoever still
 * logs in as admin with the password admin.
 */
export function mustChangePassword(user: StoredUser, password: string): boolean {
  return Boolean(user.mustChangePassword) || (user.username === "admin" && password === "admin");
}

function ensureDataDir() {
  if (!fs.existsSync(/*turbopackIgnore: true*/ DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function readJwtSecret(): string | null {
  try {
    return fs.readFileSync(JWT_SECRET_FILE, "utf-8").trim() || null;
  } catch {
    return null;
  }
}

/**
 * Read the signing secret, creating it once if it does not exist.
 *
 * The creation is exclusive (`wx`) and the loser of the race reads the winner's
 * secret rather than keeping its own. server.js runs the same routine before
 * Next.js starts, so on a first boot both run at once — and two processes that
 * each kept their own secret would leave the file disagreeing with the secret
 * actually in use. That is not only an authentication problem: deriveEncryptionKey()
 * below derives the AES key for the stored XAPI passwords from this very value,
 * so a divergence makes every host password undecryptable after the next restart.
 */
export function ensureJwtSecret(): string {
  ensureDataDir();

  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = readJwtSecret();
    if (existing) {
      process.env.JWT_SECRET = existing;
      return existing;
    }

    const candidate = crypto.randomBytes(64).toString("hex");
    try {
      fs.writeFileSync(JWT_SECRET_FILE, candidate, {
        encoding: "utf-8",
        flag: "wx",
        mode: 0o600,
      });
      process.env.JWT_SECRET = candidate;
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // Someone created it between our read and our write. Loop once to pick up
      // their value. If the file exists but is empty, no secret was ever in use,
      // so removing the stub and retrying loses nothing.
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
  process.env.JWT_SECRET = secret;
  return secret;
}

/** users.json is there but cannot be read: nobody can sign in, and nothing may be written over it. */
export class UsersFileError extends Error {}

/**
 * The accounts. None only when there is no users.json yet: a file that is there
 * and cannot be read (its rights, a damaged file) is an error, or the first
 * start would seem to be now, with admin/admin in place of every account.
 */
function loadUsers(): StoredUser[] {
  ensureDataDir();
  let users: StoredUser[];
  try {
    users = JSON.parse(fs.readFileSync(USERS_FILE, "utf-8"));
    if (!Array.isArray(users)) throw new Error("not a list of accounts");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new UsersFileError(`${USERS_FILE} cannot be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  let needsSave = false;
  for (const u of users) {
    if (!u.role) {
      u.role = "admin";
      needsSave = true;
    }
  }
  if (needsSave) saveUsers(users);
  return users;
}

function saveUsers(users: StoredUser[]) {
  ensureDataDir();
  // Atomic on purpose: from a truncated users.json no account can be read, and
  // nobody signs in until it is restored.
  // Password hashes and reset tokens: readable by XenMan only.
  writeFileAtomic(USERS_FILE, JSON.stringify(users, null, 2), 0o600);
}

export function ensureAdminUser() {
  const users = loadUsers();
  if (users.length > 0) return;
  const hash = bcrypt.hashSync("admin", BCRYPT_ROUNDS);
  users.push({
    username: "admin",
    passwordHash: hash,
    createdAt: new Date().toISOString(),
    role: "admin",
    mustChangePassword: true,
  });
  saveUsers(users);
}

export function verifyCredentials(
  usernameOrEmail: string,
  password: string,
): StoredUser | null {
  const users = loadUsers();
  const input = usernameOrEmail.toLowerCase();
  const user = users.find(
    (u) =>
      u.username.toLowerCase() === input ||
      (u.email && u.email.toLowerCase() === input),
  );
  if (!user) return null;
  if (!user.passwordHash) return null; // Invited but not yet activated
  if (!bcrypt.compareSync(password, user.passwordHash)) return null;
  return user;
}

/** A session token for a sign-in recorded with startLoginSession(). */
export function signToken(username: string, role: UserRole, sid: string, passwordChangeRequired = false): string {
  const secret = process.env.JWT_SECRET || ensureJwtSecret();
  return jwt.sign({ sub: username, role, sid, ...(passwordChangeRequired ? { pwc: true } : {}) }, secret, {
    algorithm: "HS256",
    expiresIn: JWT_EXPIRY,
  });
}

let usersCache: { stamp: string; users: StoredUser[] } | null = null;

/** users.json for checking tokens, read again only when the file changed. Not to be modified. */
function usersForCheck(): StoredUser[] {
  let stamp = "none";
  try {
    const s = fs.statSync(USERS_FILE);
    stamp = `${s.mtimeMs}:${s.size}`;
  } catch {
    // No users yet.
  }
  if (!usersCache || usersCache.stamp !== stamp) usersCache = { stamp, users: loadUsers() };
  return usersCache.users;
}

/**
 * The signed-in user behind a token, or null. Besides the signature and the
 * expiry: the sign-in must still be recorded (signing out, a new password or
 * the account's removal end it) and the account must exist; the role is the
 * account's role now.
 */
export function verifyToken(token: string): TokenPayload | null {
  try {
    const secret = process.env.JWT_SECRET || ensureJwtSecret();
    const payload = jwt.verify(token, secret, {
      algorithms: ["HS256"],
    }) as { sub?: string; sid?: string; pwc?: boolean };
    if (typeof payload.sub !== "string" || typeof payload.sid !== "string") return null;
    if (!loginSessionValid(payload.sid, payload.sub)) return null;
    const user = usersForCheck().find((u) => u.username.toLowerCase() === payload.sub!.toLowerCase());
    if (!user || (!user.passwordHash && !user.sso)) return null;
    // Entra ID switched off: its accounts' sign-ins end with it.
    // So do those of another tenant than the one set up now.
    if (user.sso) {
      const sso = readSsoConfig();
      if (!ssoActive(sso) || user.sso.tid.toLowerCase() !== sso.tenantId.toLowerCase()) return null;
    }
    const pwc = Boolean(payload.pwc || user.mustChangePassword);
    // Entra ID accounts: their second factor is Entra's business.
    const tfe = !user.sso && !user.totp && twoFactorRequiredFor(user.role, readTwoFactorPolicy());
    return { sub: user.username, role: user.role, sid: payload.sid, ...(pwc ? { pwc: true } : {}), ...(tfe ? { tfe: true } : {}) };
  } catch {
    return null;
  }
}

export function changePassword(
  username: string,
  currentPassword: string,
  newPassword: string,
): { success: boolean; error?: string } {
  const users = loadUsers();
  const user = users.find(
    (u) => u.username.toLowerCase() === username.toLowerCase(),
  );
  if (!user) return { success: false, error: "User not found" };
  if (user.sso) return { success: false, error: SSO_ACCOUNT_TEXT };
  if (!bcrypt.compareSync(currentPassword, user.passwordHash)) {
    return { success: false, error: "Current password is incorrect" };
  }
  if (newPassword === currentPassword) {
    return { success: false, error: "The new password must differ from the current one" };
  }
  user.passwordHash = bcrypt.hashSync(newPassword, BCRYPT_ROUNDS);
  delete user.mustChangePassword;
  dropPasswordLinks(user);
  saveUsers(users);
  return { success: true };
}

/** A new password: reset and invitation links sent before it no longer work. */
function dropPasswordLinks(user: StoredUser) {
  delete user.resetToken;
  delete user.resetTokenExpiry;
  delete user.inviteToken;
  delete user.inviteTokenExpiry;
}

// ── User management functions ───────────────────────────────────────────

export function getUserRole(username: string): UserRole | null {
  const users = loadUsers();
  const user = users.find(
    (u) => u.username.toLowerCase() === username.toLowerCase(),
  );
  return user?.role ?? null;
}

export function listUsers(): (Omit<StoredUser, "passwordHash" | "inviteToken" | "inviteTokenExpiry" | "resetToken" | "resetTokenExpiry" | "totp" | "totpSetup" | "recoveryCodes" | "sso"> & {
  invited?: boolean;
  totpEnabled?: boolean;
  /** Signs in with Entra ID. */
  sso?: { provider: "entra"; name?: string; lastLogin: string };
})[] {
  // Neither the secret nor the recovery codes' hashes leave this file: whether it is on, nothing more.
  // Nor a reset link someone asked for: it is theirs, an administrator who saw it could use it in their name.
  return loadUsers().map(({ passwordHash, inviteToken, inviteTokenExpiry: _exp, resetToken: _reset, resetTokenExpiry: _resetExp, totp, totpSetup: _setup, recoveryCodes: _codes, sso, ...rest }) => ({
    ...rest,
    ...((!passwordHash && inviteToken) ? { invited: true } : {}),
    ...(totp ? { totpEnabled: true } : {}),
    ...(sso ? { sso: { provider: sso.provider, ...(sso.name ? { name: sso.name } : {}), lastLogin: sso.lastLogin } } : {}),
  }));
}

/** Whether this account signs in with Entra ID. */
export function isSsoUser(username: string): boolean {
  return Boolean(findUser(loadUsers(), username)?.sso);
}

export type SsoUpsert =
  | { user: StoredUser; created: boolean; roleChanged: boolean }
  | { taken: true };

/**
 * The account behind an Entra ID sign-in, made on the first: found by tenant
 * and object id; its role, mail and name as Entra says now. A name an account
 * of XenMan's own already has is not taken over.
 */
export function upsertSsoUser(
  claims: { tid: string; oid: string; username: string; email: string; name: string },
  role: UserRole,
): SsoUpsert {
  const users = loadUsers();
  const now = new Date().toISOString();
  const known = users.find((u) => u.sso && u.sso.tid === claims.tid && u.sso.oid === claims.oid);
  if (known) {
    const roleChanged = known.role !== role;
    known.role = role;
    if (claims.email) known.email = claims.email;
    known.sso = { ...known.sso!, ...(claims.name ? { name: claims.name } : {}), lastLogin: now };
    saveUsers(users);
    return { user: known, created: false, roleChanged };
  }
  if (findUser(users, claims.username)) return { taken: true };
  const user: StoredUser = {
    username: claims.username,
    passwordHash: "",
    createdAt: now,
    role,
    email: claims.email,
    sso: { provider: "entra", tid: claims.tid, oid: claims.oid, ...(claims.name ? { name: claims.name } : {}), lastLogin: now },
  };
  users.push(user);
  saveUsers(users);
  return { user, created: true, roleChanged: false };
}

export function acceptInvite(
  token: string,
  password: string,
): { success: boolean; error?: string } {
  const users = loadUsers();
  const user = users.find((u) => u.inviteToken === token);
  if (!user) return { success: false, error: "Invalid or expired invitation link" };
  if (user.inviteTokenExpiry && new Date(user.inviteTokenExpiry) < new Date()) {
    return { success: false, error: "Invitation has expired. Please ask your administrator for a new one." };
  }
  user.passwordHash = bcrypt.hashSync(password, BCRYPT_ROUNDS);
  delete user.mustChangePassword; // a password of their own choosing
  dropPasswordLinks(user);
  saveUsers(users);
  return { success: true };
}

export function getInviteUser(token: string): { username: string; email?: string } | null {
  const users = loadUsers();
  const user = users.find((u) => u.inviteToken === token);
  if (!user) return null;
  if (user.inviteTokenExpiry && new Date(user.inviteTokenExpiry) < new Date()) return null;
  return { username: user.username, email: user.email };
}

export function refreshInviteToken(username: string): { success: boolean; inviteToken?: string; error?: string } {
  const users = loadUsers();
  const user = users.find((u) => u.username.toLowerCase() === username.toLowerCase());
  if (!user) return { success: false, error: "User not found" };
  if (user.sso) return { success: false, error: SSO_ACCOUNT_TEXT };
  if (user.passwordHash) return { success: false, error: "User already has a password" };
  const token = crypto.randomBytes(32).toString("hex");
  user.inviteToken = token;
  user.inviteTokenExpiry = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
  saveUsers(users);
  return { success: true, inviteToken: token };
}

export function addUser(
  username: string,
  password: string | undefined,
  role: UserRole,
  email?: string,
): { success: boolean; inviteToken?: string; error?: string } {
  const users = loadUsers();
  if (users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
    return { success: false, error: "Username already exists" };
  }
  const user: StoredUser = {
    username,
    passwordHash: password ? bcrypt.hashSync(password, BCRYPT_ROUNDS) : "",
    createdAt: new Date().toISOString(),
    role,
    email: email || "",
  };
  if (!password) {
    const token = crypto.randomBytes(32).toString("hex");
    user.inviteToken = token;
    user.inviteTokenExpiry = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
  }
  users.push(user);
  saveUsers(users);
  return { success: true, inviteToken: user.inviteToken };
}

export function deleteUser(
  username: string,
  requestingUser: string,
): { success: boolean; error?: string } {
  if (username.toLowerCase() === requestingUser.toLowerCase()) {
    return { success: false, error: "Cannot delete your own account" };
  }
  const users = loadUsers();
  const target = users.find(
    (u) => u.username.toLowerCase() === username.toLowerCase(),
  );
  if (!target) return { success: false, error: "User not found" };
  if (target.role === "admin") {
    const adminCount = users.filter((u) => u.role === "admin").length;
    if (adminCount <= 1) {
      return { success: false, error: "Cannot delete the last admin" };
    }
  }
  const filtered = users.filter(
    (u) => u.username.toLowerCase() !== username.toLowerCase(),
  );
  saveUsers(filtered);
  return { success: true };
}

export function updateUserRole(
  username: string,
  role: UserRole,
  requestingUser: string,
): { success: boolean; error?: string } {
  if (username.toLowerCase() === requestingUser.toLowerCase()) {
    return { success: false, error: "Cannot change your own role" };
  }
  const users = loadUsers();
  const user = users.find(
    (u) => u.username.toLowerCase() === username.toLowerCase(),
  );
  if (!user) return { success: false, error: "User not found" };
  if (user.sso) return { success: false, error: "The role of an account that signs in with Entra ID comes from its app roles in Entra ID" };
  if (user.role === "admin" && role !== "admin") {
    const adminCount = users.filter((u) => u.role === "admin").length;
    if (adminCount <= 1) {
      return { success: false, error: "Cannot demote the last admin" };
    }
  }
  user.role = role;
  saveUsers(users);
  return { success: true };
}

export function updateUserEmail(
  username: string,
  email: string,
): { success: boolean; error?: string } {
  const users = loadUsers();
  const user = users.find(
    (u) => u.username.toLowerCase() === username.toLowerCase(),
  );
  if (!user) return { success: false, error: "User not found" };
  // A reset link sent to the address before is no longer theirs to use.
  if ((user.email ?? "") !== email) {
    delete user.resetToken;
    delete user.resetTokenExpiry;
  }
  user.email = email;
  saveUsers(users);
  return { success: true };
}

export function resetUserPassword(
  username: string,
  newPassword: string,
): { success: boolean; error?: string } {
  const users = loadUsers();
  const user = users.find(
    (u) => u.username.toLowerCase() === username.toLowerCase(),
  );
  if (!user) return { success: false, error: "User not found" };
  if (user.sso) return { success: false, error: SSO_ACCOUNT_TEXT };
  user.passwordHash = bcrypt.hashSync(newPassword, BCRYPT_ROUNDS);
  dropPasswordLinks(user);
  saveUsers(users);
  return { success: true };
}

// ── Password reset ──────────────────────────────────────────────────────

export function generateResetToken(usernameOrEmail: string): { success: boolean; token?: string; email?: string; username?: string; error?: string } {
  const users = loadUsers();
  const input = usernameOrEmail.toLowerCase();
  const user = users.find(
    (u) =>
      u.username.toLowerCase() === input ||
      (u.email && u.email.toLowerCase() === input),
  );
  if (!user) return { success: false, error: "User not found" };
  if (user.sso) return { success: false, error: SSO_ACCOUNT_TEXT };
  if (!user.email) return { success: false, error: "No email address configured for this account" };
  if (!user.passwordHash) return { success: false, error: "Account not yet activated" };
  const token = crypto.randomBytes(32).toString("hex");
  user.resetToken = token;
  user.resetTokenExpiry = new Date(Date.now() + 1 * 60 * 60 * 1000).toISOString(); // 1 hour
  saveUsers(users);
  return { success: true, token, email: user.email, username: user.username };
}

/**
 * The account a reset link is for. None without a password: it was cleared on
 * the appliance console, and only the link shown there sets a new one.
 */
const resetUser = (users: StoredUser[], token: string) => users.find((u) => u.resetToken === token && u.passwordHash);

export function getResetUser(token: string): { username: string } | null {
  const users = loadUsers();
  const user = resetUser(users, token);
  if (!user) return null;
  if (user.resetTokenExpiry && new Date(user.resetTokenExpiry) < new Date()) return null;
  return { username: user.username };
}

export function acceptResetToken(token: string, password: string): { success: boolean; error?: string; username?: string } {
  const users = loadUsers();
  const user = resetUser(users, token);
  if (!user) return { success: false, error: "Invalid or expired reset link" };
  if (user.resetTokenExpiry && new Date(user.resetTokenExpiry) < new Date()) {
    return { success: false, error: "Reset link has expired. Please request a new one." };
  }
  user.passwordHash = bcrypt.hashSync(password, BCRYPT_ROUNDS);
  delete user.mustChangePassword; // a password of their own choosing
  dropPasswordLinks(user);
  saveUsers(users);
  return { success: true, username: user.username };
}

// ── Two-factor sign-in (lib/totp.ts) ───────────────────────────────────

function findUser(users: StoredUser[], username: string): StoredUser | undefined {
  return users.find((u) => u.username.toLowerCase() === username.toLowerCase());
}

/** One authenticator app; those set up before there could be several have neither id nor name. */
interface TotpApp {
  id?: string;
  name?: string;
  secret: string;
  enabledAt: string;
  lastStep: number;
}

/** So many apps at most: each one more is another code that would be right. */
export const MAX_TOTP_APPS = 5;
const FIRST_APP_ID = "first";

const appId = (app: TotpApp) => app.id ?? FIRST_APP_ID;
const appName = (app: TotpApp) => app.name || "Authenticator app";

/** The user's authenticator apps, the objects themselves: a change to one is saved with the user. */
function totpApps(user: StoredUser | undefined): TotpApp[] {
  return user?.totp ? [user.totp, ...(user.totp.more ?? [])] : [];
}

function cleanAppName(name: unknown): string {
  return String(name ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40).trim();
}

export interface TotpState {
  enabled: boolean;
  /** The apps whose codes sign in: never their secrets. */
  apps: { id: string; name: string; addedAt: string }[];
  recoveryLeft: number;
  /** The two-factor policy covers this user. */
  required: boolean;
  /** Signs in with Entra ID: no password, no XenMan second factor. */
  sso?: boolean;
}

export function totpState(username: string): TotpState | null {
  const user = findUser(loadUsers(), username);
  if (!user) return null;
  return {
    enabled: Boolean(user.totp),
    apps: totpApps(user).map((app) => ({ id: appId(app), name: appName(app), addedAt: app.enabledAt })),
    recoveryLeft: user.recoveryCodes?.length ?? 0,
    required: !user.sso && twoFactorRequiredFor(user.role, readTwoFactorPolicy()),
    ...(user.sso ? { sso: true } : {}),
  };
}

/**
 * A new secret to set up with, kept until confirmed with a code; it replaces one
 * not confirmed. With two-factor sign-in on it is for one more app: the caller
 * has checked password and code (api/auth/totp).
 */
export function startTotpSetup(username: string): { success: boolean; secret?: string; error?: string } {
  const users = loadUsers();
  const user = findUser(users, username);
  if (!user) return { success: false, error: "User not found" };
  if (user.sso) return { success: false, error: `${SSO_ACCOUNT_TEXT}; its second factor is set in Entra ID` };
  if (totpApps(user).length >= MAX_TOTP_APPS) return { success: false, error: `No more than ${MAX_TOTP_APPS} apps. Remove one first.` };
  const secret = newTotpSecret();
  user.totpSetup = seal(secret);
  saveUsers(users);
  return { success: true, secret };
}

function hashRecoveryCodes(codes: string[]): string[] {
  return codes.map((c) => bcrypt.hashSync(c, BCRYPT_ROUNDS));
}

/**
 * The code from the app confirms the secret. The first app turns two-factor
 * sign-in on and makes the recovery codes; one more app leaves those as they are.
 */
export function confirmTotpSetup(
  username: string,
  code: string,
  name?: unknown,
): { success: boolean; recoveryCodes?: string[]; name?: string; error?: string } {
  const users = loadUsers();
  const user = findUser(users, username);
  if (!user || !user.totpSetup) return { success: false, error: "Set up two-factor sign-in first" };
  const secret = unseal(user.totpSetup);
  const step = matchTotp(secret, code);
  if (step === null) return { success: false, error: "The code is not right. Check the time on the phone and try the next one." };
  const label = cleanAppName(name);
  const app: TotpApp = {
    id: crypto.randomUUID(),
    ...(label ? { name: label } : {}),
    secret: user.totpSetup,
    enabledAt: new Date().toISOString(),
    lastStep: step,
  };
  delete user.totpSetup;
  if (user.totp) {
    if (totpApps(user).length >= MAX_TOTP_APPS) return { success: false, error: `No more than ${MAX_TOTP_APPS} apps. Remove one first.` };
    user.totp.more = [...(user.totp.more ?? []), app];
    saveUsers(users);
    return { success: true, name: appName(app) };
  }
  const recoveryCodes = newRecoveryCodes();
  user.totp = app;
  user.recoveryCodes = hashRecoveryCodes(recoveryCodes);
  saveUsers(users);
  return { success: true, recoveryCodes, name: appName(app) };
}

/** A code from one of the apps, good once: each app remembers the step it belongs to. */
export function checkUserTotp(username: string, code: string): boolean {
  const users = loadUsers();
  for (const app of totpApps(findUser(users, username))) {
    const step = matchTotp(unseal(app.secret), code, app.lastStep);
    if (step === null) continue;
    app.lastStep = step;
    saveUsers(users);
    return true;
  }
  return false;
}

/** Whether removeTotpApp would remove it: asked before a code is used up for it. */
export function totpAppRemovable(username: string, id: string): { success: boolean; error?: string } {
  const apps = totpApps(findUser(loadUsers(), username));
  if (!apps.some((app) => appId(app) === id)) return { success: false, error: "This app is not set up any more" };
  if (apps.length === 1) return { success: false, error: "This is the only app. Add another one first, or turn two-factor sign-in off." };
  return { success: true };
}

/** One app less, never the last one. The user proved password and code. */
export function removeTotpApp(username: string, id: string): { success: boolean; name?: string; error?: string } {
  const removable = totpAppRemovable(username, id);
  if (!removable.success) return removable;
  const users = loadUsers();
  const user = findUser(users, username)!;
  const apps = totpApps(user);
  const gone = apps.find((app) => appId(app) === id)!;
  const [first, ...more] = apps.filter((app) => app !== gone).map((app) => {
    const { more: _more, ...own } = app as TotpApp & { more?: TotpApp[] };
    return own;
  });
  user.totp = { ...first, ...(more.length ? { more } : {}) };
  saveUsers(users);
  return { success: true, name: appName(gone) };
}

/** A recovery code, used up; how many are left, or null when it is not one of them. */
export function consumeRecoveryCode(username: string, code: string): number | null {
  const users = loadUsers();
  const user = findUser(users, username);
  if (!user?.totp || !user.recoveryCodes?.length) return null;
  const typed = normalizeRecoveryCode(code);
  if (!/^[a-z0-9]{4}-[a-z0-9]{4}$/.test(typed)) return null;
  const i = user.recoveryCodes.findIndex((h) => bcrypt.compareSync(typed, h));
  if (i < 0) return null;
  user.recoveryCodes.splice(i, 1);
  saveUsers(users);
  return user.recoveryCodes.length;
}

export function regenerateRecoveryCodes(username: string): { success: boolean; recoveryCodes?: string[]; error?: string } {
  const users = loadUsers();
  const user = findUser(users, username);
  if (!user?.totp) return { success: false, error: "Two-factor sign-in is not on" };
  const recoveryCodes = newRecoveryCodes();
  user.recoveryCodes = hashRecoveryCodes(recoveryCodes);
  saveUsers(users);
  return { success: true, recoveryCodes };
}

export function passwordMatches(username: string, password: string): boolean {
  const user = findUser(loadUsers(), username);
  return Boolean(user?.passwordHash && bcrypt.compareSync(String(password ?? ""), user.passwordHash));
}

/** Two-factor sign-in off: by the user (who proved password and code) or reset by an administrator. */
export function removeTotp(username: string): { success: boolean; error?: string } {
  const users = loadUsers();
  const user = findUser(users, username);
  if (!user) return { success: false, error: "User not found" };
  delete user.totp;
  delete user.totpSetup;
  delete user.recoveryCodes;
  saveUsers(users);
  return { success: true };
}

// The stored XenServer and mail passwords are encrypted in lib/secret-box.ts,
// with a key of their own -- not one derived from the login secret above.

// ── User settings ───────────────────────────────────────────────────────

export function getUserSettings(username: string): UserSettings {
  const users = loadUsers();
  const user = users.find((u) => u.username.toLowerCase() === username.toLowerCase());
  return user?.settings ?? {};
}

export function updateUserSettings(
  username: string,
  patch: Partial<UserSettings>,
): { success: boolean; error?: string } {
  const users = loadUsers();
  const user = users.find((u) => u.username.toLowerCase() === username.toLowerCase());
  if (!user) return { success: false, error: "User not found" };
  user.settings = { ...user.settings, ...patch };
  saveUsers(users);
  return { success: true };
}

/* ── Pool grants ────────────────────────────────────────────────────────── */

/** Host ids this user is granted. Empty for users with no grant on record. */
export function getUserPools(username: string): string[] {
  const users = loadUsers();
  const user = users.find(
    (u) => u.username.toLowerCase() === username.toLowerCase(),
  );
  return user?.pools ?? [];
}

export function setUserPools(
  username: string,
  hostIds: string[],
): { success: boolean; error?: string } {
  const users = loadUsers();
  const user = users.find(
    (u) => u.username.toLowerCase() === username.toLowerCase(),
  );
  if (!user) return { success: false, error: "User not found" };
  // Deduplicate and drop empties so the stored list stays canonical.
  user.pools = [...new Set(hostIds.filter((id) => typeof id === "string" && id))];
  saveUsers(users);
  return { success: true };
}
