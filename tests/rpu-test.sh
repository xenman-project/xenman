#!/bin/bash
. "$(dirname "${BASH_SOURCE[0]}")/env.sh"
# Rolling pool upgrade as XenCenter does it, against the stand-in pool
# (fake-xapi.js, rpu-model): the pre-checks with XenCenter's texts, the
# automatic and the manual mode, a host that comes back unchanged, a pool
# already half upgraded, a stop, and the install password kept out of files.
set -u
export no_proxy='127.0.0.1,localhost' NO_PROXY='127.0.0.1,localhost'
W=$BUILD
DATA=/var/tmp/rpu-data
FX=/var/tmp/fake-xapi-rpu
PORT=3187; XPORT=4487
BASE="http://127.0.0.1:$PORT"
NODE=$NODE_BIN
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; pass=$((pass+1)); else echo "  FAIL  $1 (expected '$2', got '$3')"; fail=$((fail+1)); fi; }
B=/var/tmp/rpu-body.json
field() { "$NODE" -pe "const d=JSON.parse(require('fs').readFileSync(0)); $1" 2>/dev/null; }
code() { curl -sS -o $B -w "%{http_code}" "$@"; }
J='-H Content-Type:application/json'
pool() { "$NODE" -pe "const d=JSON.parse(require('fs').readFileSync('$FX/state.json','utf8')); $1"; }

wait_fake() { for _ in $(seq 100); do [ -f "$FX/state.json" ] && curl -s -o /dev/null "http://127.0.0.1:$XPORT/" && return; sleep 0.1; done; echo "  (stand-in pool did not start)"; }
# A fresh stand-in pool; the flags given stay set for it.
start_fake() {
  [ -n "${FPID:-}" ] && kill $FPID 2>/dev/null; sleep 0.3
  rm -rf "$FX"; mkdir -p "$FX"; echo normal > "$FX/mode"; touch "$FX/rpu-model"
  for f in "$@"; do touch "$FX/$f"; done
  FAKE_DOWN_MS=1500 FAKE_INSTALL_MS=2500 "$NODE" $TESTS/fake-xapi.js $XPORT "$FX" & FPID=$!; wait_fake
}
start_xenman() {
  cd "$W"
  DATA_DIR="$DATA" XENMAN_XU_POLL_MS=300 XENMAN_XU_UP_MS=20000 XENMAN_XU_PBD_WAIT_MS=1200 XENMAN_XU_ENABLE_WAIT_MS=300 XENMAN_XU_UPGRADE_SLOW_MS=2000 \
    XENMAN_XU_SETTLE_MS=0 NEXT_TELEMETRY_DISABLED=1 \
    npx next start -p $PORT >> /var/tmp/rpu-server.log 2>&1 & PID=$!
  for _ in $(seq 40); do curl -sS -o /dev/null "$BASE/login" 2>/dev/null && break; sleep 1; done
  curl -sS -c /var/tmp/rpu-cookie -X POST "$BASE/api/auth/login" $J -d '{"username":"admin","password":"admin"}' >/dev/null; curl -sS -b /var/tmp/rpu-cookie -c /var/tmp/rpu-cookie -X POST "$BASE/api/auth/change-password" $J -d '{"currentPassword":"admin","newPassword":"Cobalt-Test-4242"}' >/dev/null; curl -sS -c /var/tmp/rpu-cookie -X POST "$BASE/api/auth/login" $J -d '{"username":"admin","password":"Cobalt-Test-4242"}' >/dev/null
}
rm -rf "$DATA"; mkdir -p "$DATA"; : > /var/tmp/rpu-server.log
start_fake; start_xenman
trap 'kill $PID $FPID 2>/dev/null' EXIT
A="-b /var/tmp/rpu-cookie"
curl -sS $A -X POST "$BASE/api/hosts" $J -d "{\"action\":\"add\",\"host\":{\"id\":\"pool1\",\"name\":\"Production\",\"address\":\"127.0.0.1\",\"port\":$XPORT,\"username\":\"root\",\"password\":\"secret\",\"useSsl\":false}}" >/dev/null
JB="$BASE/api/xen-updates/jobs"
SECRET='Pa55-w0rd-xyz'
# plan [mode] [extra JSON]: the pre-checks.
plan() { code $A -X POST "$JB" $J -d "{\"type\":\"upgrade\",\"hostId\":\"pool1\",\"mode\":\"${1:-automatic}\",\"method\":\"http\",\"location\":\"repo.example.com/xs9\",\"user\":\"rpu\",\"password\":\"$SECRET\",\"dryRun\":true${2:-}}" >/dev/null; }
has() { field "d.plan.$1.some(x=>x.includes($2))" < $B; }
start() { code $A -X POST "$JB" $J -d "{\"type\":\"upgrade\",\"hostId\":\"pool1\",\"mode\":\"${1:-automatic}\",\"method\":\"http\",\"location\":\"repo.example.com/xs9\",\"user\":\"rpu\",\"password\":\"$SECRET\",\"euaAccepted\":${2:-true},\"mail\":false${3:-}}"; }
job() { curl -sS $A "$JB?id=$ID"; }
# Until the job has ended (or has asked for an answer: attention).
wait_job() { for _ in $(seq 300); do s=$(job | field 'd.job.state+(d.job.attention&&!d.job.attention.confirmedBy?":"+d.job.attention.kind:"")'); case "$s" in running) sleep 0.4;; *) echo "$s"; return;; esac; done; echo timeout; }
answer() { code $A -X POST "$JB" $J -d "{\"action\":\"answer\",\"id\":\"$ID\",\"choice\":\"$1\"}"; }

