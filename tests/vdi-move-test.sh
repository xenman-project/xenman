#!/bin/bash
. "$(dirname "${BASH_SOURCE[0]}")/env.sh"
# XenCenter's Move Virtual Disk (lib/vdi-move.ts) against the fake pool's move model
# (fake-xapi.js, copy-model and move-model): VDI.pool_migrate to another SR.
set -u
export no_proxy='127.0.0.1,localhost' NO_PROXY='127.0.0.1,localhost'
W=$BUILD
DATA=/var/tmp/xvdimove-data; FX=/var/tmp/xvdimove-fake
PORT=3201; XPORT=4501
B="http://127.0.0.1:$PORT"; J='-H Content-Type:application/json'; NODE=$NODE_BIN
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; pass=$((pass+1)); else echo "  FAIL  $1 (expected '$2', got '$3')"; fail=$((fail+1)); fi; }
BODY=/var/tmp/xvdimove-body.json
field() { "$NODE" -pe "const d=JSON.parse(require('fs').readFileSync(0)); $1" 2>/dev/null; }
code() { curl -sS -o $BODY -w "%{http_code}" "$@"; }

rm -rf "$DATA" "$FX"; mkdir -p "$DATA" "$FX"; echo normal > "$FX/mode"; touch "$FX/copy-model" "$FX/move-model" "$FX/task-list"
"$NODE" $TESTS/fake-xapi.js $XPORT "$FX" >> /var/tmp/xvdimove-fake.log 2>&1 & FPID=$!
cd "$W"
DATA_DIR="$DATA" NEXT_TELEMETRY_DISABLED=1 npx next start -p $PORT >> /var/tmp/xvdimove-server.log 2>&1 & PID=$!
cd /
trap 'kill $PID $FPID 2>/dev/null; pkill -f "next start -p $PORT"' EXIT
for _ in $(seq 60); do curl -s -o /dev/null "$B/login" && break; sleep 0.5; done

C=/var/tmp/xvdimove-cookie; A="-b $C"
curl -s -c $C -X POST $B/api/auth/login $J -d '{"username":"admin","password":"admin"}' >/dev/null
curl -s -b $C -c $C -X POST $B/api/auth/change-password $J -d '{"currentPassword":"admin","newPassword":"Cobalt-Test-4242"}' >/dev/null
curl -s -c $C -X POST $B/api/auth/login $J -d '{"username":"admin","password":"Cobalt-Test-4242"}' >/dev/null
code $A -X POST $B/api/hosts $J -d "{\"action\":\"add\",\"host\":{\"id\":\"pool1\",\"name\":\"Production\",\"address\":\"127.0.0.1\",\"port\":$XPORT,\"username\":\"root\",\"password\":\"secret\",\"useSsl\":false}}" >/dev/null
code $A -X POST $B/api/xen $J -d '{"action":"connect","hostId":"pool1"}' >/dev/null
S=$(field d.sessionRef < $BODY)
x() { code ${3:-$A} -X POST $B/api/xen $J -d "{\"action\":\"$1\",\"sessionRef\":\"${4:-$S}\"${2:+,$2}}"; }
WEB='"vmRef":"OpaqueRef:vm-1","vdiRef":"OpaqueRef:mvdi-web"'
OLD='"vmRef":"OpaqueRef:vm-3","vdiRef":"OpaqueRef:cvdi-3"'
moves() { grep -c '^vdi_migrate ' "$FX/calls.log" 2>/dev/null; }
sr() { field "const s=d.plan.srs.find(s=>s.name==='$1'); s ? s.enabled+' '+s.description : 'not listed'" < $BODY; }
ends() { for _ in $(seq 40); do x task_status "\"taskRef\":\"$1\"" >/dev/null; [ "$(field d.status < $BODY)" = pending ] || break; sleep 0.3; done; field d.status < $BODY; }
recent() { x tasks_list '' >/dev/null; field "const t=d.tasks.find(t=>t.operation==='Move disk'); t ? [t.state,t.by,t.object.class,t.object.ref,t.error||''].join('|') : 'none'" < $BODY; }

