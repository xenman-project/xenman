#!/bin/bash
. "$(dirname "${BASH_SOURCE[0]}")/env.sh"
# What a client without a sign-in can send, against server.js in the appliance
# layout: upgrade requests that are no URL (server.js), entries in the audit log
# (lib/audit-budget.ts), and the first start's account when users.json is there
# but cannot be read (lib/auth.ts).
set -u
export no_proxy='*' NO_PROXY='*'
SRC=$BUILD
APP=/var/tmp/pr-app; D=/var/tmp/pr-data; LOG=/var/tmp/pr-server.log
PORT=3155; B="http://127.0.0.1:$PORT"; J='-H Content-Type:application/json'; NODE=$NODE_BIN
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; pass=$((pass+1)); else echo "  FAIL  $1 (expected '$2', got '$3')"; fail=$((fail+1)); fi; }
rm -rf $APP $D; mkdir -p $APP $D; : > $LOG
cp -r $SRC/.next/standalone/. $APP/; cp -r $SRC/.next/static $APP/.next/static; cp -r $SRC/public $APP/public
mv $APP/server.js $APP/standalone-server.js
cp $REPO/server.js $REPO/vnc-proxy.js $APP/
mkdir -p $APP/node_modules; cp -r $SRC/node_modules/ws $APP/node_modules/ws
P=
stop() { [ -n "$P" ] && { kill $P 2>/dev/null; wait $P 2>/dev/null; }; P=; }
launch() { stop; cd $APP; env PORT=$PORT HTTPS_PORT=0 HOSTNAME=0.0.0.0 DATA_DIR=$D NODE_ENV=production "$@" $NODE server.js >> $LOG 2>&1 & P=$!; cd /; }
ready() { for _ in $(seq 60); do curl -s -m 2 -o /dev/null $B/login && break; sleep 0.5; done; }
server() { launch "$@"; ready; }
trap stop EXIT

