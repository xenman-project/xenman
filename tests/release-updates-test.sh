#!/bin/bash
. "$(dirname "${BASH_SOURCE[0]}")/env.sh"
# New XenMan releases from the internet: xenman-os-request's release-check and
# release-fetch against a fake GitHub (HTTPS, redirects, a proxy), and the
# channel rules in src/lib/release-channel.ts.
set -u
APPL=$REPO/appliance
NODE=$NODE_BIN
W=/var/tmp/release-test
PORT=4710; PROXY_PORT=4711
pass=0; fail=0
check() {
  if [ "$2" = "$3" ]; then echo "  PASS  $1"; pass=$((pass+1))
  else echo "  FAIL  $1 (expected '$2', got '$3')"; fail=$((fail+1)); fi
}
result() { "$NODE" -pe "const d=JSON.parse(require('fs').readFileSync('$W/data/updates/os-request-result.json','utf8')); $1" 2>/dev/null; }
checked() { "$NODE" -pe "const d=JSON.parse(require('fs').readFileSync('$W/data/updates/release-check.json','utf8')); $1" 2>/dev/null; }
req() { printf '%s' "$1" > "$W/data/updates/os-request.json"; }
run() { # run [api base]; NOCA=1: the appliance does not trust the fake's certificate
  local ca="$W/fake/cert.pem"; [ -n "${NOCA:-}" ] && ca=""
  CURL="$W/stub/curl" \
  OS_REQUEST_FILE="$W/data/updates/os-request.json" OS_RESULT_FILE="$W/data/updates/os-request-result.json" \
  RELEASES_API="${1:-https://127.0.0.1:$PORT/repos/test}" RELEASE_HOSTS="127.0.0.1:$PORT" \
  VM_TOOLS_URL="${TOOLS_URL:-https://localhost:$PORT/tools}" \
  RELEASE_CA="$ca" RELEASE_TMP="$W/tmp" CA_BUNDLE="$W/fake/cert.pem" \
  XENUP="$APPL/xenup.js" RELEASE_KEY="$W/k/release-key.pub" \
  CA_DIR="$W/ca" CA_INFO="$W/etc/trusted-ca.json" UPDATE_CA="$W/stub/${UPDATE_CA_STUB:-update-ca}" \
  PROXY_CONF="$W/apt/90xenman-proxy" PROXY_INFO="$W/etc/proxy.json" APP_UPDATE_MARKER="$W/backup/pending" \
  AUDIT_FILE="$W/data/audit.jsonl" AUDIT_APPEND="$APPL/audit-append.js" \
  timeout 60 "$NODE" "$APPL/os-request.js" > "$W/out.txt" 2>&1
  echo $?
}

rm -rf "$W"; mkdir -p "$W/fake/assets" "$W/data/updates" "$W/tmp" "$W/stub" "$W/apt" "$W/backup" "$W/k" "$W/k2" "$W/payload" "$W/etc"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=127.0.0.1 \
  -addext "subjectAltName=IP:127.0.0.1,DNS:localhost" \
  -keyout "$W/fake/key.pem" -out "$W/fake/cert.pem" >/dev/null 2>&1
# Every curl command line, to show the proxy password is never on one.
printf '#!/bin/sh\necho "$*" >> %s/curl-args.log\nexec curl "$@"\n' "$W" > "$W/stub/curl"
printf '#!/bin/sh\necho "update-ca $*" >> %s/update-ca.log\n' "$W" > "$W/stub/update-ca"
printf '#!/bin/sh\necho "update-ca: cannot write /etc/ssl/certs" >&2\nexit 1\n' > "$W/stub/update-ca-fail"
chmod +x "$W/stub/"*