echo "=== pre-checks, automatic mode ==="
plan
check "coordinator first, then the member" "xs-01 xs-02" "$(field 'd.plan.hosts.map(h=>h.name).join(" ")' < $B)"
check "XenCenter's steps per host" "Enter maintenance mode / Migrate VMs off the host / Install XenServer 9.0.0 / Reconnect storage / Exit maintenance mode" "$(field 'd.plan.hosts[0].steps.map(s=>s.label).join(" / ")' < $B)"
check "  and no VMs moved back" "0" "$(field 'd.plan.hosts.flatMap(h=>h.steps).filter(s=>s.kind==="vms-back").length' < $B)"
check "version before and on the install files" "XenServer 8.4.0 9.0.0" "$(field 'd.plan.hosts[0].from+" "+d.plan.target' < $B)"
check "the EUA to accept" true "$(field 'd.plan.eua.length===1 && d.plan.eua[0].includes("END USER AGREEMENT")' < $B)"
check "nothing in the way" 0 "$(field 'd.plan.blockers.length' < $B)"
check "the password not in the answer" 0 "$(grep -c "$SECRET" $B)"
check "each host asked: testUrl, testSafe2Upgrade, getEUA" "2 2 2" "$(grep -c 'plugin testUrl' "$FX/calls.log") $(grep -c 'plugin testSafe2Upgrade' "$FX/calls.log") $(grep -c 'plugin getEUA' "$FX/calls.log")"
check "  with the URL as XenCenter builds it" true "$(grep -q 'plugin testUrl xs-01 http://\*\*\*@repo.example.com/xs9/' "$FX/calls.log" && echo true)"
check "planning changed nothing" "true true 0" "$(pool 'd.hosts["xs-01"].enabled+" "+d.hosts["xs-02"].enabled+" "+(d.hosts["xs-01"].reboots+d.hosts["xs-02"].reboots)')"
check "start without accepting the EUA: refused" "409 true" "$(start automatic false) $(field 'd.blockers.includes("You must accept the End User Agreement (EUA)")' < $B)"

