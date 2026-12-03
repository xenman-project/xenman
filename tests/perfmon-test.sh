#!/bin/bash
. "$(dirname "${BASH_SOURCE[0]}")/env.sh"
# Performance alerts (lib/xen-perfmon.ts): other_config "perfmon" written as
# XenCenter writes it (PerfmonDefinition.cs) -- units, order, the control
# domain's alert on its VM, alerts of other kinds kept -- the host plugin
# perfmon refresh (start on ERROR_111), the pool's alert e-mail
# (PerfmonOptionsDefinitionAction.cs) and the roles, against the fake pool
# (perfmon-model).
set -u
export no_proxy='127.0.0.1,localhost' NO_PROXY='127.0.0.1,localhost'
W=$BUILD
DATA=/var/tmp/xpm-data; FX=/var/tmp/xpm-fake
PORT=3164; XPORT=4464
B="http://127.0.0.1:$PORT"; J='-H Content-Type:application/json'; NODE=$NODE_BIN
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; pass=$((pass+1)); else echo "  FAIL  $1 (expected '$2', got '$3')"; fail=$((fail+1)); fi; }
BODY=/var/tmp/xpm-body.json
field() { "$NODE" -pe "const d=JSON.parse(require('fs').readFileSync(0)); $1" 2>/dev/null; }
code() { curl -sS -o $BODY -w "%{http_code}" "$@"; }

rm -rf "$DATA" "$FX"; mkdir -p "$DATA" "$FX"; echo normal > "$FX/mode"; touch "$FX/perfmon-model" "$FX/task-list"
"$NODE" $TESTS/fake-xapi.js $XPORT "$FX" >> /var/tmp/xpm-fake.log 2>&1 & FPID=$!
cd "$W"
DATA_DIR="$DATA" NEXT_TELEMETRY_DISABLED=1 npx next start -p $PORT >> /var/tmp/xpm-server.log 2>&1 & PID=$!
cd /
trap 'kill $PID $FPID 2>/dev/null; pkill -f "next start -p $PORT"' EXIT
for _ in $(seq 60); do curl -s -o /dev/null "$B/login" && break; sleep 0.5; done

C=/var/tmp/xpm-cookie; A="-b $C"
curl -s -c $C -X POST $B/api/auth/login $J -d '{"username":"admin","password":"admin"}' >/dev/null
curl -s -b $C -c $C -X POST $B/api/auth/change-password $J -d '{"currentPassword":"admin","newPassword":"Cobalt-Test-4242"}' >/dev/null
curl -s -c $C -X POST $B/api/auth/login $J -d '{"username":"admin","password":"Cobalt-Test-4242"}' >/dev/null
code $A -X POST $B/api/hosts $J -d "{\"action\":\"add\",\"host\":{\"id\":\"pool1\",\"name\":\"Production\",\"address\":\"127.0.0.1\",\"port\":$XPORT,\"username\":\"root\",\"password\":\"secret\",\"useSsl\":false}}" >/dev/null
code $A -X POST $B/api/xen $J -d '{"action":"connect","hostId":"pool1"}' >/dev/null
S=$(field d.sessionRef < $BODY)
for u in op1:operator vw1:viewer; do
  curl -s $A -X POST $B/api/auth/users $J -d "{\"username\":\"${u%%:*}\",\"password\":\"Maple-Root-2468\",\"role\":\"${u##*:}\",\"pools\":[\"pool1\"]}" >/dev/null
  curl -s $A -X PUT $B/api/auth/users/${u%%:*} $J -d '{"pools":["pool1"]}' >/dev/null
