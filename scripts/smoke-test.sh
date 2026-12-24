#!/usr/bin/env bash
# Local acceptance tests 1-6 against the local override: the gateway and a real
# slskd container from the pinned image, no Tailscale, no auth proxy, dummy
# secrets, slskd offline from Soulseek. The image build itself runs the
# type-check and node --test. Tests 7 onwards need the NAS; see README.md.
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT=slskd-smoke
TEST_IMAGE=slskd-mcp-nas:test
WORK="$(mktemp -d)"
DUMMY="$WORK/secrets"
COMPOSE=(docker compose -p "$PROJECT" -f compose.yaml -f compose.local.yaml)
export SECRETS_DIR="$DUMMY" SLSKD_UID="$(id -u)" SLSKD_GID="$(id -g)" \
  SLSKD_APP_DIR="$WORK/app" SLSKD_MUSIC_DIR="$WORK/music" SLSKD_DOWNLOADS_DIR="$WORK/Soulseek Downloads"

cleanup() {
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

mkdir -p "$DUMMY" "$SLSKD_APP_DIR" "$SLSKD_MUSIC_DIR/Artist/Album" "$SLSKD_DOWNLOADS_DIR"
printf 'not music' > "$SLSKD_MUSIC_DIR/Artist/Album/01 Track.mp3"
printf 'hidden' > "$SLSKD_MUSIC_DIR/Artist/Album/.DS_Store"
mkdir -p "$SLSKD_MUSIC_DIR/@eaDir" && printf 'x' > "$SLSKD_MUSIC_DIR/@eaDir/thumb.jpg"
# Dummy secret files; not real credentials. slskd never connects with them
# (SLSKD_NO_CONNECT in compose.local.yaml).
# slskd wants a JWT key of at least 32 characters.
for f in slsk_username slsk_password slskd_web_password slskd_jwt_key; do
  printf 'dummy-%s-00000000000000000000000000' "$f" > "$DUMMY/$f"
done
API_KEY=dummy-slskd-api-key-000000000000000000
TOKEN=dummy-client-token-auth-proxy-000000000
printf '%s' "$API_KEY" > "$DUMMY/slskd_api_key"
printf '%s\n' "$TOKEN" > "$DUMMY/client_token_auth_proxy"
printf 'TS_AUTHKEY=REPLACE_ME\n' > "$DUMMY/ts.env"
printf 'EXTERNAL_URL=https://slskd.example.ts.net\n' > "$DUMMY/proxy.env"
printf 'PROXY_BEARER_TOKEN=REPLACE_ME\n' > "$DUMMY/proxy_token.env"
chmod 755 "$WORK" "$DUMMY"; chmod 644 "$DUMMY"/*

echo "== Build: type-check and node --test run inside the image build"
docker build -q --target test -t "$TEST_IMAGE" . >/dev/null
pass "image build, type-check and tests"

echo "== Test 1: slskd and the gateway start; the gateway lists exactly the ten tools; slskd_status answers from slskd"
"${COMPOSE[@]}" up --build -d gateway slskd
GATEWAY="$("${COMPOSE[@]}" ps -q gateway)"
SLSKD="$("${COMPOSE[@]}" ps -q slskd)"
for _ in $(seq 1 30); do
  curl -sf -o /dev/null http://127.0.0.1:8001/healthz && break
  sleep 1
done
smoke_client() {
  docker run --rm --network "container:$GATEWAY" -v "$PWD/scripts:/app/scripts:ro" "$@" \
    "$TEST_IMAGE" node scripts/smoke-client.ts http://127.0.0.1:8001/mcp
}
out="$(smoke_client -e GATEWAY_TOKEN="$TOKEN")" || fail "smoke client: $out"
[ "${out%% *}" = 10 ] || fail "expected 10 tools, got: $out"
pass "$out"
# slskd takes a few seconds to open its API; it stays offline from Soulseek.
status=""
for _ in $(seq 1 60); do
  status="$(smoke_client -e GATEWAY_TOKEN="$TOKEN" -e SMOKE_CALL=slskd_status 2>&1)" && break
  sleep 2
done
printf '%s' "$status" | grep -q '"version": "0.26.2.65534"' || fail "slskd_status: $status"
printf '%s' "$status" | grep -q '"connected": false' || fail "slskd is not offline: $status"
pass "slskd_status: slskd 0.26.2.65534, offline from Soulseek, reached with the readwrite key"

echo "== Test 2: slskd runs read-only as the given uid, shares /music minus hidden and DSM files"
[ "$(docker inspect --format '{{.HostConfig.ReadonlyRootfs}} {{.Config.User}}' "$SLSKD")" = "true $SLSKD_UID:$SLSKD_GID" ] \
  || fail "slskd is not read-only as $SLSKD_UID:$SLSKD_GID"
[ "$(docker inspect --format '{{.HostConfig.ReadonlyRootfs}} {{.Config.User}}' "$GATEWAY")" = "true $SLSKD_UID:$SLSKD_GID" ] \
  || fail "the gateway is not read-only as $SLSKD_UID:$SLSKD_GID"
shares=""
for _ in $(seq 1 30); do
  shares="$(docker exec "$SLSKD" wget -q -O - --header "X-API-Key: $API_KEY" http://localhost:5030/api/v0/shares 2>/dev/null || true)"
  printf '%s' "$shares" | grep -q '"files":1[,}]' && break
  sleep 2
done
printf '%s' "$shares" | grep -q '"localPath":"/music"' || fail "/music is not shared: $shares"
printf '%s' "$shares" | grep -q '"files":1[,}]' || fail "share filters let hidden or @eaDir files through: $shares"
docker exec "$SLSKD" sh -c 'touch /music/x' 2>/dev/null && fail "/music is writable"
# The readwrite key can't reach administrator routes, and the options any key
# may read have every secret redacted (the Soulseek username is public on the
# network, so slskd shows it). Asked from the gateway's container, as the gateway would.
admin="$(docker exec -e K="$API_KEY" "$GATEWAY" node -e '
  const h = { "x-api-key": process.env.K, "content-type": "application/json" };
  const u = "http://slskd:5030/api/v0";
  Promise.all([fetch(u + "/options", { method: "PATCH", headers: h, body: "{}" }), fetch(u + "/options", { headers: h })])
    .then(async ([patch, get]) => console.log(patch.status, get.status, /dummy-(slsk_password|slskd_web_password|slskd_jwt_key|slskd-api-key)/.test(await get.text()) ? "leaks" : "redacted"))')"
[ "$admin" = "403 200 redacted" ] || fail "readwrite key: PATCH /options, GET /options, secrets: $admin"
pass "both read-only as $SLSKD_UID:$SLSKD_GID; /music shared read-only with 1 file (hidden and @eaDir filtered); key gets 403 on PATCH /options; options redacted"

echo "== Test 3: /mcp needs a client token; /healthz doesn't"
mcp_status() {
  curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:8001/mcp "$@" \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}'
}
[ "$(mcp_status)" = 401 ] || fail "/mcp without a token did not return 401"
[ "$(mcp_status -H 'authorization: Bearer wrong-token-000000000000000000000000')" = 401 ] \
  || fail "/mcp with a wrong token did not return 401"
[ "$(mcp_status -H "authorization: Basic $(printf 'x:%s' "$TOKEN" | base64)")" = 401 ] \
  || fail "/mcp with Basic auth did not return 401"
[ "$(curl -s http://127.0.0.1:8001/healthz)" = ok ] || fail "/healthz is not open"
if out="$(smoke_client 2>&1)"; then fail "smoke client without GATEWAY_TOKEN succeeded: $out"; fi
logs="$("${COMPOSE[@]}" logs gateway slskd 2>&1)"
printf '%s' "$logs" | grep -qE "$TOKEN|$API_KEY|dummy-slsk" && fail "a secret is in the logs"
pass "no, wrong and Basic token refused (401); /healthz ok; no secret in the logs"

echo "== Test 4: no credential in image layers, env defaults or tracked files"
IMAGE="$(docker inspect --format '{{.Image}}' "$GATEWAY")"
if { docker history --no-trunc "$IMAGE"; docker inspect "$IMAGE"; } | grep -Eiq 'SLSKD_(API_KEY|PASSWORD|SLSK_PASSWORD|JWT_KEY)=|dummy-'; then
  fail "credential-like value found in image metadata"
fi
if docker inspect "$SLSKD" | grep -Eq 'dummy-|SLSKD_(API_KEY|PASSWORD|SLSK_USERNAME|SLSK_PASSWORD|JWT_KEY)='; then
  fail "a secret is in slskd's container config"
fi
files="$(git ls-files --cached --others --exclude-standard | grep -v '^scripts/smoke-test.sh$')"
# shellcheck disable=SC2086
if grep -InE 'dummy-(slsk|client-token)' $files; then
  fail "dummy credential value leaked into repo files"
fi
# Env-style files may only hold REPLACE_ME values; secret files must be empty.
# shellcheck disable=SC2086
if grep -InE '^[A-Z_]+=' $(printf '%s\n' $files | grep -E '\.env$') | grep -v 'REPLACE_ME'; then
  fail "non-placeholder value in an env file"
fi
if find secrets.example -type f ! -name '*.env' -size +0 | grep -q .; then
  fail "secrets.example placeholder file is not empty"
fi
pass "no credentials in image, container config or repo"

# The auth proxy appends the request path to its backend URL, so a path here
# turns /mcp into /mcp/mcp (404 on the NAS, invisible locally).
grep -q '"--", "http://127.0.0.1:8001"\]' compose.yaml || fail "auth backend URL in compose.yaml must have no path"
# Only the peer port is published; slskd's 5030 is never on the host.
published="$(docker compose -f compose.yaml config --format json 2>/dev/null | node -e '
  const c = JSON.parse(require("fs").readFileSync(0, "utf8"));
  console.log(Object.entries(c.services).flatMap(([n, s]) => (s.ports ?? []).map((p) => `${n}:${p.published}/${p.protocol}`)).join(" "))')"
[ "$published" = "slskd:50300/tcp" ] || fail "compose.yaml publishes: $published"
pass "auth proxy backend URL has no path; compose.yaml publishes only slskd:50300/tcp"

echo "== Test 5: an empty secret stops the container before it starts"
"${COMPOSE[@]}" down >/dev/null 2>&1 || true
set +e
log="$(SECRETS_DIR="$PWD/secrets.example" "${COMPOSE[@]}" run --rm --no-deps gateway 2>&1)"
rc=$?
set -e
[ "$rc" -ne 0 ] || fail "gateway started with empty secrets"
printf '%s' "$log" | grep -q "required secret" || fail "no clear gateway error: $log"
printf '%s' "$log" | grep -q "gateway: listening" && fail "gateway started despite empty secret"
set +e
log="$(SECRETS_DIR="$PWD/secrets.example" "${COMPOSE[@]}" run --rm --no-deps slskd 2>&1)"
src=$?
set -e
[ "$src" -ne 0 ] || fail "slskd started with empty secrets"
printf '%s' "$log" | grep -q "slskd-secrets: required secret" || fail "no clear slskd error: $log"
pass "gateway (exit $rc) and slskd (exit $src) refused empty secrets"

echo "== Test 6: npm audit finds no known vulnerabilities"
docker run --rm "$TEST_IMAGE" npm audit --audit-level=low >/dev/null || fail "npm audit reported vulnerabilities"
pass "npm audit clean"

echo "All local acceptance tests passed."