start_fake rpu-bad-url; plan
check "files not found: XenCenter's text" true "$(has blockers '"xs-01: The specified network location was not found."')"
start_fake rpu-no-key; plan
check "failure without a key" true "$(has blockers '"xs-02: Could not find install files at the specified network location"')"
start_fake rpu-unsafe; plan
check "partition layout" true "$(has blockers '"xs-02: The disk size of the local storage prevents repartitioning."')"
start_fake rpu-eua-fails; plan
check "EUA not readable" true "$(has blockers '"XenMan encountered an issue while trying to fetch the EUA."')"
start_fake rpu-dom0-more; plan
check "more control domain memory: warning" true "$(has warnings '"xs-01: This server might not be able to accommodate all its VMs after the upgrade, due to an increase in Control Domain memory."')"
start_fake ha; plan
check "HA on" true "$(has blockers "\"Pool 'Production' cannot have HA enabled.\"")"
start_fake h2-offline; plan
check "host unreachable" true "$(has blockers '"xs-02: Server is unreachable."')"
start_fake no-tools; plan
check "VM without tools cannot move" true "$(has blockers "\"xs-01: Cannot migrate VM 'web-01', because it doesn't have up-to-date drivers installed.\"")"
start_fake stuck-vm; plan
check "VM on local storage" true "$(has blockers "\"xs-01: The VM 'web-01' uses local storage and cannot be migrated.\"")"
start_fake; plan manual
check "manual mode: no install files asked" "0 Install XenServer" "$(grep -c 'plugin testUrl' "$FX/calls.log") $(field 'd.plan.hosts[0].steps[2].label' < $B)"
check "  nothing to accept" 0 "$(field 'd.plan.eua.length' < $B)"

echo "=== who may ==="
curl -sS $A -X POST "$BASE/api/auth/users" $J -d '{"username":"op2","password":"Maple-Root-2468","role":"operator","pools":["pool1"]}' >/dev/null
curl -sS -c /var/tmp/rpu-cookie2 -X POST "$BASE/api/auth/login" $J -d '{"username":"op2","password":"Maple-Root-2468"}' >/dev/null
check "operator may not plan" 403 "$(code -b /var/tmp/rpu-cookie2 -X POST "$JB" $J -d '{"type":"upgrade","hostId":"pool1","mode":"manual","dryRun":true}')"

echo "=== automatic upgrade ==="
start_fake
check "started" 200 "$(start)"
ID=$(field 'd.job.id' < $B)
check "the password not in the job's file" 0 "$(grep -rc "$SECRET" "$DATA/xen-update-jobs" | awk -F: '{s+=$2} END {print s}')"
check "  nor in the audit log" 0 "$(grep -rc "$SECRET" "$DATA" | awk -F: '{s+=$2} END {print s}')"
check "completed" done "$(wait_job)"
check "both hosts on 9.0.0" "9.0.0 9.0.0" "$(pool 'd.versions["xs-01"]+" "+d.versions["xs-02"]')"
check "the coordinator first: prepared, restarted" true "$(grep -E '^(plugin main|reboot )' "$FX/calls.log" | head -4 | tr '\n' '|' | grep -q '^plugin main xs-01.*|reboot xs-01|plugin main xs-02.*|reboot xs-02|$' && echo true)"
check "each host back in service" "true true" "$(pool 'd.hosts["xs-01"].enabled+" "+d.hosts["xs-02"].enabled')"
check "VMs not moved back: both on xs-01 now" "xs-01 xs-01" "$(pool 'd.vms["web-01"]+" "+d.vms["db-01"]')"
check "the job knows from and to" "XenServer 8.4.0>XenServer 9.0.0 XenServer 8.4.0>XenServer 9.0.0" "$(job | field 'Object.values(d.job.upgrade.hosts).map(h=>h.from+">"+h.to).join(" ")')"
check "the URL kept without the password" "http://rpu@repo.example.com/xs9/" "$(job | field 'd.job.upgrade.url')"
check "audited as an upgrade" true "$(grep -rqs 'xen_upgrade_started' "$DATA" && echo true)"

echo "=== a member comes back unchanged ==="
start_fake rpu-same-version-h2
check "started" 200 "$(start)"; ID=$(field 'd.job.id' < $B)
check "failed" failed "$(wait_job)"
check "  as XenCenter says it" "Upgrade failed on xs-02: rebooted with the same version." "$(job | field 'd.job.error')"
check "  the coordinator upgraded, xs-02 not" "9.0.0 8.4.0" "$(pool 'd.versions["xs-01"]+" "+d.versions["xs-02"]')"
check "  xs-02 back in service all the same" true "$(pool 'd.hosts["xs-02"].enabled')"
# The pool is now half upgraded: only xs-02 is left (Pool.HostsToUpgrade).
plan
check "a half upgraded pool: only the rest" "xs-02" "$(field 'd.plan.hosts.map(h=>h.name).join(" ")' < $B)"