done
CO=/var/tmp/xpm-cookie-op; CV=/var/tmp/xpm-cookie-vw
curl -s -c $CO -X POST $B/api/auth/login $J -d '{"username":"op1","password":"Maple-Root-2468"}' >/dev/null
curl -s -c $CV -X POST $B/api/auth/login $J -d '{"username":"vw1","password":"Maple-Root-2468"}' >/dev/null
code -b $CO -X POST $B/api/xen $J -d '{"action":"connect","hostId":"pool1"}' >/dev/null; SO=$(field d.sessionRef < $BODY)
code -b $CV -X POST $B/api/xen $J -d '{"action":"connect","hostId":"pool1"}' >/dev/null; SV=$(field d.sessionRef < $BODY)
x() { code ${3:-$A} -X POST $B/api/xen $J -d "{\"action\":\"$1\",\"sessionRef\":\"${4:-$S}\"${2:+,$2}}"; }
L="$FX/calls.log"
H1=OpaqueRef:host-1; H2=OpaqueRef:host-2; VM1=OpaqueRef:vm-1; SR=OpaqueRef:sr-nfs
# XAPI straight at the fake, for what another client would have written.
xapi() { curl -s -X POST "http://127.0.0.1:$XPORT/jsonrpc" $J -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":[\"OpaqueRef:session-1\"$2]}" >/dev/null; }
oc() { curl -s -X POST "http://127.0.0.1:$XPORT/jsonrpc" $J -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1.get_other_config\",\"params\":[\"OpaqueRef:session-1\",\"$2\"]}" | "$NODE" -pe "JSON.parse(require('fs').readFileSync(0)).result['$3'] ?? 'none'"; }
alert() { field "const a=d.alerts.find(a=>a.id===\"$1\"); a.enabled+\" \"+a.level+\" \"+a.minutes" < $BODY; }

echo "=== reading ==="
check "a host's alerts, read by a viewer" 200 "$(x perfmon_get "\"kind\":\"host\",\"ref\":\"$H1\"" "-b $CV" "$SV")"
check "  a host's kinds, as XenCenter's page" "cpu network memory dom0_memory" "$(field 'd.alerts.map(a=>a.id).join(" ")' < $BODY)"
check "  none set: off, XenCenter's defaults" "false 50 1 60" "$(alert cpu) $(field d.intervalMinutes < $BODY)"
x perfmon_get "\"kind\":\"vm\",\"ref\":\"$VM1\"" >/dev/null
check "a VM's kinds" "cpu network disk" "$(field 'd.alerts.map(a=>a.id).join(" ")' < $BODY)"
x perfmon_get "\"kind\":\"sr\",\"ref\":\"$SR\"" >/dev/null
check "an SR's kind: throughput only, as XenCenter shows it" "sr_throughput" "$(field 'd.alerts.map(a=>a.id).join(" ")' < $BODY)"

echo "=== a host's alerts ==="
: > "$L"
HOSTSET='"kind":"host","ref":"'$H1'","name":"xs-01","intervalMinutes":30,"alerts":[{"id":"cpu","enabled":true,"level":80,"minutes":5},{"id":"network","enabled":false,"level":100,"minutes":1},{"id":"memory","enabled":true,"level":2000,"minutes":2},{"id":"dom0_memory","enabled":true,"level":90,"minutes":1}]'
check "saved by an administrator" 200 "$(x perfmon_set "$HOSTSET")"
check "  the XML as XenCenter writes it: fraction, KiB, seconds" \
  '<config><variable><name value="cpu_usage" /><alarm_trigger_level value="0.8" /><alarm_trigger_period value="300" /><alarm_auto_inhibit_period value="1800" /></variable><variable><name value="memory_free_kib" /><alarm_trigger_level value="2048000" /><alarm_trigger_period value="120" /><alarm_auto_inhibit_period value="1800" /></variable></config>' \
  "$(oc host $H1 perfmon)"
check "  the control domain's on its VM" \
  '<config><variable><name value="mem_usage" /><alarm_trigger_level value="0.9" /><alarm_trigger_period value="60" /><alarm_auto_inhibit_period value="1800" /></variable></config>' \
  "$(oc VM OpaqueRef:dom0-1 perfmon)"
check "  written once" 1 "$(grep -c "^host.add_to_other_config $H1 perfmon=" "$L")"
check "  perfmon told to re-read on the host" 1 "$(grep -c "^perfmon refresh on $H1" "$L")"
x perfmon_get "\"kind\":\"host\",\"ref\":\"$H1\"" >/dev/null
check "  read back in the interface's units" "true 80 5|true 2000 2|true 90 1|false 100 1|30" "$(alert cpu)|$(alert memory)|$(alert dom0_memory)|$(alert network)|$(field d.intervalMinutes < $BODY)"
check "  audited" 1 "$(grep '"action":"perfmon_set"' "$DATA/audit.jsonl" | grep -c 'alerts of host')"
check "  in Recent Tasks" true "$(x tasks_list >/dev/null; field 'd.tasks.some(t=>t.operation==="Change alerts"&&t.state==="done")' < $BODY)"