# The release key the appliance trusts, and another one.
"$NODE" "$APPL/xenup.js" keygen --out "$W/k" >/dev/null
"$NODE" "$APPL/xenup.js" keygen --out "$W/k2" >/dev/null
head -c 2000000 /dev/urandom > "$W/payload/blob"; echo "// server" > "$W/payload/server.js"
asset() { # asset <tag> [bad|otherkey|wrongversion]: a signed package and its checksum file
  local key="$W/k/release-key" version="$1"
  [ "${2:-}" = otherkey ] && key="$W/k2/release-key"
  [ "${2:-}" = wrongversion ] && version="v1.0.4"
  "$NODE" "$APPL/xenup.js" pack --payload "$W/payload" --version "$version" --key "$key" \
    --out "$W/fake/assets/xenman-$1.xenup" >/dev/null 2>&1
  local sum; sum=$(sha256sum "$W/fake/assets/xenman-$1.xenup" | cut -d' ' -f1)
  [ "${2:-}" = bad ] && sum=$(printf '%064d' 0)
  echo "$sum  xenman-$1.xenup" > "$W/fake/assets/xenman-$1.xenup.sha256"
}
asset v1.0.9-rc.3; asset v1.0.9-rc.2 bad; asset v1.0.8; asset v1.0.7; asset v1.0.6 otherkey; asset v1.0.5 wrongversion
rel() { # rel <tag> <title> <prerelease> [noassets|draft]
  local assets="[{\"name\":\"xenman-$1.xenup\",\"size\":3000000,\"browser_download_url\":\"https://127.0.0.1:$PORT/dl/xenman-$1.xenup\"},{\"name\":\"xenman-$1.xenup.sha256\",\"size\":90,\"browser_download_url\":\"https://127.0.0.1:$PORT/dl/xenman-$1.xenup.sha256\"}]"
  [ "${4:-}" = noassets ] && assets="[]"
  printf '{"tag_name":"%s","name":"%s","prerelease":%s,"draft":%s,"published_at":"2026-12-20T10:00:00Z","html_url":"https://github.com/xenman-project/xenman/releases/tag/%s","body":"### Fixed\\n- something","assets":%s}' \
    "$1" "$2" "$3" "$([ "${4:-}" = draft ] && echo true || echo false)" "$1" "$assets"
}
echo "[$(rel v1.0.10-rc.1 'XenMan 1.0.10-rc.1' true noassets),$(rel v1.1.0 'XenMan 1.1.0' false draft),$(rel v1.0.9-rc.3 'XenMan 1.0.9-rc.3' true),$(rel v1.0.9-rc.2 'XenMan 1.0.9-rc.2' true),$(rel v1.0.8 'XenMan 1.0.8 (Beta)' false),$(rel v1.0.7 'XenMan 1.0.7 (Beta)' false),$(rel v1.0.6 'XenMan 1.0.6 (Beta)' false),$(rel v1.0.5 'XenMan 1.0.5 (Beta)' false)]" > "$W/fake/releases.json"

"$NODE" "$TESTS/fake-github.js" "$W/fake" $PORT $PROXY_PORT &
FAKE=$!
trap 'kill $FAKE 2>/dev/null' EXIT
for _ in $(seq 50); do (exec 3<>/dev/tcp/127.0.0.1/$PORT) 2>/dev/null && break; sleep 0.1; done

echo "=== release-check ==="
req '{"id":"c1","action":"release-check","requestedBy":"admin"}'
run >/dev/null
check "done" done "$(result 'd.state')"
check "releases with a package, no draft" "v1.0.9-rc.3 v1.0.9-rc.2 v1.0.8 v1.0.7 v1.0.6 v1.0.5" "$(checked 'd.releases.map(r=>r.tag).join(" ")')"
check "beta read from the title" "false false true true true true" "$(checked 'd.releases.map(r=>r.beta).join(" ")')"
check "release candidates marked" "true true false false false false" "$(checked 'd.releases.map(r=>r.prerelease).join(" ")')"
check "the connection verified" null "$(checked 'd.unverified')"
check "notes and page kept" "yes" "$(checked 'd.releases[0].notes.includes("something") && d.releases[0].url.startsWith("https://github.com/") ? "yes" : "no"')"
check "asked as XenMan-Appliance" 1 "$(grep -c 'GET /repos/test/releases ua=XenMan-Appliance' "$W/fake/requests.log")"