echo "=== a running VM: where its disk can go ==="
check "not blocked" "200 null web data 40 GB NFS-Storage" "$(x vdi_move_check "$WEB") $(field '[JSON.stringify(d.blocked), d.plan.disk, d.plan.size, d.plan.from].join(" ")' < $BODY)"
check "  shared storage with room" "true 1.2 TB free of 4 TB" "$(sr iSCSI-02)"
check "  where it is now" "false Current location" "$(sr NFS-Storage)"
check "  local storage of its host, and of another" "true 400 GB free of 500 GB|false Local storage must belong to resident host" "$(sr 'Local storage')|$(sr 'Local storage 2')"
check "  shared storage its host does not see" "false This storage repository cannot be seen from xs-01" "$(sr iSCSI-xs-02)"
check "  an SR that cannot mirror" "false Unsupported SR type" "$(sr SMB-Storage)"
check "  full, too small, detached" "false This storage repository is full|false 40 GB required when only 30 GB available|false The SR is currently detached." "$(sr 'Full SR')|$(sr 'Small SR')|$(sr 'Detached SR')"
check "  ISO library and HBA not listed" "not listed not listed" "$(sr 'ISO library') $(sr 'HBA LUNs')"
check "  the default SR is where it is: nothing preselected" null "$(field 'JSON.stringify(d.plan.defaultSr)' < $BODY)"

echo "=== a halted VM ==="
check "not blocked, the default SR preselected" "200 null OpaqueRef:sr-nfs" "$(x vdi_move_check "$OLD") $(field '[JSON.stringify(d.blocked), d.plan.defaultSr].join(" ")' < $BODY)"
check "  local storage of another host" "false This storage repository cannot be seen from xs-01" "$(sr 'Local storage 2')"

echo "=== disks that cannot be moved ==="
why() { x vdi_move_check "\"vmRef\":\"OpaqueRef:vm-1\",\"vdiRef\":\"OpaqueRef:mvdi-$1\"" >/dev/null; field d.blocked < $BODY; }
check "a snapshot" "Snapshot disks cannot be moved" "$(why snap)"
check "changed block tracking" "This virtual disk has CBT enabled. It cannot be moved to another storage repository." "$(why cbt)"
check "HA and DR" "This virtual disk is used for HA. It cannot be moved to another storage repository.|This virtual disk is used for DR. It cannot be moved to another storage repository." "$(why ha)|$(why dr)"
check "on an SR that cannot mirror" "Unsupported SR type" "$(why smb)"
check "attached to two VMs" "This virtual disk is attached to several VMs. It cannot be moved." "$(why both)"
check "the VM's disk list says the same" "200 web data:null with CBT:true a snapshot:true" \
  "$(x vm_disks '"vmRef":"OpaqueRef:vm-1"') $(field 'd.disks.slice(0,3).map(k=>k.vdi.nameLabel+":"+(k.vdi.moveBlocked&&true)).join(" ")' < $BODY)"
touch "$FX/move-busy"
check "a VM busy with something else" "The VM is busy with another operation. 409" "$(why web) $(x vdi_move "$WEB,\"srRef\":\"OpaqueRef:sr-iscsi2\"")"
rm -f "$FX/move-busy"; touch "$FX/move-unlicensed"
check "a license without it" "Your XenServer license does not include moving virtual disks. 409" "$(why web) $(x vdi_move "$WEB,\"srRef\":\"OpaqueRef:sr-iscsi2\"")"
rm -f "$FX/move-unlicensed"

echo "=== refused by the server ==="
check "a blocked disk" 409 "$(x vdi_move '"vmRef":"OpaqueRef:vm-1","vdiRef":"OpaqueRef:mvdi-cbt","srRef":"OpaqueRef:sr-iscsi2"')"
check "an SR without room, with the reason" "409 Small SR: 40 GB required when only 30 GB available" "$(x vdi_move "$WEB,\"srRef\":\"OpaqueRef:sr-small\"") $(field d.error < $BODY)"
check "the SR it is on" 409 "$(x vdi_move "$WEB,\"srRef\":\"OpaqueRef:sr-nfs\"")"
check "an SR not listed, none, not a ref" "400 400 400" "$(x vdi_move "$WEB,\"srRef\":\"OpaqueRef:sr-iso\"") $(x vdi_move "$WEB") $(x vdi_move "$WEB,\"srRef\":{\"a\":1}")"
check "another VM's disk, an unknown one, none" "404 404 400" \
  "$(x vdi_move '"vmRef":"OpaqueRef:vm-1","vdiRef":"OpaqueRef:cvdi-3","srRef":"OpaqueRef:sr-iscsi2"') $(x vdi_move '"vmRef":"OpaqueRef:vm-1","vdiRef":"OpaqueRef:nope","srRef":"OpaqueRef:sr-iscsi2"') $(x vdi_move '"vmRef":"OpaqueRef:vm-1","srRef":"OpaqueRef:sr-iscsi2"')"
