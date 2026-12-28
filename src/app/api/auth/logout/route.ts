import { NextRequest, NextResponse } from "next/server";
import { auditRequest } from "@/lib/audit";
import { setAuthCookie } from "@/lib/auth-cookie";
import { authenticateRequest } from "@/lib/api-auth";
import { endLoginSession } from "@/lib/login-sessions";
import { removeSessionsForLogin } from "@/lib/xen-sessions";

export async function POST(request: NextRequest) {
  // Anyone may ask for this: only somebody who was signed in has signed out.
  const session = authenticateRequest(request);
  if (session) {
    auditRequest(request, {
      category: "auth",
      action: "logout",
      outcome: "success",
    });
  }

  // Ended here, not only forgotten by this browser: a copy of the cookie is worthless after.
  const sid = session?.sid;
  endLoginSession(sid);
  // And the pools' sessions this sign-in opened, at the pools too (lib/xen-sessions.ts).
  removeSessionsForLogin(sid);

  const response = NextResponse.json({ success: true });
  setAuthCookie(request, response, "", 0);
  return response;
}