echo "=== the coordinator comes back unchanged ==="
start_fake rpu-same-version
check "started" 200 "$(start)"; ID=$(field 'd.job.id' < $B)
check "failed" failed "$(wait_job)"
check "  Rebooted with the same version" true "$(job | field 'd.job.error.includes("Rebooted with the same version")')"
check "  the member untouched" "0 8.4.0" "$(pool 'd.hosts["xs-02"].reboots+" "+d.versions["xs-02"]')"

echo "=== preparing the host fails ==="
start_fake rpu-main-fails
check "started" 200 "$(start)"; ID=$(field 'd.job.id' < $B)
check "failed, with the plugin's answer" "failed true" "$(wait_job) $(job | field 'd.job.error.includes("Failed to set up the installer")')"
check "  nothing restarted" 0 "$(pool 'd.hosts["xs-01"].reboots')"

echo "=== manual mode ==="
start_fake rpu-manual rpu-same-once
check "started" 200 "$(start manual)"; ID=$(field 'd.job.id' < $B)
check "waits for the administrator: install" running:install "$(wait_job)"
check "  nothing restarted yet" 0 "$(pool 'd.hosts["xs-01"].reboots')"
check "  XenCenter's instructions" true "$(job | field 'd.job.attention.reason.startsWith("To install the XenServer upgrade on xs-01")')"
check "restart" 200 "$(answer restart)"
check "came back unchanged: asks again" running:same-version "$(wait_job)"
check "  as XenCenter says it" true "$(job | field 'd.job.attention.reason.includes("has rebooted with the same version. Check the boot order")')"
check "restart again" 200 "$(answer restart)"
check "next host: install" running:install "$(wait_job)"
check "  xs-01 upgraded" 9.0.0 "$(pool 'd.versions["xs-01"]')"
check "skip xs-02" 200 "$(answer skip)"
check "completed" done "$(wait_job)"
check "  xs-02 skipped, unchanged, in service" "true 8.4.0 true" "$(job | field 'd.job.upgrade.hosts["OpaqueRef:host-2"].skipped') $(pool 'd.versions["xs-02"]+" "+d.hosts["xs-02"].enabled')"
check "an answer when none is asked: refused" 409 "$(answer restart)"

echo "=== skipping the coordinator ==="
start_fake rpu-manual
check "started" 200 "$(start manual)"; ID=$(field 'd.job.id' < $B)
check "asks" running:install "$(wait_job)"
answer skip >/dev/null
check "ends as XenCenter does" "failed true" "$(wait_job) $(job | field 'd.job.error.includes("Coordinator needs to be upgraded first")')"

echo "=== stop while a host installs ==="
start_fake rpu-slow
check "started" 200 "$(start)"; ID=$(field 'd.job.id' < $B)
for _ in $(seq 100); do [ "$(job | field 'd.job.steps.find(s=>s.kind==="upgrade").state')" = running ] && break; sleep 0.2; done
sleep 1.5
check "stop asked" 200 "$(code $A -X POST "$JB" $J -d "{\"action\":\"stop\",\"id\":\"$ID\"}")"
check "stopped" stopped "$(wait_job)"
check "  xs-02 not touched" 0 "$(pool 'd.hosts["xs-02"].reboots')"

