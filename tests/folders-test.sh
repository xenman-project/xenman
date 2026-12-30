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

echo "=== several VMs at once (the VM list) ==="
touch "$FX/folder-model"; xencenter "/Other"
several() { xen vm_set_folder ",\"vmRefs\":$1,\"folder\":$2"; }
at() { xapi VM.get_all_records "" | field "d.result['OpaqueRef:$1'].other_config.folder ?? '(none)'"; }
err() { field 'd.error ?? ""' < $B; }
WEB='"OpaqueRef:vm-1"'; OLD='"OpaqueRef:vm-3"'
check "moved together" "200 2 0 /Together /Together" "$(several "[$WEB,$OLD]" '"Together"') $(field 'd.moved + " " + d.failed.length' < $B) $(at vm-1) $(at vm-3)"
check "  the folders they left stay, as empty ones (snapshots do not count)" "/Other;/Live;/Live/Databases" "$(held)"
check "  audited as one, with their names" 1 "$(grep '"action":"vm_set_folder"' $DATA/audit.jsonl | grep '"category":"vm"' | grep -c 'folder=/Together, VMs: .*web-01.*old')"
check "  there already: nothing to do" "200 0" "$(several "[$WEB,$OLD]" '"/Together"') $(field d.moved < $B)"
check "one leaves: the folder is not empty" "200 /Other;/Live;/Live/Databases" "$(several "[$WEB]" '"Live"') $(held)"
check "  the last one leaves, a single VM as well" "200 /Other;/Live;/Live/Databases;/Together (none)" "$(xen vm_set_folder ",\"vmRef\":$OLD,\"folder\":null") $(held) $(at vm-3)"
several "[$OLD]" '"Live/Databases"' >/dev/null
touch "$FX/folder-vm-fails"
check "XenServer refuses one: the other is moved, and it is said which failed" "200 1 OpaqueRef:vm-3 INTERNAL_ERROR /Other /Live/Databases" \
  "$(several "[$WEB,$OLD]" '"Other"') $(field 'd.moved + " " + d.failed[0].ref + " " + d.failed[0].error' < $B) $(at vm-1) $(at vm-3)"
check "  all of them: an error, also for taking a VM out" "409 INTERNAL_ERROR 409" "$(several "[$OLD]" '"Other"') $(err) $(several "[$OLD]" null)"
rm -f "$FX/folder-vm-fails"
check "a VM that is gone" "409 This VM no longer exists" "$(several '["OpaqueRef:nope"]' '"Other"') $(err)"
check "no VMs, no list, no refs, the separator in the name" "400 400 400 400" "$(several '[]' '"Other"') $(several '"all"' '"Other"') $(several '[{"a":1}]' '"Other"') $(several "[$WEB]" '"a;b"')"
several "[$WEB]" '"Live"' >/dev/null

echo "=== Rename Folder ==="
xencenter "/Live/Empty;/Lively/Empty;/Other"
rename() { xen pool_rename_folder ",\"folder\":\"$1\",\"name\":\"$2\"" ; }
mark() { wc -l < "$FX/calls.log"; }
since() { tail -n +$(($1 + 1)) "$FX/calls.log" | grep "$2"; }
M=$(mark)
check "renamed: every object in it, of every class" "200 9" "$(rename Live Renamed) $(field d.moved < $B)"
check "  each with its new path, folders below it too" \
  "SR fo-sr /Renamed/Storage|VDI fo-vdi /Renamed/Storage|VM fo-old /Renamed/Old|VM fo-snap /Renamed|VM fo-tmpl /Renamed|VM vm-1 /Renamed|VM vm-3 /Renamed/Databases|host host-2 /Renamed|network fo-net /Renamed" \
  "$(since $M '^folder ' | sed 's/^folder //' | LC_ALL=C sort | paste -sd'|')"
