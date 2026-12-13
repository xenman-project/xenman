#!/bin/bash
. "$(dirname "${BASH_SOURCE[0]}")/env.sh"
# A VM's Uptime after a restart: the VM's own event carries no start time
# (XAPI keeps it in the VM's VM_metrics), so the VM_metrics event brings it to
# the browser -- once per start time, not for every other change of the
# metrics. Against the stand-in pool (fake-xapi.js, vm-restart-events).
set -u
export no_proxy='127.0.0.1,localhost' NO_PROXY='127.0.0.1,localhost'
W=$BUILD
DATA=/var/tmp/up-data
FX=/var/tmp/fake-xapi-up
PORT=3189; XPORT=4489
BASE="http://127.0.0.1:$PORT"
NODE=$NODE_BIN
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; pass=$((pass+1)); else echo "  FAIL  $1 (expected '$2', got '$3')"; fail=$((fail+1)); fi; }
B=/var/tmp/up-body.json
field() { "$NODE" -pe "const d=JSON.parse(require('fs').readFileSync(0)); $1" 2>/dev/null; }
code() { curl -sS -o $B -w "%{http_code}" "$@"; }
J='-H Content-Type:application/json'

rm -rf "$DATA" "$FX"; mkdir -p "$DATA" "$FX"; echo normal > "$FX/mode"; touch "$FX/vm-restart-events"; : > /var/tmp/up-server.log
"$NODE" $TESTS/fake-xapi.js $XPORT "$FX" & FPID=$!
for _ in $(seq 100); do [ -f "$FX/state.json" ] && curl -s -o /dev/null "http://127.0.0.1:$XPORT/" && break; sleep 0.1; done
cd "$W"
DATA_DIR="$DATA" NEXT_TELEMETRY_DISABLED=1 npx next start -p $PORT >> /var/tmp/up-server.log 2>&1 & PID=$!
trap 'kill $PID $FPID 2>/dev/null' EXIT
for _ in $(seq 40); do curl -sS -o /dev/null "$BASE/login" 2>/dev/null && break; sleep 1; done
C=/var/tmp/up-cookie
curl -sS -c $C -X POST "$BASE/api/auth/login" $J -d '{"username":"admin","password":"admin"}' >/dev/null
curl -sS -b $C -c $C -X POST "$BASE/api/auth/change-password" $J -d '{"currentPassword":"admin","newPassword":"Cobalt-Test-4242"}' >/dev/null
curl -sS -c $C -X POST "$BASE/api/auth/login" $J -d '{"username":"admin","password":"Cobalt-Test-4242"}' >/dev/null
curl -sS -b $C -X POST "$BASE/api/hosts" $J -d "{\"action\":\"add\",\"host\":{\"id\":\"pool1\",\"name\":\"Production\",\"address\":\"127.0.0.1\",\"port\":$XPORT,\"username\":\"root\",\"password\":\"secret\",\"useSsl\":false}}" >/dev/null
xen() { code -b $C -X POST "$BASE/api/xen" $J -d "$1"; }

echo "=== a VM restarts ==="
xen '{"action":"connect","hostId":"pool1"}' >/dev/null
S=$(field 'd.sessionRef' < $B)
check "connected" true "$([ -n "$S" ] && [ "$S" != undefined ] && echo true)"
xen "{\"action\":\"event_register\",\"sessionRef\":\"$S\"}" >/dev/null
T=$(field 'd.token' < $B)
check "event loop registered" 200 "$(xen "{\"action\":\"event_poll\",\"sessionRef\":\"$S\",\"token\":\"$T\"}")"
check "the VM's event names its metrics, without a start time" "OpaqueRef:vmm-1 undefined" "$(field 'const v=d.events.find(e=>e.class==="vm"); v.data.metrics+" "+v.data.startTime' < $B)"
check "its metrics bring the new start time" "20261213T09:00:00Z" "$(field 'd.events.find(e=>e.class==="vm_metrics").data.startTime' < $B)"
check "  once, not for the memory change after it" 1 "$(field 'd.events.filter(e=>e.class==="vm_metrics").length' < $B)"
T=$(field 'd.token' < $B)
xen "{\"action\":\"event_poll\",\"sessionRef\":\"$S\",\"token\":\"$T\"}" >/dev/null
check "the same start time again: not passed on" 0 "$(field 'd.events.filter(e=>e.class==="vm_metrics").length' < $B)"

echo
echo "$pass passed, $fail failed"
[ $fail -eq 0 ]