echo "=== supplemental pack: the file ==="
start_fake rpu-supp
ISO=/var/tmp/rpu-pack.iso
head -c 98304 /dev/urandom > $ISO; printf CD001 | dd of=$ISO bs=1 seek=32769 conv=notrunc 2>/dev/null
head -c 98304 /dev/urandom > /var/tmp/rpu-notiso.iso
upload() { code ${3:-$A} -X POST "$BASE/api/xen-updates/supp-pack?hostId=pool1&name=$1" -H 'Content-Type: application/octet-stream' --data-binary @$2; }
packs() { ls "$DATA/supp-packs" 2>/dev/null | grep -c '\.iso$'; }
check "not an .iso: XenCenter's text" "400 true" "$(upload driver.zip $ISO) $(field 'd.error==="The selected file does not have a valid extension. The valid extension is *.iso."' < $B)"
check "not an ISO inside: XenCenter's text" "400 true" "$(upload driver.iso /var/tmp/rpu-notiso.iso) $(field 'd.error==="The selected ISO file is corrupt or contains invalid data."' < $B)"
check "  nothing kept of either" 0 "$(packs)"
check "operator may not upload" 403 "$(upload driver.iso $ISO -b/var/tmp/rpu-cookie2)"
check "uploaded" "200 nvidia-driver.iso 98304" "$(upload '..%2F..%2Fnvidia-driver.iso' $ISO) $(field 'd.pack.name+" "+d.pack.size' < $B)"
PACK=$(field 'd.pack.id' < $B)
check "  kept on the appliance, not readable by others" "1 600" "$(packs) $(stat -c %a "$DATA/supp-packs/$PACK.iso")"
check "  audited" true "$(grep -rqs 'xen_upgrade_supp_pack_uploaded' "$DATA" && echo true)"
plan automatic ",\"suppPack\":\"$PACK\""
check "plan: the pack after each host's upgrade" "Exit maintenance mode>Install update 'nvidia-driver.iso' Exit maintenance mode>Install update 'nvidia-driver.iso'" "$(field 'd.plan.hosts.map(h=>h.steps.slice(-2).map(s=>s.label).join(">")).join(" ")' < $B)"
check "  nothing in the way" 0 "$(field 'd.plan.blockers.length' < $B)"
plan automatic ',"suppPack":"0123456789abcdef0123456789abcdef"'
check "a pack XenMan does not have: blocker" true "$(has blockers '"The supplemental pack is no longer available. Select the file again."')"
check "discarded when the wizard closes" "200 0" "$(code $A -X DELETE "$BASE/api/xen-updates/supp-pack?id=$PACK") $(packs)"

# supp_run <flags...>: a fresh pool and pack, the upgrade started with the pack.
supp_run() {
  start_fake rpu-supp "$@"
  upload nvidia-driver.iso $ISO >/dev/null; PACK=$(field 'd.pack.id' < $B)
  start automatic true ",\"suppPack\":\"$PACK\"" >/dev/null; ID=$(field 'd.job.id' < $B)
}
steps() { job | field 'd.job.steps.map(s=>(s.hostName||"pool")+":"+s.label+"="+s.state).join(" | ")'; }
supp() { pool "JSON.stringify(d.supp.$1)"; }

echo "=== supplemental pack: restart host ==="
supp_run
check "completed" done "$(wait_job)"
check "uploaded once, to the shared SR, as XenCenter names the disk" "1 1" "$(grep -c '^VDI.create nvidia-driver.iso on Shared storage size=98304 supp_pack_iso=true' "$FX/calls.log") $(grep -c '^PUT /import_raw_vdi task=known vdi=nvidia-driver.iso bytes=98304 length=98304' "$FX/calls.log")"
check "  introduced once" 1 "$(grep -c '^pool_update.introduce nvidia-driver.iso bytes=98304' "$FX/calls.log")"
check "pre-checked and installed on each host once it runs 9.0.0" "2 2" "$(grep -c '^pool_update.precheck xs-0[12] on 9.0.0' "$FX/calls.log") $(grep -c '^pool_update.apply xs-0[12] on 9.0.0' "$FX/calls.log")"
check "  installed with the host emptied and disabled" 2 "$(grep -c '^pool_update.apply xs-0[12] on 9.0.0 enabled=false vms=0' "$FX/calls.log")"
check "  each host restarted after it" true "$(steps | grep -q 'xs-01:Install update .nvidia-driver.iso.=done | xs-01:Restart host=done | xs-02:Enter maintenance mode' && steps | grep -q 'xs-02:Install update .nvidia-driver.iso.=done | xs-02:Restart host=done' && echo true)"
check "  restarted: upgrade, pack" "2 2" "$(pool 'd.hosts["xs-01"].reboots+" "+d.hosts["xs-02"].reboots')"
check "both on 9.0.0 with the pack, back in service" '9.0.0 9.0.0 {"xs-01":1,"xs-02":1} true true' "$(pool 'd.versions["xs-01"]+" "+d.versions["xs-02"]') $(supp applied) $(pool 'd.hosts["xs-01"].enabled+" "+d.hosts["xs-02"].enabled')"
check "the update cleaned from the pool after the last host, kept as installed" '["nvidia-driver (cleaned)"] 0' "$(supp updates) $(grep -c '^pool_update.destroy' "$FX/calls.log")"
check "the file removed from the appliance" 0 "$(packs)"
check "audited with the pack" true "$(grep -rs 'xen_upgrade_started' "$DATA" | grep -q 'nvidia-driver.iso' && echo true)"

