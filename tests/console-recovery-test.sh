#!/bin/bash
. "$(dirname "${BASH_SOURCE[0]}")/env.sh"
# The appliance console's password recovery (appliance/reset-admin.js reset)
# locks out every earlier sign-in for good: they do not come back once the
# owner sets a new password through the link (GHSA-2q67-34h4-8p3c). Against
# server.js in the appliance layout, as the console WebSocket checks there too.
export no_proxy='127.0.0.1,localhost' NO_PROXY='127.0.0.1,localhost'
SRC=$BUILD
APP=/var/tmp/cr-app; D=/var/tmp/cr-data
PORT=3191; B="http://127.0.0.1:$PORT"; J='-H Content-Type:application/json'; NODE=$NODE_BIN
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; pass=$((pass+1)); else echo "  FAIL  $1 (expected '$2', got '$3')"; fail=$((fail+1)); fi; }
rm -rf $APP $D; mkdir -p $APP $D
cp -r $SRC/.next/standalone/. $APP/; cp -r $SRC/.next/static $APP/.next/static; cp -r $SRC/public $APP/public
mv $APP/server.js $APP/standalone-server.js
cp $REPO/server.js $REPO/vnc-proxy.js $APP/
mkdir -p $APP/node_modules; cp -r $SRC/node_modules/ws $APP/node_modules/ws
cd $APP
PORT=$PORT HTTPS_PORT=0 DATA_DIR=$D NODE_ENV=production $NODE server.js > /var/tmp/cr-server.log 2>&1 & P=$!
trap 'kill $P 2>/dev/null' EXIT
for _ in $(seq 60); do curl -s -o /dev/null $B/login && break; sleep 0.5; done
me() { curl -s -o /dev/null -w '%{http_code}' -b "$1" $B/api/auth/me; }

# The administrator with a password of its own, and a session someone kept.
curl -s -c /var/tmp/cr-a -X POST $B/api/auth/login $J -d '{"username":"admin","password":"admin"}' >/dev/null
curl -s -b /var/tmp/cr-a -c /var/tmp/cr-a -X POST $B/api/auth/change-password $J -d '{"currentPassword":"admin","newPassword":"Cobalt-Test-4242"}' >/dev/null
curl -s -c /var/tmp/cr-old -X POST $B/api/auth/login $J -d '{"username":"admin","password":"Cobalt-Test-4242"}' >/dev/null

echo "=== console recovery ==="
check "the kept session works before" 200 "$(me /var/tmp/cr-old)"
TOKEN=$(DATA_DIR=$D $NODE $REPO/appliance/reset-admin.js reset admin)
check "reset-admin issues a link" true "$([ ${#TOKEN} -ge 20 ] && echo true)"
check "  the account's sign-ins are gone from sessions.json" 0 "$($NODE -pe "JSON.parse(require('fs').readFileSync('$D/sessions.json','utf8')).filter(s=>s.user==='admin').length")"
check "  the kept session is refused meanwhile" 401 "$(me /var/tmp/cr-old)"
check "the owner sets a new password through the link" 200 "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/api/auth/invite $J -d "{\"token\":\"$TOKEN\",\"password\":\"Nordic-Pine-7310\"}")"
check "  the kept session stays refused" 401 "$(me /var/tmp/cr-old)"
curl -s -c /var/tmp/cr-new -X POST $B/api/auth/login $J -d '{"username":"admin","password":"Nordic-Pine-7310"}' >/dev/null
check "  a new sign-in with the new password works" 200 "$(me /var/tmp/cr-new)"

echo "=== accepting the link ends earlier sign-ins on its own ==="
# As an appliance whose console script still leaves the sessions in place:
# they are put back after the reset, and accepting the link ends them.
cp $D/sessions.json /var/tmp/cr-sessions-before.json
TOKEN=$(DATA_DIR=$D $NODE $REPO/appliance/reset-admin.js reset admin)
cp /var/tmp/cr-sessions-before.json $D/sessions.json
check "the session is back in sessions.json" true "$($NODE -pe "JSON.parse(require('fs').readFileSync('$D/sessions.json','utf8')).some(s=>s.user==='admin')")"
check "the owner sets a new password" 200 "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/api/auth/invite $J -d "{\"token\":\"$TOKEN\",\"password\":\"Harbor-Lime-5528\"}")"
check "  the earlier session is refused" 401 "$(me /var/tmp/cr-new)"
check "  audited with the sign-ins it ended" true "$($NODE -e 'const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse); console.log(/earlier sign-in\(s\) ended/.test(l.filter(x=>x.action==="invite_accepted").pop().detail))' $D/audit.jsonl)"

echo; echo "$pass passed, $fail failed"; exit $fail
