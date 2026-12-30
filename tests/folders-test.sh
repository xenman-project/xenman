#!/bin/bash
. "$(dirname "${BASH_SOURCE[0]}")/env.sh"
# Folders as XenCenter keeps them (lib/folders.ts): every path starts with "/",
# else XenCenter passes over it, and the pool's list of empty folders is changed
# by one folder at a time, on the list as the pool has it.
set -u
export no_proxy='127.0.0.1,localhost' NO_PROXY='127.0.0.1,localhost'
DATA=/var/tmp/folders-data; FX=/var/tmp/fake-xapi-folders; B=/var/tmp/folders-body.json
PORT=3165; XPORT=4525; BASE="http://127.0.0.1:$PORT"; X="$BASE/api/xen"; NODE=$NODE_BIN; J='-H Content-Type:application/json'
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; pass=$((pass+1)); else echo "  FAIL  $1 (expected '$2', got '$3')"; fail=$((fail+1)); fi; }
field() { "$NODE" -pe "const d=JSON.parse(require('fs').readFileSync(0)); $1" 2>/dev/null; }
code() { curl -sS -o $B -w "%{http_code}" "$@"; }
rm -rf "$DATA" "$FX"; mkdir -p "$DATA" "$FX"; echo normal > "$FX/mode"; touch "$FX/copy-model"
"$NODE" $TESTS/fake-xapi.js $XPORT "$FX" > /var/tmp/folders-fake.log 2>&1 & FPID=$!
cd "$BUILD"
DATA_DIR="$DATA" NEXT_TELEMETRY_DISABLED=1 "$NODE" node_modules/next/dist/bin/next start -p $PORT > /var/tmp/folders-server.log 2>&1 & PID=$!
trap 'kill $PID $FPID 2>/dev/null' EXIT
for _ in $(seq 80); do curl -s -o /dev/null "$BASE/login" && break; sleep 0.5; done
C=/var/tmp/folders-cookie; A="-b $C"; PW=Cobalt-Test-4242
curl -sS -c $C -X POST "$BASE/api/auth/login" $J -d '{"username":"admin","password":"admin"}' >/dev/null
curl -sS -b $C -c $C -X POST "$BASE/api/auth/change-password" $J -d "{\"currentPassword\":\"admin\",\"newPassword\":\"$PW\"}" >/dev/null
curl -sS -c $C -X POST "$BASE/api/auth/login" $J -d "{\"username\":\"admin\",\"password\":\"$PW\"}" >/dev/null
curl -sS $A -X POST "$BASE/api/hosts" $J -d "{\"action\":\"add\",\"host\":{\"id\":\"pool1\",\"name\":\"Production\",\"address\":\"127.0.0.1\",\"port\":$XPORT,\"username\":\"root\",\"password\":\"secret\",\"useSsl\":false}}" >/dev/null
connect() { code $A -X POST $X $J -d '{"action":"connect","hostId":"pool1"}'; }
check "connected" 200 "$(connect)"
S=$(field d.sessionRef < $B); POOL=$(field 'Object.values(d.pools)[0].ref' < $B)
xen() { code $A -X POST $X $J -d "{\"action\":\"$1\",\"sessionRef\":\"$S\"$2}"; }
empty() { xen pool_set_empty_folders ",\"poolRef\":\"$POOL\",$1"; }
# What the pool holds, asked and written behind XenMan's back, as XenCenter would.
xapi() { curl -s http://127.0.0.1:$XPORT/jsonrpc $J -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":[\"OpaqueRef:session-9999\"$2]}"; }
held() { xapi pool.get_other_config ",\"$POOL\"" | field 'd.result.EMPTY_FOLDERS ?? "(none)"'; }
xencenter() { xapi pool.remove_from_other_config ",\"$POOL\",\"EMPTY_FOLDERS\"" >/dev/null; xapi pool.add_to_other_config ",\"$POOL\",\"EMPTY_FOLDERS\",\"$1\"" >/dev/null; }

echo "=== empty folders ==="
check "none at first" "(none)" "$(held)"
check "a new folder: as XenCenter writes it" "200 /Test" "$(empty '"add":"Test"') $(held)"
check "  one more, and a folder in it" "200 200 /Test;/Web;/Web/Shop" "$(empty '"add":"Web"') $(empty '"add":" Web // Shop/ "') $(held)"
check "  there already: nothing written" "200 0" "$(N=$(wc -l < "$FX/calls.log"); empty '"add":"/Test"'; echo " $(( $(grep -c 'pool other_config' "$FX/calls.log") - $(head -n "$N" "$FX/calls.log" | grep -c 'pool other_config') ))")"
xencenter "/Web;/Made in XenCenter"
check "XenCenter's folder made meanwhile stays" "200 /Web;/Made in XenCenter;/Lab" "$(empty '"add":"Lab"') $(held)"
check "  shown by XenMan" "200 Web|Made in XenCenter|Lab" "$(connect) $(field 'Object.values(d.pools)[0].emptyFolders.join("|")' < $B)"
S=$(field d.sessionRef < $B)
check "  and with every refresh, so a new one shows at once" "200 Web|Made in XenCenter|Lab" "$(xen refresh "") $(field 'd.pools[0].emptyFolders.join("|")' < $B)"
check "deleted: only this one" "200 /Web;/Made in XenCenter" "$(empty '"remove":"Lab"') $(held)"
xencenter "Test;/Web;Old/Sub"
check "written without the / before: put right with the next change" "200 /Test;/Web;/Old/Sub;/New" "$(empty '"add":"New"') $(held)"
xencenter "Test"
check "  also by creating the folder again" "200 /Test" "$(empty '"add":"Test"') $(held)"
check "  and it can be deleted: the last one leaves no entry" "200 (none)" "$(empty '"remove":"Test"') $(held)"
check "no name, or the separator in it: refused" "400 400 400 (none)" "$(empty '"add":" / "') $(empty '"add":"a;b"') $(empty '"folders":["Test"]') $(held)"

echo "=== a VM's folder ==="
move() { xen vm_set_folder ",\"vmRef\":\"OpaqueRef:vm-1\",\"folder\":$1"; }
of() { grep 'other_config .* folder=' "$FX/calls.log" | tail -1 | sed 's/.*folder=//'; }
check "moved: the path with /" "200 /Test" "$(move '"Test"') $(of)"
check "  typed with it" "200 /Production/Web" "$(move '"/Production/Web/"') $(of)"
check "  taken out: nothing written in its place" "200 2" "$(move null) $(grep -c 'other_config .* folder=' "$FX/calls.log")"

echo "=== the folders to choose from (Move to Folder) ==="
choices() { "$NODE" --input-type=module -e "const { folderChoices } = await import('$REPO/src/lib/folders.ts'); console.log(folderChoices($1).join('|') || '(none)')" 2>/dev/null; }
check "an empty folder as well as the VMs' folders" "Lab|Test" "$(choices '["/Lab", undefined, "", "Lab/", "Test"]')"
check "  the folders above a subfolder too, as in the sidebar" "Production|Production/Web|Test" "$(choices '["/Production/Web", "Test"]')"
check "  no folder at all: nothing to choose" "(none)" "$(choices '[undefined, "", "/"]')"

echo; echo "$pass passed, $fail failed"
exit $fail