check "  nothing reached XAPI" 0 "$(moves)"

echo "=== who may ==="
for u in op1:operator view1:viewer view2:viewer; do
  curl -s $A -X POST $B/api/auth/users $J -d "{\"username\":\"${u%:*}\",\"password\":\"Pass-12345-xm\",\"role\":\"${u#*:}\"}" >/dev/null
  [ "$u" = view2:viewer ] || curl -s $A -X PUT $B/api/auth/users/${u%:*} $J -d '{"pools":["pool1"]}' >/dev/null
  curl -s -c /var/tmp/xvdimove-${u%:*} -X POST $B/api/auth/login $J -d "{\"username\":\"${u%:*}\",\"password\":\"Pass-12345-xm\"}" >/dev/null
done
as() { code -b /var/tmp/xvdimove-$1 -X POST $B/api/xen $J -d '{"action":"connect","hostId":"pool1"}' >/dev/null; field d.sessionRef < $BODY; }
VS=$(as view1); OS=$(as op1)
check "a viewer may look, not move" "200 403" "$(x vdi_move_check "$WEB" "-b /var/tmp/xvdimove-view1" "$VS") $(x vdi_move "$WEB,\"srRef\":\"OpaqueRef:sr-iscsi2\"" "-b /var/tmp/xvdimove-view1" "$VS")"
check "without the pool, or signed out" "403 403 401" "$(x vdi_move_check "$WEB" "-b /var/tmp/xvdimove-view2") $(x vdi_move "$WEB,\"srRef\":\"OpaqueRef:sr-iscsi2\"" "-b /var/tmp/xvdimove-view2") $(x vdi_move_check "$WEB" "-H X-None:1")"
check "  nothing reached XAPI" 0 "$(moves)"

echo "=== moving ==="
touch "$FX/move-fails"
check "one that fails: started" 200 "$(x vdi_move "$WEB,\"srRef\":\"OpaqueRef:sr-iscsi2\"")"
check "  the task says so" failure "$(ends "$(field d.taskRef < $BODY)")"
check "  Recent Tasks too, with the reason" "failed|admin|VM|OpaqueRef:vm-1|SR_BACKEND_FAILURE_44 There is insufficient space" "$(recent)"
rm -f "$FX/move-fails"; : > "$FX/calls.log"
check "the running VM's, by an operator" 200 "$(x vdi_move "$WEB,\"srRef\":\"OpaqueRef:sr-iscsi2\"" "-b /var/tmp/xvdimove-op1" "$OS")"
T=$(field d.taskRef < $BODY)
check "  running in Recent Tasks" "running|op1|VM|OpaqueRef:vm-1|" "$(recent)"
check "  done" "success done|op1|VM|OpaqueRef:vm-1|" "$(ends "$T") $(recent)"
check "  one call, to that SR, without options" "vdi_migrate web data to iSCSI-02 options={}" "$(grep '^vdi_migrate ' "$FX/calls.log")"
check "  the disk list shows the new SR" "iSCSI-02" "$(x vm_disks '"vmRef":"OpaqueRef:vm-1"' >/dev/null; field 'd.disks.find(k=>k.vdi.nameLabel==="web data").sr.nameLabel' < $BODY)"
check "the halted VM's" "200 success" "$(x vdi_move "$OLD,\"srRef\":\"OpaqueRef:sr-nfs\"") $(ends "$(field d.taskRef < $BODY)")"
check "  one call" "2 vdi_migrate old disk to NFS-Storage options={}" "$(moves) $(grep '^vdi_migrate ' "$FX/calls.log" | tail -1)"
check "audited: disk and SR by name" 1 "$(grep '"action":"vdi_move"' "$DATA/audit.jsonl" | grep '"outcome":"success"' | grep '"actor":"op1"' | grep -c 'disk \\"web data\\" to SR \\"iSCSI-02\\"')"
check "looking is not audited" 0 "$(grep '"outcome":"success"' "$DATA/audit.jsonl" | grep -c '"action":"vdi_move_check"')"

echo; echo "$pass passed, $fail failed"
exit $fail
