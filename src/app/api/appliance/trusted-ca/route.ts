import { X509Certificate } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/api-auth";
import { isAppliance } from "@/lib/appliance-update";
import { readRequestResult, readTrustedCas, requestPending } from "@/lib/os-update";
import { postOsRequest } from "@/lib/os-update-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Well below the 16 KB a request to the root side may have. */
const MAX_PEM = 10 * 1024;

/** The certificate authorities added here, and the last request about them. */
export async function GET(request: NextRequest) {
  const auth = requireRole(request, "admin");
  if (auth.error) return auth.error;
  if (!isAppliance()) return NextResponse.json({ appliance: false });
  const r = readRequestResult();
  return NextResponse.json({
    appliance: true,
    certificates: readTrustedCas(),
    request: r?.action === "set-ca" ? r : null,
    requestPending: requestPending(),
  });
}

/**
 * Adds a certificate authority. Read here only to answer quickly and name it
 * in the audit log; the root side parses it again and decides.
 */
export async function POST(request: NextRequest) {
  const auth = requireRole(request, "admin");
  if (auth.error) return auth.error;
  const body = (await request.json().catch(() => null)) as { pem?: unknown } | null;
  const text = typeof body?.pem === "string" ? body.pem : "";
  const m = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/.exec(text);
  if (!m || m[0].length > MAX_PEM) {
    return NextResponse.json({ error: "Paste or choose a certificate in PEM or DER format" }, { status: 400 });
  }
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(m[0]);
  } catch {
    return NextResponse.json({ error: "The certificate cannot be read" }, { status: 400 });
  }
  if (!cert.ca) {
    return NextResponse.json(
      { error: "This is not a certificate authority. Add the root certificate the firewall issues its certificates with." },
      { status: 400 },
    );
  }
  const name = /^CN=(.*)$/m.exec(cert.subject)?.[1] ?? cert.subject.split("\n")[0];
  return postOsRequest(
    request,
    "set-ca",
    { action: "appliance_ca_add", target: name.slice(0, 64) },
    { ca: { action: "add", pem: m[0] } },
  );
}

export async function DELETE(request: NextRequest) {
  const auth = requireRole(request, "admin");
  if (auth.error) return auth.error;
  const body = (await request.json().catch(() => null)) as { fingerprint?: unknown } | null;
  const fp = typeof body?.fingerprint === "string" ? body.fingerprint.toUpperCase() : "";
  if (!/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fp)) {
    return NextResponse.json({ error: "Not a certificate fingerprint" }, { status: 400 });
  }
  const name = readTrustedCas().find((c) => c.fingerprint === fp)?.name ?? fp;
  return postOsRequest(
    request,
    "set-ca",
    { action: "appliance_ca_remove", target: name.slice(0, 64) },
    { ca: { action: "remove", fingerprint: fp } },
  );
}
