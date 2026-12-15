import { NextRequest, NextResponse } from "next/server";
import { getInviteUser, acceptInvite, validatePassword } from "@/lib/auth";
import { auditRequest } from "@/lib/audit";
import { endUserSessions } from "@/lib/login-sessions";
import { removeSessionsForActor } from "@/lib/xen-sessions";

// GET — validate token and return user info
export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get("token");
  if (!token) {
    return NextResponse.json({ error: "Token is required" }, { status: 400 });
  }

  const user = getInviteUser(token);
  if (!user) {
    return NextResponse.json(
      { error: "Invalid or expired invitation link" },
      { status: 400 },
    );
  }

  return NextResponse.json({ username: user.username });
}

// POST — accept invitation and set password
export async function POST(request: NextRequest) {
  try {
    const { token, password } = await request.json();
    if (!token || !password) {
      return NextResponse.json(
        { error: "Token and password are required" },
        { status: 400 },
      );
    }

    // Resolve the account before the token is consumed, so the entry can name it.
    const target = getInviteUser(token);

    const pwError = validatePassword(password, target?.username);
    if (pwError) {
      return NextResponse.json({ error: pwError }, { status: 400 });
    }

    const result = acceptInvite(token, password);
    if (!result.success) {
      auditRequest(request, {
        actor: target?.username ?? "-",
        role: "-",
        category: "user",
        action: "invite_accepted",
        outcome: "failure",
        detail: result.error,
      });
      return NextResponse.json({ error: result.error }, { status: 400 });
    }

    // A password set by an invitation starts afresh: no sign-in from before it
    // counts again -- after the console recovery, the attacker's among them
    // (GHSA-2q67-34h4-8p3c). As a password reset does.
    const ended = target?.username ? endUserSessions(target.username) : 0;
    if (target?.username) removeSessionsForActor(target.username);

    auditRequest(request, {
      actor: target?.username ?? "-",
      role: "-",
      category: "user",
      action: "invite_accepted",
      outcome: "success",
      detail: `Account activated, password set${ended ? `, ${ended} earlier sign-in(s) ended` : ""}`,
    });

    return NextResponse.json({ success: true });
  } catch {
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