echo "=== the newest VM Tools, on the same way ==="
tools() { "$NODE" -pe "const d=JSON.parse(require('fs').readFileSync('$W/data/updates/vm-tools.json','utf8')); $1" 2>/dev/null; }
look() { req '{"id":"v1","action":"release-check","requestedBy":"admin"}'; run "$@" >/dev/null; }
check "not found above: no version, the releases there" "no done" "$([ -e "$W/data/updates/vm-tools.json" ] && echo yes || echo no) $(result 'd.state')"
echo '{"contains":{"xenguestagent":"9.6.1.16"},"version":"9.6.1.36","x64":{"url":"http://example.com/x.msi"}}' > "$W/fake/tools.json"
echo "do not touch" > "$W/victim2"; ln -s "$W/victim2" "$W/data/updates/vm-tools.json"
look
check "the version, and nothing else of it" "done 9.6.1.36 checkedAt,windows" "$(result 'd.state') $(tools 'd.windows+" "+Object.keys(d).sort().join(",")')"
check "a planted link replaced, not followed" "do not touch" "$(cat "$W/victim2")"
for bad in 'not json' '{"version":"<b>9.7</b>"}' '{"version":9}' '[]' 'null' '{"version":"9.7"}'; do
  echo "$bad" > "$W/fake/tools.json"; look
  check "answer $bad: the last one stays, the releases there" "9.6.1.36 done 6" "$(tools d.windows) $(result 'd.state') $(checked 'd.releases.length')"
done
echo '{"version":"9.9.9.9"}' > "$W/fake/tools.json"; touch "$W/fake/tools-evil"; look; rm -f "$W/fake/tools-evil"
check "sent to another host: not followed" "9.6.1.36 1 0" "$(tools d.windows) $(grep -c 'VM Tools version: refusing to connect to 127.0.0.1' "$W/out.txt") $(grep -c tools-elsewhere "$W/fake/requests.log")"
TOOLS_URL="https://localhost:4799/" look
check "no answer: the last one stays, the releases there" "9.6.1.36 done" "$(tools d.windows) $(result 'd.state')"
echo '{"version":"9.6.2.5"}' > "$W/fake/tools.json"; look "https://127.0.0.1:$PORT/nothing-here"
check "GitHub without an answer: the VM Tools all the same" "9.6.2.5 failed" "$(tools d.windows) $(result 'd.state')"
look