echo "=== alerts of other kinds are kept ==="
xapi host.remove_from_other_config ",\"$H2\",\"perfmon\""
xapi host.add_to_other_config ",\"$H2\",\"perfmon\",\"<config><variable><name value=\\\"log_fs_usage\\\" /><alarm_trigger_level value=\\\"0.9\\\" /></variable></config>\""
x perfmon_set '"kind":"host","ref":"'$H2'","intervalMinutes":60,"alerts":[{"id":"cpu","enabled":true,"level":95,"minutes":1}]' >/dev/null
check "  log_fs_usage stays, the CPU alert is added" "true true" "$(oc host $H2 perfmon | "$NODE" -pe 'const s=require("fs").readFileSync(0,"utf8"); s.includes("log_fs_usage")+" "+s.includes("cpu_usage")')"
x perfmon_set '"kind":"host","ref":"'$H2'","intervalMinutes":60,"alerts":[]' >/dev/null
check "  all off: only the other kind is left" "true false" "$(oc host $H2 perfmon | "$NODE" -pe 'const s=require("fs").readFileSync(0,"utf8"); s.includes("log_fs_usage")+" "+s.includes("cpu_usage")')"

echo "=== everything off ==="
x perfmon_set '"kind":"host","ref":"'$H1'","intervalMinutes":60,"alerts":[]' >/dev/null
check "  the key removed, also on the control domain" "none none" "$(oc host $H1 perfmon) $(oc VM OpaqueRef:dom0-1 perfmon)"

echo "=== a VM, an SR ==="
: > "$L"
check "an operator sets a VM's alerts" 200 "$(x perfmon_set "\"kind\":\"vm\",\"ref\":\"$VM1\",\"intervalMinutes\":60,\"alerts\":[{\"id\":\"disk\",\"enabled\":true,\"level\":1000,\"minutes\":3}]" "-b $CO" "$SO")"
check "  disk in B/s" '<config><variable><name value="disk_usage" /><alarm_trigger_level value="1024000" /><alarm_trigger_period value="180" /><alarm_auto_inhibit_period value="3600" /></variable></config>' "$(oc VM $VM1 perfmon)"
check "  refreshed on the host it runs on" 1 "$(grep -c "^perfmon refresh on $H1" "$L")"
check "an operator may not set a host's" 403 "$(x perfmon_set "\"kind\":\"host\",\"ref\":\"$H1\",\"intervalMinutes\":60,\"alerts\":[]" "-b $CO" "$SO")"
check "a viewer may not set a VM's" 403 "$(x perfmon_set "\"kind\":\"vm\",\"ref\":\"$VM1\",\"intervalMinutes\":60,\"alerts\":[]" "-b $CV" "$SV")"
: > "$L"
x perfmon_set "\"kind\":\"sr\",\"ref\":\"$SR\",\"intervalMinutes\":60,\"alerts\":[{\"id\":\"sr_throughput\",\"enabled\":true,\"level\":2048,\"minutes\":1}]" >/dev/null
check "an SR's throughput in MiB/s" '<config><variable><name value="sr_io_throughput_total_per_host" /><alarm_trigger_level value="2" /><alarm_trigger_period value="60" /><alarm_auto_inhibit_period value="3600" /></variable></config>' "$(oc SR $SR perfmon)"
check "  refreshed on both hosts it is attached to" 2 "$(grep -c "^perfmon refresh on" "$L")"

