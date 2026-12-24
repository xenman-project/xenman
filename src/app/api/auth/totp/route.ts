import { NextRequest, NextResponse } from "next/server";
import { authenticateRequest } from "@/lib/api-auth";
import {
  MAX_TOTP_APPS,
  checkUserTotp,
  confirmTotpSetup,
  consumeRecoveryCode,
  passwordMatches,
  regenerateRecoveryCodes,
  removeTotp,
  removeTotpApp,
  startTotpSetup,
  totpAppRemovable,
  totpState,
} from "@/lib/auth";
import { auditRequest, clientIp } from "@/lib/audit";
import { loginBlocked, loginFailed, waitText } from "@/lib/login-guard";
import { groupedSecret, otpauthUri } from "@/lib/totp";
import { qrSvg } from "@/lib/totp-qr";

/**
 * A user's own two-factor sign-in (Settings > Account, and /setup-2fa when the
 * policy requires it): its state, setting it up with a QR code and a code from
 * the app, further apps, new recovery codes, switching it off. Reachable with a
 * session that has to set it up first; not with one that has to change its
 * password first.
 *
 * Once it is on, adding or removing an app and switching it off take the
 * password and a second factor: a stolen session alone must not be able to add
 * an app of its own. A recovery code will do, for a phone that is lost.
 */
const FAILED_AS: Record<string, string> = {
  start: "totp_app_added",
  remove: "totp_app_removed",
  disable: "totp_disabled",
  regenerate: "recovery_codes_regenerated",
};

export async function GET(request: NextRequest) {
  const auth = authenticateRequest(request);
  if (!auth) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (auth.pwc) return NextResponse.json({ error: "Password change required" }, { status: 403 });
  const state = totpState(auth.sub);
  if (!state) return NextResponse.json({ error: "User not found" }, { status: 404 });
  return NextResponse.json(state);
}

export async function POST(request: NextRequest) {
  const auth = authenticateRequest(request);
  if (!auth) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (auth.pwc) return NextResponse.json({ error: "Password change required" }, { status: 403 });
  const user = auth.sub;
  const body = await request.json().catch(() => ({}));
  const action = body.action;
  const ip = clientIp(request);

  // Wrong codes and passwords here count like wrong sign-ins: a stolen session
  // must not be a way to guess them.
  const state = totpState(user);
  const wait = loginBlocked(ip, user);
  if (wait > 0 && (action !== "start" || state?.enabled)) {
    return NextResponse.json({ error: `Too many failed attempts. Try again in ${waitText(wait)}.` }, { status: 429 });
  }
  const wrong = (detail: string, error: string) => {
    auditRequest(request, { category: "auth", action: FAILED_AS[action] ?? (state?.enabled ? "totp_app_added" : "totp_enabled"), outcome: "failure", detail });
    loginFailed(ip, user);
    return NextResponse.json({ error }, { status: 400 });
  };
  /** Password and second factor, the password first: a typo must not use up a recovery code. */
  const unproven = () => {
    if (!passwordMatches(user, String(body.password ?? ""))) return wrong("Wrong password", "The password is not right.");
    const code = String(body.code ?? "");
    if (/^\d{6}$/.test(code.replace(/\s/g, ""))) {
      if (!checkUserTotp(user, code)) return wrong("Wrong code", "The code is not right. If you just used it, wait for the next one.");
    } else if (consumeRecoveryCode(user, code) === null) {
      return wrong("Wrong recovery code", "That recovery code is not right, or was used already.");
    }
    return null;
  };

  if (action === "start") {
    if (state?.enabled) {
      if (state.apps.length >= MAX_TOTP_APPS) {
        return NextResponse.json({ error: `No more than ${MAX_TOTP_APPS} apps. Remove one first.` }, { status: 409 });
      }
      const no = unproven();
      if (no) return no;
    }
    const r = startTotpSetup(user);
    if (!r.success || !r.secret) return NextResponse.json({ error: r.error }, { status: 409 });
    const uri = otpauthUri(user, r.secret);
    return NextResponse.json({ secret: groupedSecret(r.secret), uri, qrSvg: qrSvg(uri) });
  }

  if (action === "confirm") {
    const r = confirmTotpSetup(user, String(body.code ?? ""), body.name);
    if (!r.success) return wrong("Wrong code while setting up", r.error ?? "The code is not right.");
    auditRequest(request, { category: "auth", action: state?.enabled ? "totp_app_added" : "totp_enabled", outcome: "success", detail: r.name });
    return NextResponse.json({ recoveryCodes: r.recoveryCodes });
  }

  if (action === "remove") {
    const id = String(body.id ?? "");
    const removable = totpAppRemovable(user, id);
    if (!removable.success) return NextResponse.json({ error: removable.error }, { status: 409 });
    const no = unproven();
    if (no) return no;
    const r = removeTotpApp(user, id);
    if (!r.success) return NextResponse.json({ error: r.error }, { status: 409 });
    auditRequest(request, { category: "auth", action: "totp_app_removed", outcome: "success", detail: r.name });
    return NextResponse.json({ success: true });
  }

  if (action === "regenerate") {
    if (!checkUserTotp(user, String(body.code ?? ""))) return wrong("Wrong code", "The code is not right.");
    const r = regenerateRecoveryCodes(user);
    if (!r.success) return NextResponse.json({ error: r.error }, { status: 409 });
    auditRequest(request, { category: "auth", action: "recovery_codes_regenerated", outcome: "success" });
    return NextResponse.json({ recoveryCodes: r.recoveryCodes });
  }

  if (action === "disable") {
    if (!state?.enabled) return NextResponse.json({ error: "Two-factor sign-in is not on" }, { status: 409 });
    if (state.required) {
      return NextResponse.json({ error: "Two-factor sign-in is required for your account (Settings > Security)." }, { status: 403 });
    }
    const no = unproven();
    if (no) return no;
    removeTotp(user);
    auditRequest(request, { category: "auth", action: "totp_disabled", outcome: "success" });
    return NextResponse.json({ success: true });
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
