#!/bin/bash
. "$(dirname "${BASH_SOURCE[0]}")/env.sh"
# Regressions for the security advisories of December 2026 that are not seen
# from outside: the modules themselves, loaded from src/ by Node's type
# stripping (relative imports get their .ts; ./auth, which needs the build's
# dependencies, a stand-in -- none of the checks reaches it).
set -u
NODE=$NODE_BIN
T=/var/tmp/secu; rm -rf $T; mkdir -p $T/data
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; pass=$((pass+1)); else echo "  FAIL  $1 (expected '$2', got '$3')"; fail=$((fail+1)); fi; }

cat > $T/hooks.mjs <<'EOF'
import fs from "node:fs";
import { fileURLToPath } from "node:url";
export async function resolve(spec, ctx, next) {
  if (spec === "./auth") return { url: "data:text/javascript,export const COOKIE_NAME='x';export function verifyToken(){return null}", shortCircuit: true };
  if (spec.startsWith(".") && !/\.[cm]?[jt]s$/.test(spec)) {
    const url = new URL(spec + ".ts", ctx.parentURL);
    if (fs.existsSync(fileURLToPath(url))) return { url: url.href, shortCircuit: true };
  }
  return next(spec, ctx);
}
EOF
cat > $T/register.mjs <<EOF
import { register } from "node:module";
register("file://$T/hooks.mjs");
EOF
run() { DATA_DIR=$T/data XENMAN_LOGIN_IP_LIMIT=3 XENMAN_LOGIN_GUARD_MAX=50 "$NODE" --no-warnings --import "file://$T/register.mjs" --input-type=module -e "$1" 2>&1; }

echo "=== login throttle (GHSA-6pwm-823j-7f3j) ==="
out=$(run "
const g = await import('$REPO/src/lib/login-guard.ts');
const map = globalThis._xenmanLoginGuard;
for (let i = 0; i < 3; i++) g.loginFailed('192.0.2.1', 'user' + i);
const before = map.size;
let blocked = 0;
for (let i = 0; i < 1000; i++) if (g.loginBlocked('192.0.2.1', 'x'.repeat(100000) + i) > 0) blocked++;
const after = map.size;
const keyChars = [...map.keys()].reduce((n, k) => n + k.length, 0);
for (let i = 0; i < 200; i++) g.loginFailed('198.51.100.' + i, 'u');
console.log(blocked, after === before ? 'unchanged' : 'grew ' + (after - before), keyChars < 2000 ? 'small-keys' : 'keys ' + keyChars, map.size <= 50 ? 'capped' : 'size ' + map.size);
")
check "a blocked address: 1000 refused logins with 100 KB names" "1000 unchanged small-keys capped" "$out"

echo "=== audit fields (GHSA-9gmr-mp7r-p696) ==="
out=$(run "
const a = await import('$REPO/src/lib/audit.ts');
for (let i = 0; i < 100; i++) a.audit({ actor: 'op1', role: 'operator', ip: '192.0.2.9', category: 'vm', action: 'vm_destroy', outcome: 'success', detail: 'PRIOR_EVIDENCE' });
for (let i = 0; i < 5; i++) a.audit({ actor: 'x'.repeat(5 * 1024 * 1024 + 1) + i, role: '-', ip: '192.0.2.66', category: 'auth', action: 'login', outcome: 'failure', detail: 'd'.repeat(100000) });
const fs = await import('node:fs');
const lines = fs.readFileSync('$T/data/audit.jsonl', 'utf8').trim().split('\n');
const prior = lines.filter((l) => l.includes('PRIOR_EVIDENCE')).length;
const last = JSON.parse(lines.at(-1));
console.log(prior, fs.existsSync('$T/data/audit.1.jsonl') ? 'rotated' : 'not-rotated', last.actor.length < 300 && last.actor.endsWith('[truncated]') ? 'actor-capped' : 'actor ' + last.actor.length, last.detail.length < 2100 ? 'detail-capped' : 'detail ' + last.detail.length);
")
check "five failed logins with 5 MiB names keep the earlier history" "100 not-rotated actor-capped detail-capped" "$out"

echo "=== syslog framing (GHSA-ch29-qq8f-vcrq) ==="
out=$(run "
const s = await import('$REPO/src/lib/syslog-forward.ts');
const m = s.formatSyslog({ ts: '2026-12-15T09:00:00Z', actor: 'admin\n<110>1 2026-12-15T09:00:00.000Z xenman xenman - login [x] forged', role: '-', ip: '192.0.2.1', category: 'auth', action: 'login', outcome: 'failure', target: 't\r\nu', detail: 'c\r\nd\u0000e' }, 'host');
console.log(/[\r\n\u0000]/.test(m) ? 'control-chars' : 'one-line', m.includes('forged') ? 'text-kept' : 'text-lost');
")
check "newlines in audit fields: one message, the text kept" "one-line text-kept" "$out"

echo "=== update package members (GHSA-vxfg-7cjw-hw56) ==="
X="$NODE $REPO/appliance/xenup.js"
mkdir -p $T/k $T/payload $T/system/etc $T/out
echo "// server" > $T/payload/server.js; echo "x" > $T/system/etc/x.conf
$X keygen --out $T/k >/dev/null
$X pack --payload $T/payload --system $T/system --version 9.9.9 --key $T/k/release-key --out $T/good.xenup >/dev/null 2>&1
check "a genuine package verifies" 0 "$($X verify --file $T/good.xenup --key $T/k/release-key.pub >/dev/null 2>&1; echo $?)"
# repack <member>: the same package, that member a symlink to a copy of itself
# outside the work directory -- its digest still matches.
repack() {
  rm -rf $T/m; mkdir -p $T/m; tar -xzf $T/good.xenup -C $T/m
  cp $T/m/$1 $T/out/$1; rm $T/m/$1; ln -s $T/out/$1 $T/m/$1
  (cd $T/m && tar -czf $T/bad-$1.xenup $(tar -tzf $T/good.xenup))
}
for m in payload.tar.gz manifest.json; do
  repack $m
  out=$($X verify --file $T/bad-$m.xenup --key $T/k/release-key.pub --extract $T/stage-$m 2>&1); rc=$?
  check "$m as a symlink: refused" "1 not a plain file" "$rc $(echo "$out" | grep -o 'not a plain file' | head -1)"
done

echo "=== Node.js watch (GHSA-9gh4-32cr-rh2p) ==="
cat > $T/index.json <<'EOF'
[{"version":"v24.99.0/;e${IFS}touch${IFS}/var/tmp/secu/MARK;#","security":true},
 {"version":"v24.24.1","security":true},
 {"version":"v24.24.0","security":false}]
EOF
check "a version that is not x.y.z is skipped" "24.24.1 v24.24.1" "$($NODE $REPO/appliance/node-newer.js $T/index.json 24.24.0 | $NODE -pe 'const d=JSON.parse(require("fs").readFileSync(0));d.newest+" "+d.security.join(",")')"
check "  node-watch.sh builds no sed program from the version" 0 "$(grep -c 'sed -i.*NEWEST' $REPO/.github/node-watch.sh)"

echo; echo "$pass passed, $fail failed"; exit $fail