BODY=/var/tmp/pr-body; A=/var/tmp/pr-a; X=/var/tmp/pr-x; PW=Cobalt-Test-4242
field() { "$NODE" -pe "const d=JSON.parse(require('fs').readFileSync(0)); $1" 2>/dev/null; }
req() { curl -s -m 5 -o $BODY -w '%{http_code}' -b $1 -c $1 -X $2 $B$3 $J -d "$4" "${@:5}"; }
login() { rm -f $1; req $1 POST /api/auth/login "{\"username\":\"$2\",\"password\":\"$3\"}" "${@:4}"; }
audit() { $NODE -e 'const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse); console.log(eval(process.argv[2]))' $D/audit.jsonl "$1"; }
# upgrade <target> <n> [cookie]: n upgrade requests; prints the first line of each answer that also closed
cat > /var/tmp/pr-upgrade.js <<'JS'
const net = require("net"), [port, target, n, cookie] = process.argv.slice(2);
const one = () => new Promise((ok) => {
  let got = ""; const s = net.connect(port, "127.0.0.1");
  const t = setTimeout(() => { s.destroy(); ok("left open"); }, 2000);
  s.on("error", () => {}); s.on("data", (d) => (got += d));
  s.on("close", () => { clearTimeout(t); ok(got.split("\r\n")[0] || "closed"); });
  s.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${cookie ? `Cookie: xenman-auth=${cookie}\r\n` : ""}\r\n`);
});
(async () => { const all = []; for (let i = 0; i < n; i++) all.push(await one()); console.log([...new Set(all)].join("|")); process.exit(0); })();
JS
upgrade() { $NODE /var/tmp/pr-upgrade.js $PORT "$@"; }

echo "=== upgrade requests that are no URL ==="
server XENMAN_MAX_CONNECTIONS=5
login $A admin admin >/dev/null
req $A POST /api/auth/change-password "{\"currentPassword\":\"admin\",\"newPassword\":\"$PW\"}" >/dev/null
login $A admin $PW >/dev/null; TOKEN=$(grep xenman-auth $A | awk '{print $7}')
check "a host that cannot be read: answered and closed" "HTTP/1.1 400 Bad Request" "$(upgrade http://xn--0/ 8)"
check "  a port that is none, signed in" "HTTP/1.1 400 Bad Request" "$(upgrade http://x:99999/api/vnc-proxy 8 $TOKEN)"
check "  more of them than connections allowed: still answering" 200 "$(curl -s -m 5 -o /dev/null -w '%{http_code}' $B/login)"
check "any other upgrade as before" "HTTP/1.1 404 Not Found" "$(upgrade /nothing 1)"
check "  the console without a sign-in" "HTTP/1.1 401 Unauthorized" "$(upgrade /api/vnc-proxy 1)"
launch
$NODE - $PORT <<'JS'
// From before XenMan listens until well after: the start is when an error would end it.
const net = require("net"), port = process.argv[2], end = Date.now() + 4000;
const go = () => { if (Date.now() > end) process.exit(0);
  const s = net.connect(port, "127.0.0.1", () => s.write("GET http://xn--0/ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"));
  s.on("error", () => {}); s.on("close", () => setTimeout(go, 2)); s.resume(); };
for (let i = 0; i < 4; i++) go();
setTimeout(() => process.exit(0), 5000);
JS
ready
check "sent all through a start: XenMan comes up" "alive 200" "$(kill -0 $P 2>/dev/null && echo alive) $(curl -s -m 5 -o /dev/null -w '%{http_code}' $B/login)"

echo "=== the audit log without a sign-in ==="
server XENMAN_AUDIT_ANON_PER_ADDRESS=10 XENMAN_AUDIT_ANON_TOTAL=25 XENMAN_AUDIT_ANON_WINDOW_MS=12000 XENMAN_LOGIN_PAIR_LIMIT=1000 XENMAN_LOGIN_IP_LIMIT=1000
count() { audit "l.filter(x=>$1).length"; }
n0=$(count true)
for _ in $(seq 30); do curl -s -o /dev/null -X POST $B/api/auth/logout; done
check "signing out without a sign-in: answered, nothing written" "200 $n0" "$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/api/auth/logout) $(count true)"
wrong() { for _ in $(seq $2); do curl -s -o /dev/null -X POST $B/api/auth/$1 $J -d '{"token":"nope","password":"Harbor-Lime-5528"}' --interface $3; done; }
wrong reset-password 20 127.0.0.2; wrong invite 20 127.0.0.2
check "40 wrong links from one address: ten written" 10 "$(count 'x.ip==="127.0.0.2"&&x.actor==="-"')"
check "  the limit said once" 1 "$(count 'x.action==="audit_limited"&&x.ip==="127.0.0.2"&&x.detail.includes("from this address")')"
for i in 3 4 5; do wrong invite 10 127.0.0.$i; done
check "  other addresses after it, up to the limit for all" 25 "$(count 'x.action!=="audit_limited"&&x.actor==="-"&&/^127\.0\.0\.[2-5]$/.test(x.ip)')"
login $X admin $PW --interface 127.0.0.2 >/dev/null
check "a sign-in is written all the same, and signing out" "1 1" \
  "$(count 'x.action==="login"&&x.outcome==="success"&&x.ip==="127.0.0.2"') $(req $X POST /api/auth/logout '' --interface 127.0.0.2 >/dev/null; count 'x.action==="logout"&&x.actor==="admin"')"
for _ in $(seq 40); do [ "$(count 'x.detail&&x.detail.includes("were not recorded one by one")')" = 1 ] && break; sleep 0.5; done
check "afterwards: how many were left out" "45 failed request(s) without a sign-in were not recorded one by one" "$(audit 'l.filter(x=>x.action==="audit_limited").pop().detail')"
wrong invite 1 127.0.0.2
check "  and written again" "127.0.0.2 invite_accepted" "$(audit '(x=>x.ip+" "+x.action)(l.at(-1))')"

echo "=== users.json that cannot be read ==="
stop; cp $D/users.json /var/tmp/pr-users.json
damaged() { check "$1: admin/admin does not sign in, and it is said why" "500 true" "$(login $X admin admin) $(field 'd.error.includes("cannot read its user accounts")' < $BODY)"; }
head -c 100 /var/tmp/pr-users.json > $D/users.json; before=$(md5sum < $D/users.json)
server
check "cut off in the middle: XenMan starts" 200 "$(curl -s -o /dev/null -w '%{http_code}' $B/login)"
damaged "  cut off"
check "  the file is left as it is" "$before" "$(md5sum < $D/users.json)"
check "  the log names it" true "$(grep -q 'users.json cannot be read' $LOG && echo true)"
rm -f $D/users.json; mkdir $D/users.json
damaged "not readable as a file"
check "  still there" true "$([ -d $D/users.json ] && echo true)"
rmdir $D/users.json; cp /var/tmp/pr-users.json $D/users.json
check "restored: signed in without a restart" 200 "$(login $X admin $PW)"
rm -f $D/users.json
check "no file at all is the first start, as before" "200 true" "$(login $X admin admin) $(field d.mustChangePassword < $BODY)"

echo; echo "$pass passed, $fail failed"
exit $fail