check "  the empty ones as well, a folder that only begins alike is left" "/Renamed/Empty;/Lively/Empty;/Other" "$(held)"
check "  shown by XenMan" "200 /Renamed" "$(xen refresh "") $(field 'd.vms.find((v) => v.ref === "OpaqueRef:vm-1").otherConfig.folder' < $B)"
check "  audited" 1 "$(grep '"action":"pool_rename_folder"' $DATA/audit.jsonl | grep '"category":"pool"' | grep -c 'folder=Live, name=Renamed — 9 objects moved')"
check "a folder below another keeps its place" "200 /Renamed/SQL" "$(rename /Renamed/Databases ' SQL ') $(field d.path < $B)"
M=$(mark)
check "the name of another folder: refused" "409 A folder with this name already exists" "$(rename Renamed Lively) $(err)"
check "  also of an empty one" "409 A folder with this name already exists" "$(rename Renamed Other) $(err)"
check "  not there (any more)" "404 This folder no longer exists" "$(rename Live New) $(err)"
check "  no name, a path, the separator, no folder" "400 400 400 400" "$(rename Renamed ' ') $(rename Renamed a/b) $(rename Renamed 'a;b') $(rename '' New)"
check "  its own name" "200 0" "$(rename Renamed Renamed) $(field d.moved < $B)"
check "  nothing written by any of them" 0 "$(since $M 'other_config \|^folder ' | grep -c 'add_to\|remove_from\|^folder ')"
check "only the letters' case changed" "200 /RENAMED" "$(rename Renamed RENAMED) $(field d.path < $B)"
rename RENAMED Back >/dev/null
touch "$FX/folder-add-fails"
check "XenServer refuses one: said so" "409 1 of 9 objects stayed in the old folder: INTERNAL_ERROR" "$(rename Back Renamed) $(err)"
check "  it is back in the old folder, the others are in the new one" "/Back /Renamed" \
  "$(xapi network.get_all_records "" | field 'd.result["OpaqueRef:fo-net"].other_config.folder') $(xapi VM.get_all_records "" | field 'd.result["OpaqueRef:vm-1"].other_config.folder')"
rm -f "$FX/folder-add-fails"; touch "$FX/folder-gone"
check "an object deleted meanwhile: the rest is renamed" "200 7" "$(rename Renamed Again) $(field d.moved < $B)"
rm -f "$FX/folder-gone"

echo "=== who may ==="
for u in op1:operator view1:viewer; do
  curl -sS $A -X POST "$BASE/api/auth/users" $J -d "{\"username\":\"${u%:*}\",\"password\":\"Pass-12345-xm\",\"role\":\"${u#*:}\"}" >/dev/null
  curl -sS $A -X PUT "$BASE/api/auth/users/${u%:*}" $J -d '{"pools":["pool1"]}' >/dev/null
  curl -sS -c /var/tmp/folders-${u%:*} -X POST "$BASE/api/auth/login" $J -d "{\"username\":\"${u%:*}\",\"password\":\"Pass-12345-xm\"}" >/dev/null
done
as() { curl -sS -o $B -w "%{http_code}" -b /var/tmp/folders-$1 -X POST $X $J -d '{"action":"connect","hostId":"pool1"}' >/dev/null; T=$(field d.sessionRef < $B)
  curl -sS -o $B -w "%{http_code}" -b /var/tmp/folders-$1 -X POST $X $J -d "{\"action\":\"pool_rename_folder\",\"sessionRef\":\"$T\",\"folder\":\"$2\",\"name\":\"$3\"}"; }
check "a viewer may not, an operator may, as with New Folder" "403 200" "$(as view1 Again V) $(as op1 Again O)"
check "  nor move VMs" 403 "$(code -b /var/tmp/folders-view1 -X POST $X $J -d "{\"action\":\"vm_set_folder\",\"sessionRef\":\"$S\",\"vmRefs\":[$WEB],\"folder\":\"Other\"}")"
rm -f "$FX/folder-model"

echo "=== the folders to choose from (Move to Folder) ==="
choices() { "$NODE" --input-type=module -e "const { folderChoices } = await import('$REPO/src/lib/folders.ts'); console.log(folderChoices($1).join('|') || '(none)')" 2>/dev/null; }
check "an empty folder as well as the VMs' folders" "Lab|Test" "$(choices '["/Lab", undefined, "", "Lab/", "Test"]')"
check "  the folders above a subfolder too, as in the sidebar" "Production|Production/Web|Test" "$(choices '["/Production/Web", "Test"]')"
check "  in the order of the sidebar" "48Devices|Lab|Live|Live/Databases|Live VMs|LS" "$(choices '["/LS", "Live VMs", "Live/Databases", "Lab", "48Devices"]')"
check "  the folders of every connected pool, each once" "Lab|LS|LS/Old|Test" "$("$NODE" --input-type=module -e "
  const { foldersOf } = await import('$REPO/src/lib/folders.ts');
  const pool = (status, folders, emptyFolders) => ({ status, vms: Object.fromEntries(folders.map((folder, i) => [i, { otherConfig: folder ? { folder } : {} }])), pools: { p: { emptyFolders } } });
  console.log(foldersOf([pool('connected', ['/LS', ''], ['Test']), undefined, pool('error', ['/Gone'], []), pool('connected', ['LS/Old', '/LS'], ['Lab', 'Test'])]).join('|'));" 2>/dev/null)"
check "  no folder at all: nothing to choose" "(none)" "$(choices '[undefined, "", "/"]')"

echo; echo "$pass passed, $fail failed"
exit $fail