echo "=== XML from elsewhere ==="
xapi VM.add_to_other_config ",\"OpaqueRef:vm-2\",\"perfmon\",\"<config>\\n <variable>\\n  <name value=\\\"cpu_usage\\\"/>\\n  <alarm_trigger_level value=\\\"0.75\\\"/>\\n  <alarm_trigger_period value=\\\"120\\\"/>\\n </variable>\\n</config>\""
x perfmon_get '"kind":"vm","ref":"OpaqueRef:vm-2"' >/dev/null
check "  read with other spacing, the interval left at its default" "true 75 2 60" "$(alert cpu) $(field d.intervalMinutes < $BODY)"

echo "=== refused ==="
check "CPU above 100 %" 400 "$(x perfmon_set "\"kind\":\"vm\",\"ref\":\"$VM1\",\"intervalMinutes\":60,\"alerts\":[{\"id\":\"cpu\",\"enabled\":true,\"level\":150,\"minutes\":1}]")"
check "a duration of 0 minutes" 400 "$(x perfmon_set "\"kind\":\"vm\",\"ref\":\"$VM1\",\"intervalMinutes\":60,\"alerts\":[{\"id\":\"cpu\",\"enabled\":true,\"level\":50,\"minutes\":0}]")"
check "an interval under 5 minutes" 400 "$(x perfmon_set "\"kind\":\"vm\",\"ref\":\"$VM1\",\"intervalMinutes\":2,\"alerts\":[]")"
check "no object type" 400 "$(x perfmon_set "\"ref\":\"$VM1\",\"intervalMinutes\":60,\"alerts\":[]")"

echo "=== perfmon not running, or failing ==="
touch "$FX/perfmon-not-running"; : > "$L"
check "saved all the same" 200 "$(x perfmon_set "\"kind\":\"host\",\"ref\":\"$H1\",\"intervalMinutes\":60,\"alerts\":[{\"id\":\"cpu\",\"enabled\":true,\"level\":60,\"minutes\":1}]")"
check "  ERROR_111: refresh, start, refresh (as XenCenter)" "refresh start refresh" "$(grep '^perfmon ' "$L" | awk '{print $2}' | paste -sd' ')"
rm -f "$FX/perfmon-not-running"; touch "$FX/perfmon-refresh-fails"; : > "$L"
check "another failure: saved, not started" "200 0" "$(x perfmon_set "\"kind\":\"host\",\"ref\":\"$H1\",\"intervalMinutes\":60,\"alerts\":[]") $(grep -c '^perfmon start' "$L")"
rm -f "$FX/perfmon-refresh-fails"

echo "=== the pool's alert e-mail ==="
check "off at first, read by a viewer" "200 false" "$(x alert_mail_get '' "-b $CV" "$SV") $(field d.enabled < $BODY)"
check "set by an administrator" 200 "$(x alert_mail_set '"mail":{"enabled":true,"to":"ops@example.org","server":"smtp.example.org","port":587,"language":"ja-JP"}')"
check "  the pool's keys, as XenCenter's" "ops@example.org|smtp.example.org:587|ja-JP" "$(oc pool OpaqueRef:pool mail-destination)|$(oc pool OpaqueRef:pool ssmtp-mailhub)|$(oc pool OpaqueRef:pool mail-language)"
x alert_mail_get >/dev/null
check "  read back" "true ops@example.org smtp.example.org 587 ja-JP" "$(field '[d.enabled,d.to,d.server,d.port,d.language].join(" ")' < $BODY)"
check "  audited" 1 "$(grep -c '"action":"alert_mail_set"' "$DATA/audit.jsonl")"
check "an operator may not" 403 "$(x alert_mail_set '"mail":{"enabled":false}' "-b $CO" "$SO")"
check "an invalid address" 400 "$(x alert_mail_set '"mail":{"enabled":true,"to":"nobody","server":"smtp.example.org","port":25,"language":"en-US"}')"
check "an unknown language" 400 "$(x alert_mail_set '"mail":{"enabled":true,"to":"a@example.org","server":"smtp.example.org","port":25,"language":"de-DE"}')"
x alert_mail_set '"mail":{"enabled":false}' >/dev/null
check "switched off: the keys removed" "none none none" "$(oc pool OpaqueRef:pool mail-destination) $(oc pool OpaqueRef:pool ssmtp-mailhub) $(oc pool OpaqueRef:pool mail-language)"

echo; echo "$pass passed, $fail failed"
exit $fail