echo "=== supplemental pack: live patch, toolstack, VMs ==="
supp_run rpu-supp-livepatch
check "completed" done "$(wait_job)"
check "live patch: no restart" "2 1 1" "$(steps | grep -o 'Restart host=skipped' | wc -l) $(pool 'd.hosts["xs-01"].reboots+" "+d.hosts["xs-02"].reboots')"
check "  installed without emptying the host" 1 "$(grep -c '^pool_update.apply xs-01 on 9.0.0 enabled=true' "$FX/calls.log")"
supp_run rpu-supp-xapi
check "completed" done "$(wait_job)"
check "restartXAPI: the toolstack restarted on each host" "2 2" "$(grep -c '^restart_agent xs-0[12]' "$FX/calls.log") $(steps | grep -o 'Restart toolstack=done' | wc -l)"
check "  no host restart for it" "1 1" "$(pool 'd.hosts["xs-01"].reboots+" "+d.hosts["xs-02"].reboots')"
supp_run rpu-half rpu-supp-vms
check "a half upgraded pool: completed" done "$(wait_job)"
check "  the upgraded coordinator: only the pack" "xs-01:Install update 'nvidia-driver.iso'=done | xs-01:Reboot 1 VM=done | xs-02:Enter maintenance mode=done" "$(steps | cut -d'|' -f1-3 | sed 's/ *$//')"
check "  its HVM VM rebooted, the PV one not" "1 0" "$(grep -c '^VM.clean_reboot web-01' "$FX/calls.log") $(grep -c '^VM.clean_reboot db-01' "$FX/calls.log")"
check "  the coordinator not restarted, xs-02 upgraded with the pack" '0 9.0.0 {"xs-01":1,"xs-02":1}' "$(pool 'd.hosts["xs-01"].reboots+" "+d.versions["xs-02"]') $(supp applied)"

echo "=== supplemental pack: problems ==="
supp_run rpu-supp-conflict
check "pre-check fails: XenCenter's text" "failed true" "$(wait_job) $(job | field 'd.job.error.includes("xs-01: Conflicting update(s) are present: nvidia-driver-old")')"
check "  the file removed all the same" 0 "$(packs)"
supp_run rpu-supp-space
check "no space on the host: XenCenter's text" "failed true" "$(wait_job) $(job | field 'd.job.error.includes("There is not enough space on '"'"'xs-01'"'"' to install update '"'"'nvidia-driver'"'"'.")')"
supp_run rpu-supp-full
check "no SR with room: XenCenter's text" "failed true" "$(wait_job) $(job | field 'd.job.error.includes("Could not locate an appropriate SR to upload the update")')"
check "  no disk made" 0 "$(grep -c '^VDI.create' "$FX/calls.log")"
supp_run rpu-supp-exists
check "the update on the pool already: taken as it is" done "$(wait_job)"
check "  the uploaded disk removed" '1 []' "$(grep -c '^VDI.destroy nvidia-driver.iso' "$FX/calls.log") $(supp vdis)"
supp_run rpu-same-version-h2
check "a member back unchanged: no pack for it" failed "$(wait_job)"
check "  skipped, the pack only on xs-01" "true {\"xs-01\":1}" "$(steps | grep -q "xs-02:Install update 'nvidia-driver.iso'=skipped" && echo true) $(supp applied)"
check "  still cleaned from the pool" '["nvidia-driver (cleaned)"]' "$(supp updates)"

echo
echo "$pass passed, $fail failed"
[ $fail -eq 0 ]
