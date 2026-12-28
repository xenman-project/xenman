// How many audit entries requests without a sign-in may cause.
//
// The audit log keeps a fixed size (lib/audit.ts), so whoever can add entries
// without end pushes out the older ones. Failed sign-ins, wrong links and
// refused answers from Entra ID need no account: past a limit per address, and
// one for all addresses together, they are counted instead of written. The log
// says when that begins, and afterwards how many it was.
//
// The limit per address lies above what the login throttle lets one address
// fail in the same time (lib/login-guard.ts), so an ordinary series of wrong
// passwords is recorded in full.

const num = (name: string, fallback: number) => Number(process.env[name]) || fallback;

const WINDOW_MS = num("XENMAN_AUDIT_ANON_WINDOW_MS", 60 * 60_000);
const PER_ADDRESS = num("XENMAN_AUDIT_ANON_PER_ADDRESS", 60);
const IN_ALL = num("XENMAN_AUDIT_ANON_TOTAL", 200);

interface Budget {
  endsAt: number;
  written: number;
  byAddress: Map<string, number>;
  leftOut: number;
}

// On globalThis: Next.js loads this file once for every bundle that uses it.
const g = globalThis as unknown as { _xenmanAuditBudget?: Budget };

const span = (ms: number) => (ms >= 60_000 ? `${Math.ceil(ms / 60_000)} minutes` : `${Math.ceil(ms / 1000)} seconds`);

/**
 * Whether one more entry of a request without a sign-in is written. `known`: the
 * password was right, so somebody's account is at stake -- not lost among those
 * of other addresses, only the limit per address counts. `note` writes a line
 * about the limit itself.
 */
export function anonymousEntryAllowed(ip: string, known: boolean, note: (ip: string, detail: string) => void): boolean {
  const now = Date.now();
  let b = g._xenmanAuditBudget;
  if (!b || b.endsAt <= now) b = g._xenmanAuditBudget = { endsAt: now + WINDOW_MS, written: 0, byAddress: new Map(), leftOut: 0 };
  const mine = b.byAddress.get(ip) ?? 0;
  if (mine < PER_ADDRESS && (known || b.written < IN_ALL)) {
    b.byAddress.set(ip, mine + 1);
    if (!known) b.written++;
    return true;
  }
  if (b.leftOut++ === 0) {
    const left = b.endsAt - now;
    const window = b;
    note(ip, `Too many failed requests without a sign-in${mine >= PER_ADDRESS ? " from this address" : ""}: further ones are only counted for up to ${span(left)}`);
    setTimeout(() => note("-", `${window.leftOut} failed request(s) without a sign-in were not recorded one by one`), left).unref();
  }
  return false;
}
