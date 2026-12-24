#!/bin/bash
. "$(dirname "${BASH_SOURCE[0]}")/env.sh"
# The VM list: current CPU and memory of every VM out of its host's performance
# data (vm_usage), and the versions of the VM Tools (vm_tools).
set -u
export no_proxy='127.0.0.1,localhost' NO_PROXY='127.0.0.1,localhost'
DATA=/var/tmp/vm-usage-data
FX=/var/tmp/fake-xapi-vm-usage
W=/var/tmp/vm-usage-work
PORT=3158; XPORT=4518
BASE="http://127.0.0.1:$PORT"; X="$BASE/api/xen"
NODE=$NODE_BIN
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; pass=$((pass+1)); else echo "  FAIL  $1 (expected '$2', got '$3')"; fail=$((fail+1)); fi; }
B=/var/tmp/vm-usage-body.json
field() { "$NODE" -pe "const d=JSON.parse(require('fs').readFileSync(0)); $1" 2>/dev/null; }
code() { curl -sS -o $B -w "%{http_code}" "$@"; }
J='-H Content-Type:application/json'

rm -rf "$DATA" "$FX" "$W"; mkdir -p "$DATA" "$FX" "$W"; echo normal > "$FX/mode"

echo "=== reading an export, comparing versions ==="
cat > "$W/hooks.mjs" <<'EOF'
import fs from "node:fs";
import { fileURLToPath } from "node:url";
export async function resolve(spec, ctx, next) {
  if (spec.startsWith(".") && !/\.[cm]?[jt]s$/.test(spec)) {
    const url = new URL(spec + ".ts", ctx.parentURL);
    if (fs.existsSync(fileURLToPath(url))) return { url: url.href, shortCircuit: true };
  }
  return next(spec, ctx);
}
EOF
printf 'import { register } from "node:module";\nregister("file://%s/hooks.mjs");\n' "$W" > "$W/register.mjs"
out=$("$NODE" --no-warnings --import "file://$W/register.mjs" --input-type=module -e "
const u = await import('$REPO/src/lib/vm-usage.ts');
const G = 1024 ** 3;
const x = { step: 5, legend: ['AVERAGE:host:h:cpu0','AVERAGE:vm:a:cpu0','AVERAGE:vm:a:cpu10','AVERAGE:vm:a:cpu_usage','AVERAGE:vm:a:memory','AVERAGE:vm:a:memory_internal_free','AVERAGE:vm:b:cpu0','AVERAGE:vm:b:memory','AVERAGE:vm:c:cpu0'],
  rows: [{ t: 1, v: [1, 0.9, 0.9, 9, G, 0, 0.1, G, null] }, { t: 2, v: [1, 0.2, 0.4, 9, 4 * G, 1024 * 1024, 0.5, 2 * G, null] }, { t: 3, v: [1, null, null, 9, null, null, null, null, null] }] };
const r = u.latestVmUsage(x);
console.log('a', Math.round(r.a.cpu), r.a.memoryUsed / G, r.a.memoryTotal / G);
console.log('b', Math.round(r.b.cpu), r.b.memoryUsed, r.b.memoryTotal / G);
console.log('c', r.c.cpu, r.c.memoryTotal, Object.keys(r).join(''));
console.log('empty', JSON.stringify(u.latestVmUsage({ step: 0, legend: [], rows: [] })));
console.log('order', ['10.0.0.1','9.6.0.19','9.10.1','9.4.0.10','9.6'].sort(u.compareToolsVersions).join(' '));
const n = u.newestTools([{version:'9.4.0.10',windows:true},{version:'9.6.0.19',windows:true},{version:'10.0.0.1',windows:false},{version:null,windows:false}]);
console.log('newest', n.windows, n.other, u.newestTools([]).windows);
const older = (...a) => { const o = u.olderTools(...a); return o ? o.than + (o.published ? '!' : '') : '-'; };
console.log('published', older('9.6.0.19', true, n, '9.6.1.36'), older('9.6.1.36', true, n, '9.6.1.36'), older('9.6.1.16', true, n, '9.6.1.36'), older('9.7.0.1', true, n, '9.6.1.36'), older(null, true, n, '9.6.1.36'));
console.log('pool', older('9.4.0.10', true, n, null), older('9.6.0.19', true, n, null), older('9.4.0.10', true, { windows: '9.7.0.1', other: null }, '9.6.1.36'));
console.log('linux', older('8.4.0.1', false, n, '9.6.1.36'), older('10.0.0.1', false, n, '99.0.0.0'));
console.log('os', ['Microsoft Windows Server 2022 Standard','Windows 11 Enterprise','Debian GNU/Linux 13 (trixie)','Ubuntu 24.04.1 LTS','Microsoft Windows Server 2012 R2 Datacenter','Windows 10 Pro','Red Hat Enterprise Linux release 9.4 (Plow)','CentOS Linux release 7.9.2009 (Core)','FreeBSD','Windows Vista','(odd)'].map(u.shortOs).join('|'));
" 2>&1)
check "the newest row that has values, the cores averaged" "a 30 3 4" "$(echo "$out" | grep '^a ')"
check "without the VM Tools: how much is in use is not known" "b 50 null 2" "$(echo "$out" | grep '^b ')"
check "never recorded: nothing, and the host is not a VM" "c null null abc" "$(echo "$out" | grep '^c ')"
check "an empty export" "empty {}" "$(echo "$out" | grep '^empty')"
check "versions by number, not by letter" "order 9.4.0.10 9.6 9.6.0.19 9.10.1 10.0.0.1" "$(echo "$out" | grep '^order')"
check "the newest, Windows and Linux apart" "newest 9.6.0.19 10.0.0.1 null" "$(echo "$out" | grep '^newest')"

check "Windows against the published version, its first three numbers" "published 9.6.1.36! - - - -" "$(echo "$out" | grep '^published')"
check "  without one, or behind the pool: against the pool" "pool 9.6.0.19 - 9.7.0.1" "$(echo "$out" | grep '^pool')"
check "  Linux always against the pool" "linux 10.0.0.1 -" "$(echo "$out" | grep '^linux')"
check "a system's name, short" "os Server 2022|Windows 11|Debian 13|Ubuntu 24.04|Server 2012 R2|Windows 10|Red Hat 9.4|CentOS Linux 7.9|FreeBSD|Windows Vista|(odd)" "$(echo "$out" | grep '^os')"

"$NODE" $TESTS/fake-xapi.js $XPORT "$FX" > /var/tmp/vm-usage-fake.log 2>&1 & FPID=$!
cd "$BUILD"
DATA_DIR="$DATA" NEXT_TELEMETRY_DISABLED=1 XENMAN_RRD_CACHE_MS=1 npx next start -p $PORT > /var/tmp/vm-usage-server.log 2>&1 & PID=$!
trap 'kill $PID $FPID 2>/dev/null' EXIT
for _ in $(seq 40); do curl -sS -o /dev/null "$BASE/login" 2>/dev/null && break; sleep 1; done
C=/var/tmp/vm-usage-cookie; A="-b $C"
curl -sS -c $C -X POST "$BASE/api/auth/login" $J -d '{"username":"admin","password":"admin"}' >/dev/null
curl -sS -b $C -c $C -X POST "$BASE/api/auth/change-password" $J -d '{"currentPassword":"admin","newPassword":"Cobalt-Test-4242"}' >/dev/null
curl -sS $A -X POST "$BASE/api/hosts" $J -d "{\"action\":\"add\",\"host\":{\"id\":\"pool1\",\"name\":\"Production\",\"address\":\"127.0.0.1\",\"port\":$XPORT,\"username\":\"root\",\"password\":\"secret\",\"useSsl\":false}}" >/dev/null
check "connected" 200 "$(code $A -X POST $X $J -d '{"action":"connect","hostId":"pool1"}')"
S=$(field d.sessionRef < $B)
xen() { code ${3:-$A} -X POST $X $J -d "{\"action\":\"$1\",\"sessionRef\":\"${4:-$S}\"$2}"; }
calls() { grep -c "$1" "$FX/calls.log"; }
U1=aaaaaaaa-0000-4000-8000-000000000001; U2=aaaaaaaa-0000-4000-8000-000000000002

echo "=== CPU and memory ==="
check "the pool" 200 "$(xen vm_usage '')"
check "  every running VM, no host and no stopped VM" "$U1 $U2" "$(field 'Object.keys(d.usage).sort().join(" ")' < $B)"
check "  CPU in percent, memory in bytes" "38 3221225472 4294967296" "$(field "const v=d.usage['$U1']; Math.round(v.cpu)+' '+v.memoryUsed+' '+v.memoryTotal" < $B)"
check "  each host asked once" "1 1 0" "$(calls 'GET /rrd_updates xs-01 host=true interval=5') $(calls 'GET /rrd_updates xs-02 host=true interval=5') $(field d.missing.length < $B)"
check "one host" "200 $U2" "$(xen vm_usage ',"hostRef":"OpaqueRef:host-2"') $(field 'Object.keys(d.usage).join(" ")' < $B)"
check "  the other not asked" 1 "$(calls 'GET /rrd_updates xs-01')"
touch "$FX/rrd-json"
check "the answer as JSON" "200 38" "$(xen vm_usage '') $(field "Math.round(d.usage['$U1'].cpu)" < $B)"
rm -f "$FX/rrd-json"
touch "$FX/rrd-h2-down"
check "a host that does not answer: the others shown, it is named" "200 $U1 OpaqueRef:host-2" "$(xen vm_usage '') $(field 'Object.keys(d.usage).join(" ")+" "+d.missing.join(" ")' < $B)"
rm -f "$FX/rrd-h2-down"
check "not a ref" 400 "$(xen vm_usage ',"hostRef":"http://evil/"')"
check "an address from the browser is ignored" 0 "$(xen vm_usage ',"host":"203.0.113.9"' >/dev/null; calls 203.0.113.9)"

echo "=== VM Tools ==="
check "none reported" "200 0" "$(xen vm_tools '') $(field 'Object.keys(d.tools).length' < $B)"
touch "$FX/vm-tools"
check "in one call" "200 1" "$(N=$(calls 'VM_guest_metrics.get_all_records'); xen vm_tools ''; echo " $(( $(calls 'VM_guest_metrics.get_all_records') - N ))")"
check "  versions and system" "9.4.0.10:true 9.6.0.19:true 10.0.0.1:false" "$(field '[1,2,4].map(n=>{const t=d.tools["OpaqueRef:gm-vm-"+n]; return t.version+":"+t.windows}).join(" ")' < $B)"
check "  drivers without the agent, system unknown" "null true null" "$(field 'const t=d.tools["OpaqueRef:gm-vm-5"]; t.version+" "+t.drivers+" "+t.windows' < $B)"
check "  the system by its name, none where the guest gave none" "Microsoft Windows Server 2022 Standard|Debian GNU/Linux 13 (trixie)|null" "$(field '[1,4,5].map(n=>String(d.tools["OpaqueRef:gm-vm-"+n].os)).join("|")' < $B)"
check "  no published version known" null "$(field d.published < $B)"
mkdir -p "$DATA/updates"; echo '{"checkedAt":"2026-12-24T10:00:00Z","windows":"9.6.1.36"}' > "$DATA/updates/vm-tools.json"
check "  with one" "200 9.6.1.36" "$(xen vm_tools '') $(field d.published < $B)"

echo "=== who may see it ==="
for u in view1 view2; do
  curl -sS $A -X POST "$BASE/api/auth/users" $J -d "{\"username\":\"$u\",\"password\":\"Birch-Leaf-1357\",\"role\":\"viewer\"}" >/dev/null
done
curl -sS $A -X PUT "$BASE/api/auth/users/view1" $J -d '{"pools":["pool1"]}' >/dev/null
for u in view1 view2; do curl -sS -c /var/tmp/vm-usage-$u -X POST "$BASE/api/auth/login" $J -d "{\"username\":\"$u\",\"password\":\"Birch-Leaf-1357\"}" >/dev/null; done
code -b /var/tmp/vm-usage-view1 -X POST $X $J -d '{"action":"connect","hostId":"pool1"}' >/dev/null
V1=$(field d.sessionRef < $B)
check "a viewer with the pool" "200 200" "$(xen vm_usage '' "-b /var/tmp/vm-usage-view1" "$V1") $(xen vm_tools '' "-b /var/tmp/vm-usage-view1" "$V1")"
check "  not one without it, with someone else's session" "403 403" "$(xen vm_usage '' "-b /var/tmp/vm-usage-view2") $(xen vm_tools '' "-b /var/tmp/vm-usage-view2")"
check "nobody signed in" 401 "$(xen vm_usage '' "-H X-None:1")"
echo "=== each user's columns ==="
SET="$BASE/api/auth/settings"; V="-b /var/tmp/vm-usage-view1"
set_() { code $1 -X PATCH $SET $J -d "$2"; }
cols() { curl -sS $1 $SET | field 'JSON.stringify(d.vmColumns)+" "+d.autoRefresh'; }
check "never chosen: the server says nothing" "undefined undefined" "$(cols "$A")"
set_ "$A" '{"autoRefresh":false}' >/dev/null
check "chosen, each once and in order" '200 ["os","cpu","tools"] false' "$(set_ "$A" '{"vmColumns":["tools","os","cpu","os"]}') $(cols "$A")"
check "  a viewer has their own" '200 ["host"] undefined' "$(set_ "$V" '{"vmColumns":["host"]}') $(cols "$V")"
check "  the other user's stay" '["os","cpu","tools"] false' "$(cols "$A")"
for bad in '["os","evil"]' '"os"' '{"os":true}' '[1]' '[["os"]]'; do
  check "  refused: $bad" 400 "$(set_ "$A" "{\"vmColumns\":$bad,\"autoRefresh\":true}")"
done
check "  nothing changed by those" '["os","cpu","tools"] false' "$(cols "$A")"
check "Auto-Refresh leaves the columns" '200 ["os","cpu","tools"] true' "$(set_ "$A" '{"autoRefresh":true}') $(cols "$A")"
check "none at all" '200 [] true' "$(set_ "$A" '{"vmColumns":[]}') $(cols "$A")"
check "back to the default" '200 undefined true' "$(set_ "$A" '{"vmColumns":null}') $(cols "$A")"
check "nobody signed in" 401 "$(set_ "-H X-None:1" '{"vmColumns":[]}')"

check "asked every few seconds: not in the audit log" 0 "$(grep '"outcome":"success"' "$DATA/audit.jsonl" | grep -cE '"action":"(xen_)?vm_(usage|tools)"')"

echo; echo "$pass passed, $fail failed"
exit $fail