echo "=== channel rules ==="
# Loaded from src/ by Node's type stripping; relative imports get their .ts.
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
out=$(DATA_DIR="$W/data" "$NODE" --no-warnings --import "file://$W/register.mjs" --input-type=module -e "
import fs from 'node:fs';
const c = await import('$REPO/src/lib/release-channel.ts');
const releases = JSON.parse(fs.readFileSync('$W/data/updates/release-check.json','utf8')).releases;
const n = (ch) => c.newestIn(releases, ch)?.version ?? 'none';
console.log('newest', n('stable'), n('beta'), n('development'));
const off = (ch, inst, built) => { const r = c.newestIn(releases, ch); return r && c.isNewer(r, inst, built) ? r.version : 'none'; };
console.log('offer', off('development', 'v1.0.8'), off('beta', 'v1.0.8'), off('beta', 'v1.0.7'), off('development', 'v1.0.9-rc.3'));
console.log('testbuild', off('development', 'v1.0.9-rc.3-4-g10fe116', '2026-12-20T09:00:00Z'), off('development', '10fe116', '2026-12-21T11:43:00Z'), off('development', '10fe116', null));
console.log('order', c.compareVersions('1.0.9', '1.0.9-rc.9'), c.compareVersions('1.0.10', '1.0.9'), c.compareVersions('v1.0.9-rc.10', '1.0.9-rc.9'));
const tf = '$W/data/updates/vm-tools.json', kept = fs.readFileSync(tf);
const pub = (text) => { fs.writeFileSync(tf, text); return String(c.publishedVmTools()); };
console.log('tools', c.publishedVmTools(), pub(JSON.stringify({ windows: '<script>' })), pub('null'), pub('{'));
fs.writeFileSync(tf, kept);
const now = Date.parse('2026-12-24T12:00:00Z'), hour = '2026-12-24T11:00:00Z', day = '2026-12-23T11:00:00Z';
console.log('due', c.lookDue(undefined, true, true, now), c.lookDue(day, true, true, now), c.lookDue(hour, true, false, now), c.lookDue(hour, false, false, now), c.lookDue(hour, false, true, now));
console.log('default', c.defaultChannel('v1.0.9-rc.3'), c.defaultChannel('v1.1.0'), c.defaultChannel('v1.1.0-rc.1'), c.defaultChannel('abc1234'));
" 2>&1)
check "newest per channel" "newest none 1.0.8 1.0.9-rc.3" "$(echo "$out" | grep '^newest')"
check "offered only when newer" "offer 1.0.9-rc.3 none 1.0.8 none" "$(echo "$out" | grep '^offer')"
check "a test build: releases published after it was built" "testbuild 1.0.9-rc.3 none 1.0.9-rc.3" "$(echo "$out" | grep '^testbuild')"
check "final after its candidates, numbers not text" "order 1 1 1" "$(echo "$out" | grep '^order')"
check "the VM Tools version read, anything else is none" "tools 9.6.2.5 null null null" "$(echo "$out" | grep '^tools')"
check "looked for daily, once after a start without a VM Tools version" "due true true false true false" "$(echo "$out" | grep '^due')"
check "Beta until the first stable runs" "default beta stable beta beta" "$(echo "$out" | grep '^default')"

echo "=== release-fetch ==="
ln -s "$W/victim" "$W/data/updates/pending.xenup"
echo "do not touch" > "$W/victim"
: > "$W/fake/requests.log"
req '{"id":"f1","action":"release-fetch","requestedBy":"admin","tag":"v1.0.9-rc.3"}'
run >/dev/null
check "done" done "$(result 'd.state')"
check "staged as the upload would be" same "$(cmp -s "$W/data/updates/pending.xenup" "$W/fake/assets/xenman-v1.0.9-rc.3.xenup" && echo same || echo different)"
check "a planted link replaced, not followed" "plain do not touch" "$([ -L "$W/data/updates/pending.xenup" ] && echo link || echo plain) $(cat "$W/victim")"
check "release asked GitHub again" 1 "$(grep -c 'GET /repos/test/releases/tags/v1.0.9-rc.3' "$W/fake/requests.log")"
check "redirect followed" 1 "$(grep -c 'GET /assets/xenman-v1.0.9-rc.3.xenup ' "$W/fake/requests.log")"
check "audited" 1 "$(grep appliance_release_downloaded "$W/data/audit.jsonl" | grep -c 'requested by admin')"
check "no temporary files left" 0 "$(ls "$W/tmp" | wc -l)"

rm -f "$W/data/updates/pending.xenup"
req '{"id":"f2","action":"release-fetch","requestedBy":"admin","tag":"v1.0.9-rc.2"}'
run >/dev/null
check "wrong checksum refused" 1 "$(result 'd.message' | grep -c 'does not match its checksum')"
check "  and nothing staged" no "$([ -e "$W/data/updates/pending.xenup" ] && echo yes || echo no)"

req '{"id":"f6","action":"release-fetch","requestedBy":"admin","tag":"v1.0.6"}'
run >/dev/null
check "signed with another key: refused at download" 1 "$(result 'd.message' | grep -c 'not signed with the XenMan release key')"
check "  nothing staged" no "$([ -e "$W/data/updates/pending.xenup" ] && echo yes || echo no)"
req '{"id":"f7","action":"release-fetch","requestedBy":"admin","tag":"v1.0.5"}'
run >/dev/null
check "a genuine package of another version refused" 1 "$(result 'd.message' | grep -c 'not release v1.0.5')"
check "  nothing staged" no "$([ -e "$W/data/updates/pending.xenup" ] && echo yes || echo no)"

touch "$W/fake/evil"; : > "$W/fake/requests.log"
req '{"id":"f3","action":"release-fetch","requestedBy":"admin","tag":"v1.0.8"}'
run >/dev/null
check "redirect to another host refused" 1 "$(result 'd.message' | grep -c 'refusing to connect to localhost')"
check "  never contacted" 0 "$(grep -c '/assets/' "$W/fake/requests.log")"
check "  nothing staged" no "$([ -e "$W/data/updates/pending.xenup" ] && echo yes || echo no)"
rm -f "$W/fake/evil"

req '{"id":"f4","action":"release-fetch","requestedBy":"admin","tag":"../../etc/passwd"}'
run >/dev/null
check "a tag that is no release version refused" "not a XenMan release" "$(result 'd.message')"
req '{"id":"f5","action":"release-fetch","requestedBy":"admin","tag":"v9.9.9"}'
run >/dev/null
check "a release GitHub does not have" 1 "$(result 'd.message' | grep -c 'HTTP 404')"

echo "=== proxy ==="
printf 'Acquire::http::Proxy "http://proxyuser:s3cr%%40t@127.0.0.1:%s/";\n' $PROXY_PORT > "$W/apt/90xenman-proxy"
: > "$W/fake/proxy.log"
req '{"id":"p1","action":"release-check","requestedBy":"admin"}'
run >/dev/null
check "through the proxy" done "$(result 'd.state')"
check "  CONNECT to GitHub" 1 "$(grep -c "^CONNECT 127.0.0.1:$PORT " "$W/fake/proxy.log")"
check "  and to XenServer" 1 "$(grep -c "^CONNECT localhost:$PORT " "$W/fake/proxy.log")"
check "  with its login" 2 "$(grep -c "auth=Basic $(printf 'proxyuser:s3cr@t' | base64)" "$W/fake/proxy.log")"
check "  password never on a command line" 0 "$(grep -c 's3cr' "$W/curl-args.log")"
rm -f "$W/apt/90xenman-proxy"

echo "=== GitHub unreachable ==="
req '{"id":"u1","action":"release-check","requestedBy":"admin"}'
run "https://127.0.0.1:$PORT/nothing-here" >/dev/null
check "failed" failed "$(result 'd.state')"
check "  says so" 1 "$(result 'd.message' | grep -c 'could not reach GitHub')"
check "  recorded for the page" 1 "$(checked 'd.error ? 1 : 0')"
check "  no stale list" 0 "$(checked 'd.releases ? 1 : 0')"
req '{"id":"u2","action":"release-check","requestedBy":"admin"}'
run "https://127.0.0.1:4799/repos/test" >/dev/null
check "no answer at all" 1 "$(result 'd.message' | grep -c 'could not reach GitHub')"

echo "=== a certificate the appliance cannot verify (a firewall that inspects HTTPS) ==="
req '{"id":"t1","action":"release-check","requestedBy":"admin"}'
NOCA=1 run >/dev/null
check "the list is read all the same" done "$(result 'd.state')"
check "  with who issued the certificate" 127.0.0.1 "$(checked 'd.unverified')"
check "  releases there" 6 "$(checked 'd.releases.length')"
rm -f "$W/data/updates/pending.xenup"
req '{"id":"t2","action":"release-fetch","requestedBy":"admin","tag":"v1.0.8"}'
NOCA=1 run >/dev/null
check "download done" done "$(result 'd.state')"
check "  says the signature was checked instead" 1 "$(result 'd.message' | grep -c 'signature checked, the connection went through a certificate issued by 127.0.0.1')"
check "  staged" same "$(cmp -s "$W/data/updates/pending.xenup" "$W/fake/assets/xenman-v1.0.8.xenup" && echo same || echo different)"
check "  audited with the issuer" 1 "$(grep appliance_release_downloaded "$W/data/audit.jsonl" | grep -c 'certificate issued by 127.0.0.1')"
rm -f "$W/data/updates/pending.xenup"
req '{"id":"t3","action":"release-fetch","requestedBy":"admin","tag":"v1.0.6"}'
NOCA=1 run >/dev/null
check "  a wrongly signed package still refused" 1 "$(result 'd.message' | grep -c 'not signed with the XenMan release key')"
check "  nothing staged" no "$([ -e "$W/data/updates/pending.xenup" ] && echo yes || echo no)"

echo "=== trusted certificates ==="
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -utf8 -subj "/CN=UKHD-RootCA/O=Universitätsklinikum Heidelberg" \
  -addext "basicConstraints=critical,CA:TRUE" -keyout "$W/ca.key" -out "$W/ca.pem" >/dev/null 2>&1
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=leaf" \
  -addext "basicConstraints=critical,CA:FALSE" -keyout "$W/leaf.key" -out "$W/leaf.pem" >/dev/null 2>&1
careq() { # careq <id> <action> <file|fingerprint>
  "$NODE" -e '
    const [id, action, arg] = process.argv.slice(1);
    const ca = action === "add" ? { action, pem: require("fs").readFileSync(arg, "utf8") } : { action, fingerprint: arg };
    process.stdout.write(JSON.stringify({ id, action: "set-ca", requestedBy: "admin", ca }));
  ' "$1" "$2" "$3" > "$W/data/updates/os-request.json"
}
info() { "$NODE" -pe "const d=JSON.parse(require('fs').readFileSync('$W/etc/trusted-ca.json','utf8')); $1" 2>/dev/null; }
FP=$(openssl x509 -in "$W/ca.pem" -noout -fingerprint -sha256 | cut -d= -f2)
HEX=$(echo "$FP" | tr -d : | tr A-F a-f)

careq a1 add "$W/ca.pem"; run >/dev/null
check "added" "UKHD-RootCA is now trusted" "$(result 'd.message')"
check "  in Debian's place for local ones" yes "$([ -f "$W/ca/$HEX.crt" ] && echo yes || echo no)"
check "  the bundle rebuilt" "update-ca --fresh" "$(tail -1 "$W/update-ca.log")"
check "  listed for the page, name kept whole" "UKHD-RootCA|Universitätsklinikum Heidelberg|$FP" "$(info 'd[0].name+"|"+d[0].organization+"|"+d[0].fingerprint')"
check "  audited" 1 "$(grep os_ca_added "$W/data/audit.jsonl" | grep -c 'requested by admin')"
careq a2 add "$W/ca.pem"; run >/dev/null
check "the same again: nothing new" "UKHD-RootCA is already trusted|1" "$(result 'd.message')|$(ls "$W/ca" | wc -l)"
careq a3 add "$W/leaf.pem"; run >/dev/null
check "a server certificate refused" 1 "$(result 'd.message' | grep -c 'not a certificate authority')"
printf '%s' '{"id":"a4","action":"set-ca","requestedBy":"admin","ca":{"action":"add","pem":"hello"}}' > "$W/data/updates/os-request.json"; run >/dev/null
check "no certificate at all refused" "no PEM certificate in the request" "$(result 'd.message')"
check "  still one certificate" 1 "$(ls "$W/ca" | wc -l)"

openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=Other-CA" -addext "basicConstraints=critical,CA:TRUE" \
  -keyout "$W/o.key" -out "$W/other.pem" >/dev/null 2>&1
careq a5 add "$W/other.pem"; UPDATE_CA_STUB=update-ca-fail run >/dev/null
check "bundle not rebuilt: not added" 1 "$(result 'd.message' | grep -c 'was not added: update-ca: cannot write')"
check "  its file gone again" 1 "$(ls "$W/ca" | wc -l)"

careq r1 remove "00:11"; run >/dev/null
check "a malformed fingerprint refused" "not a certificate fingerprint" "$(result 'd.message')"
careq r2 remove "$FP"; run >/dev/null
check "removed" "UKHD-RootCA is no longer trusted" "$(result 'd.message')"
check "  file gone, list empty" "0 0" "$(ls "$W/ca" | wc -l) $(info 'd.length')"
check "  audited" 1 "$(grep -c os_ca_removed "$W/data/audit.jsonl")"

echo "=== never across an application update ==="
touch "$W/backup/pending"
req '{"id":"m1","action":"release-fetch","requestedBy":"admin","tag":"v1.0.8"}'
run >/dev/null
check "refused" 1 "$(result 'd.message' | grep -c 'application update is in progress')"
rm -f "$W/backup/pending"

echo
echo "release-updates: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
