#!/usr/bin/env bash
# End-to-end proof of the hosted OpenClaw topology: a LIVE gateway, the keyless reader beside it and the
# key-holding daemon in its own PID namespace, all from one runtime image.
#
#   bash scripts/hosted-mode-reader-e2e.sh
#
# OpenClaw refuses every state-database read from a process outside the gateway's PID namespace, and the
# daemon must stay outside it (joining it would let a gateway-side process read the sync key and kill the
# daemon). scripts/hosted-mode-daemon-e2e.sh runs the daemon with NO gateway, so it never meets that
# guard. This script does, against a real local backend and a stub OpenAI-compatible provider (dummy keys,
# no outbound call):
#
#   1. the gateway runs, the reader (`iforge openclaw-reader run`) joins its PID and network namespaces and
#      stays up, and the daemon (`iforge daemon run`, separate namespaces, the key as a 0600 file) syncs an
#      agent with NO sessions cleanly (no sync error): an empty agent is not a failed read
#   2. a NEW conversation written by the live gateway arrives as a `sessions` row with the right content
#      (session id, user message, the stub's canned reply)
#   3. READER STOPPED: the daemon reports a visible sync error and uploads nothing for the conversation
#      written meanwhile; with the reader back the conversation arrives and the error clears
#   4. D-08: a process running as the gateway's user cannot read the key by any /proc root route, cannot see
#      the daemon, and the reader's inspect output holds no key and no sync volume
#
# The container argv below is the hosted driver's (docker run of the gateway, the reader and the sidecar)
# with one deliberate difference for the daemon container only: `--network host` and the loopback API
# origin, because the daemon refuses non-https API URLs except on loopback. The PID namespace, volumes,
# user, capabilities, limits and the key file are the driver's. Takes about 12 minutes (the daemon polls
# sessions once a minute and a read waits out its deadline).
#
# Env:
#   IFORGE_E2E_RUNTIME_IMAGE   use this image instead of building one from docker/iforge-runtime-openclaw.Dockerfile
#   TEST_PORT                  local backend port (default 18767)
#   STUB_PORT                  stub provider port on the Docker bridge address (default 18092)
#   DATABASE_URL               the local Postgres to use (AGENTS.md Local End-to-End default when unset)
#
# Output lines (stdout): `reader-e2e: <result>`; a failure prints `reader-e2e: failed (<check>)` and exits 1.
# Never prints the key.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_DIR="$REPO_ROOT/backend"
TEST_PORT="${TEST_PORT:-18767}"
STUB_PORT="${STUB_PORT:-18092}"
API_ORIGIN="http://127.0.0.1:$TEST_PORT"
HEX="$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
PFX="e2e-reader-$HEX"
LABEL="reader_e2e"
SCRATCH="$(mktemp -d -t iforge-reader-e2e.XXXXXX)"
LOG_DIR="/tmp/iforge-reader-e2e-last"
rm -rf "$LOG_DIR"
mkdir -p "$LOG_DIR"
BACKEND_PID=""
STUB_PID=""
FAILED=0
CHECK="setup"

STATE_DIR=/home/node/.openclaw
READER_DIR="$STATE_DIR/.iforge-xchg"
SYNC_DIR=/var/lib/iforge-sync
SCOPES="sessions:write,skills:read,skills:write"
GATEWAY_PORT=18789

say() { echo "reader-e2e: $*"; }
fail() {
	FAILED=1
	say "failed ($1)"
	exit 1
}

cleanup() {
	local status=$?
	set +e
	trap - EXIT
	if [ "$FAILED" = 1 ] || [ "$status" != 0 ]; then
		echo "=== reader-e2e failure (check: $CHECK); logs under $LOG_DIR ===" >&2
		for c in $(docker ps -a --filter "name=$PFX" --format '{{.Names}}' 2>/dev/null); do
			echo "=== docker logs $c (tail 20) ===" >&2
			docker logs --tail 20 "$c" 2>&1 | sed -E 's/iforge_[A-Za-z0-9_-]{8,}/iforge_<redacted>/g' >&2
		done
	fi
	docker ps -a --filter "name=$PFX" --format '{{.Names}}' 2>/dev/null | xargs -r docker rm -f >/dev/null 2>&1
	docker volume ls -q --filter "name=$PFX" 2>/dev/null | xargs -r docker volume rm -f >/dev/null 2>&1
	[ -n "$STUB_PID" ] && kill "$STUB_PID" 2>/dev/null
	[ -n "$BACKEND_PID" ] && kill "$BACKEND_PID" 2>/dev/null
	(cd "$BACKEND_DIR" && pdm run python scripts/seed_serve_test.py --label "$LABEL" --teardown) >/dev/null 2>&1
	rm -rf "$SCRATCH"
	exit "$status"
}
trap cleanup EXIT

command -v docker >/dev/null 2>&1 || fail "docker"
command -v pdm >/dev/null 2>&1 || fail "pdm"

seed() { (cd "$BACKEND_DIR" && pdm run python scripts/seed_serve_test.py "$@" 2>>"$LOG_DIR/seed.stderr.log"); }
seed_field() { sed -n "s/^$1=//p" <<<"$2" | head -1; }
json_field() { python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }

# ---- backend and seed -----------------------------------------------------------------------------
CHECK=backend
(cd "$BACKEND_DIR" && BILLING_GATE_ENABLED=false exec pdm run uvicorn app.main:app --host 127.0.0.1 --port "$TEST_PORT" --log-level warning) \
	>"$LOG_DIR/backend.log" 2>&1 &
BACKEND_PID=$!
for _ in $(seq 1 40); do
	curl -sf "$API_ORIGIN/health" >/dev/null 2>&1 && break
	sleep 1
done
curl -sf "$API_ORIGIN/health" >/dev/null 2>&1 || fail "backend"
CHECK=seed
SEED_OUT="$(seed --label "$LABEL" --agent-type openclaw --managed-scopes "$SCOPES")" || fail "seed"
ENV_ID="$(seed_field ENV_ID "$SEED_OUT")"
MANAGED_KEY="$(seed_field MANAGED_RAW_KEY "$SEED_OUT")"
USER_KEY="$(seed_field USER_RAW_KEY "$SEED_OUT")"
[ -n "$ENV_ID" ] && [ -n "$MANAGED_KEY" ] && [ -n "$USER_KEY" ] || fail "seed"

# ---- image ----------------------------------------------------------------------------------------
CHECK=image
SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"
CLI_VERSION="$(json_field "$REPO_ROOT/packages/cli/package.json" version)"
if [ -n "${IFORGE_E2E_RUNTIME_IMAGE:-}" ]; then
	IMAGE="$IFORGE_E2E_RUNTIME_IMAGE"
else
	IMAGE="iforge-runtime-openclaw:e2e-${SHA:0:12}"
	PIN="$REPO_ROOT/config/runtime-image.json"
	if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
		docker build -q -f "$REPO_ROOT/docker/iforge-runtime-openclaw.Dockerfile" \
			--build-arg "OPENCLAW_BASE=$(json_field "$PIN" base_image)" \
			--build-arg "OPENCLAW_VERSION=$(json_field "$PIN" version)" \
			--build-arg "IFORGE_SOURCE_COMMIT=$SHA" \
			--build-arg "IFORGE_CLI_VERSION=$CLI_VERSION" \
			-t "$IMAGE" "$REPO_ROOT" >"$LOG_DIR/build.log" 2>&1 || fail "image-build"
	fi
fi
bash "$REPO_ROOT/scripts/check_runtime_image.sh" --runtime openclaw "$IMAGE" >"$LOG_DIR/check-image.log" 2>&1 || fail "image"
grep -qx 'runtime-image: ok' "$LOG_DIR/check-image.log" || fail "image"

# ---- the stub provider (dummy keys; answers locally) -----------------------------------------------
CHECK=stub
BRIDGE_IP="$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')"
[ -n "$BRIDGE_IP" ] || fail "stub"
STUB_PY='
import http.server, json, sys, time
REPLY = "READER-E2E-CANNED-REPLY"
class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def _json(self, payload):
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_GET(self):
        self._json({"object": "list", "data": [{"id": "stub/canned", "object": "model"}]})
    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length") or 0) or 0)
        request = json.loads(raw or b"{}")
        model = request.get("model", "stub/canned")
        if request.get("stream"):
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.send_header("connection", "close")
            self.end_headers()
            for choice, usage in (
                ({"index": 0, "delta": {"role": "assistant", "content": ""}, "finish_reason": None}, None),
                ({"index": 0, "delta": {"content": REPLY}, "finish_reason": None}, None),
                ({"index": 0, "delta": {}, "finish_reason": "stop"}, None),
            ):
                event = {"id": "c", "object": "chat.completion.chunk", "created": int(time.time()), "model": model, "choices": [choice]}
                self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
            usage_event = {"id": "c", "object": "chat.completion.chunk", "created": int(time.time()), "model": model, "choices": [], "usage": {"prompt_tokens": 7, "completion_tokens": 5, "total_tokens": 12}}
            self.wfile.write(("data: " + json.dumps(usage_event) + "\n\ndata: [DONE]\n\n").encode())
            self.wfile.flush()
            self.close_connection = True
            return
        self._json({"id": "c", "object": "chat.completion", "created": int(time.time()), "model": model,
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": REPLY}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 7, "completion_tokens": 5, "total_tokens": 12}})
    def log_message(self, *args):
        pass
http.server.ThreadingHTTPServer((sys.argv[1], int(sys.argv[2])), Handler).serve_forever()
'
python3 -I -c "$STUB_PY" "$BRIDGE_IP" "$STUB_PORT" >"$LOG_DIR/stub.log" 2>&1 &
STUB_PID=$!
for _ in $(seq 1 20); do
	curl -sf "http://$BRIDGE_IP:$STUB_PORT/api/v1/models" >/dev/null 2>&1 && break
	sleep 0.5
done
curl -sf "http://$BRIDGE_IP:$STUB_PORT/api/v1/models" >/dev/null 2>&1 || fail "stub"

# ---- the gateway: the driver's config writer and `docker run` ---------------------------------------------
CHECK=gateway
VOL_STATE="$PFX-state"
VOL_SYNC="$PFX-sync"
GATEWAY="$PFX-runtime"
READER="$PFX-reader"
SIDECAR="$PFX-sync-sidecar"
docker volume create "$VOL_STATE" >/dev/null
docker volume create "$VOL_SYNC" >/dev/null
GATEWAY_CONFIG="$(python3 -I -c '
import json, sys
print(json.dumps({
    "gateway": {"mode": "local", "port": 18789, "bind": "lan", "auth": {"mode": "token", "token": "e2e-dummy-gateway-token"},
                "controlUi": {"allowedOrigins": ["https://hdep-e2e.invalid"], "dangerouslyAllowHostHeaderOriginFallback": False}},
    "models": {"mode": "merge", "providers": {"openrouter": {"auth": "api-key", "apiKey": "sk-e2e-dummy", "api": "openai-completions",
               "baseUrl": sys.argv[1], "models": [{"id": "stub/canned", "name": "stub/canned"}]}}},
    "agents": {"defaults": {"model": {"primary": "openrouter/stub/canned"}}},
    "plugins": {"load": {"paths": ["/opt/iforge-openclaw-plugin"]},
                "entries": {"iforge": {"enabled": True, "hooks": {"allowConversationAccess": True}}}},
}))' "http://$BRIDGE_IP:$STUB_PORT/api/v1")"
printf '%s' "$GATEWAY_CONFIG" | docker run --rm -i --network none -v "$VOL_STATE:$STATE_DIR" "$IMAGE" \
	node openclaw.mjs config patch --stdin >"$LOG_DIR/config-patch.log" 2>&1 || fail "gateway-config"
docker run -d --restart unless-stopped --name "$GATEWAY" -v "$VOL_STATE:$STATE_DIR" -p "127.0.0.1::$GATEWAY_PORT" \
	"$IMAGE" node openclaw.mjs gateway run >/dev/null || fail "gateway"
for _ in $(seq 1 90); do
	docker exec "$GATEWAY" node -e "fetch('http://127.0.0.1:$GATEWAY_PORT/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && break
	sleep 2
done
docker exec "$GATEWAY" node -e "fetch('http://127.0.0.1:$GATEWAY_PORT/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" || fail "gateway-health"
GATEWAY_ID="$(docker inspect -f '{{.Id}}' "$GATEWAY")"

# ---- the reader (the driver's argv): joins the gateway's PID and network namespaces, holds no key -------
CHECK=reader
docker run -d --restart unless-stopped --name "$READER" --pid "container:$GATEWAY_ID" --network "container:$GATEWAY_ID" \
	--user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --memory 1g --pids-limit 256 --cpus 1 \
	-v "$VOL_STATE:$STATE_DIR" -e "IFORGE_OPENCLAW_READER_DIR=$READER_DIR" \
	"$IMAGE" iforge openclaw-reader run >/dev/null || fail "reader"
sleep 4
READER_LINE="$(docker inspect -f '{{.State.Status}}|{{.RestartCount}}|{{.HostConfig.PidMode}}|{{.HostConfig.NetworkMode}}' "$READER")"
[ "$READER_LINE" = "running|0|container:$GATEWAY_ID|container:$GATEWAY_ID" ] || fail "reader-state"
docker exec "$GATEWAY" test -d "$READER_DIR/req" || fail "reader-exchange-dir"
say "reader=running restarts=0 joined=gateway exchange=created_by_reader"

# ---- the daemon (the driver's argv; the key reaches it only as a 0600 file) ----------------------------
CHECK=sidecar
printf '%s\n' "$MANAGED_KEY" | docker run --rm -i --network none --user 0 -v "$VOL_SYNC:$SYNC_DIR" "$IMAGE" sh -c \
	"umask 077; cat > $SYNC_DIR/auth-token; mkdir -p $SYNC_DIR/state; chown -R 1000:1000 $SYNC_DIR; chmod 600 $SYNC_DIR/auth-token" \
	>"$LOG_DIR/token-write.log" 2>&1 || fail "token"
docker run -d --restart unless-stopped --name "$SIDECAR" --network host --user 1000:1000 --cap-drop ALL \
	--security-opt no-new-privileges --memory 768m --pids-limit 256 --cpus 0.5 \
	-v "$VOL_STATE:$STATE_DIR" -v "$VOL_SYNC:$SYNC_DIR" \
	-e IFORGE_RUNTIME_MODE=hosted -e IFORGE_AGENT_TYPE=openclaw -e "IFORGE_ENVIRONMENT_ID=$ENV_ID" \
	-e "IFORGE_API_URL=$API_ORIGIN" -e "IFORGE_AUTH_TOKEN_ORIGIN=$API_ORIGIN" \
	-e IFORGE_SERVE_MODE=container -e "IFORGE_STATE_DIR=$SYNC_DIR/state" -e "IFORGE_OPENCLAW_READER_DIR=$READER_DIR" \
	--health-cmd "test -n \"\$(find $SYNC_DIR/state -name health -mmin -3)\"" --health-interval 30s --health-retries 3 \
	--health-start-period 120s \
	"$IMAGE" iforge daemon run --auth-token-file "$SYNC_DIR/auth-token" >/dev/null || fail "sidecar"

report() { seed --label "$LABEL" --report || true; }
api_get() { curl -sSf -H "Authorization: Bearer $USER_KEY" "$API_ORIGIN$1" 2>>"$LOG_DIR/api.err"; }
wait_for() { # <seconds> <what> <command...>: poll until the command succeeds
	local deadline=$((SECONDS + $1))
	shift
	local what="$1"
	shift
	while [ "$SECONDS" -lt "$deadline" ]; do
		if "$@"; then return 0; fi
		sleep 5
	done
	fail "$what"
}
sync_error_now() { seed_field LAST_SYNC_ERROR "$(report)"; }
synced_clean_empty() {
	local out
	out="$(report)"
	[ "$(seed_field LAST_SYNC_AT "$out")" != none ] && [ "$(seed_field LAST_SYNC_ERROR "$out")" = none ] && [ "$(seed_field SESSIONS "$out")" = 0 ]
}
# The backend id of the session whose local id is $1 once it holds both messages, else nothing. OpenClaw
# also writes sessions of its own (a heartbeat poll), so the e2e looks sessions up by local id, never by count.
session_row() {
	api_get "/v1/sessions?page_size=100" | python3 -I -c '
import json, sys
rows = [i for i in json.load(sys.stdin)["items"] if i["local_session_id"] == sys.argv[1] and i["message_count"] == 2]
print(rows[0]["id"] if len(rows) == 1 else "")' "$1" 2>/dev/null || true
}
has_session() { [ -n "$(session_row "$1")" ]; }
sync_error_set() { [ "$(sync_error_now)" != none ]; }
sync_error_clear() { [ "$(sync_error_now)" = none ]; }

# ---- 1. an empty agent syncs cleanly through the reader -------------------------------------------------
CHECK=empty-agent
wait_for 240 "empty-agent" synced_clean_empty
say "empty_agent=synced sessions=0 sync_error=none"

# ---- 2. a new conversation written by the live gateway arrives with the right content -------------------
CHECK=new-conversation
docker exec "$GATEWAY" node openclaw.mjs agent --session-id reader-e2e-1 --message "READER-E2E-USER-ONE" --timeout 90 \
	>"$LOG_DIR/turn-1.log" 2>&1 || fail "turn-1"
grep -q 'READER-E2E-CANNED-REPLY' "$LOG_DIR/turn-1.log" || fail "turn-1-reply"
wait_for 300 "new-conversation" has_session reader-e2e-1
ROW_ID="$(session_row reader-e2e-1)"
# The row exists as soon as the daemon pushes the session; its messages are served once the content upload lands.
session_text() {
	api_get "/v1/sessions/$1/messages?page_size=20" | python3 -I -c '
import json, sys
data = json.load(sys.stdin)
rows = data.get("items", data) if isinstance(data, dict) else data
def text(row):
    content = row.get("content")
    return content if isinstance(content, str) else "".join(p.get("text", "") for p in content if isinstance(p, dict))
print("|".join("%s:%s" % (r.get("role"), text(r)) for r in rows))' 2>/dev/null || true
}
content_is_right() { [ "$(session_text "$ROW_ID")" = "user:READER-E2E-USER-ONE|assistant:READER-E2E-CANNED-REPLY" ]; }
wait_for 180 "session-content" content_is_right
say "new_conversation=row content=ok"

# ---- 3. the reader stopped: a visible error, no upload; back again: recovery ---------------------------------
CHECK=reader-stopped
docker stop "$READER" >/dev/null || fail "reader-stop"
docker exec "$GATEWAY" node openclaw.mjs agent --session-id reader-e2e-2 --message "READER-E2E-USER-TWO" --timeout 90 \
	>"$LOG_DIR/turn-2.log" 2>&1 || fail "turn-2"
wait_for 600 "reader-stopped-error" sync_error_set
has_session reader-e2e-2 && fail "reader-stopped-uploaded"
say "reader_stopped=sync_error_visible uploaded=none error=$(sync_error_now | cut -c1-60)"
CHECK=reader-recovery
docker start "$READER" >/dev/null || fail "reader-start"
wait_for 420 "reader-recovery-session" has_session reader-e2e-2
wait_for 420 "reader-recovery-error-clear" sync_error_clear
say "reader_restarted=recovered new_conversation=row sync_error=none"

# ---- 4. D-08: what a gateway-side process and the reader's own inspect can reach ------------------------------
CHECK=key-isolation
KEY_HASH="$(printf '%s' "$MANAGED_KEY" | sha256sum | cut -c1-12)"
PROBE='
const fs = require("fs"), crypto = require("crypto");
let readable = 0, leaked = 0, daemon = 0;
for (const pid of fs.readdirSync("/proc").filter((n) => /^[0-9]+$/.test(n))) {
  // Built at run time: the probe is `node -e <this text>`, so a literal pattern would match its own command line.
  try { if (new RegExp(["iforge", "daemon"].join(" ") + "|" + ["auth", "token", "file"].join("-")).test(fs.readFileSync("/proc/" + pid + "/cmdline", "utf8"))) daemon++; } catch {}
  for (const sub of ["root", "cwd"]) {
    try {
      const body = fs.readFileSync("/proc/" + pid + "/" + sub + "/var/lib/iforge-sync/auth-token", "utf8");
      readable++;
      if (crypto.createHash("sha256").update(body.trim()).digest("hex").startsWith(process.env.KEY_HASH)) leaked++;
    } catch {}
  }
}
console.log("readable=" + readable + " leaked=" + leaked + " daemon_visible=" + daemon + " own_sync_dir=" + fs.existsSync("/var/lib/iforge-sync"));
'
PROBE_OUT="$(docker exec -e "KEY_HASH=$KEY_HASH" "$GATEWAY" node -e "$PROBE")"
[ "$PROBE_OUT" = "readable=0 leaked=0 daemon_visible=0 own_sync_dir=false" ] || fail "key-isolation"
docker inspect "$READER" >"$SCRATCH/reader-inspect.json"
if grep -qF -- "$MANAGED_KEY" "$SCRATCH/reader-inspect.json"; then fail "reader-holds-key"; fi
if docker inspect -f '{{range .Mounts}}{{.Name}} {{end}}' "$READER" | grep -qF -- "$VOL_SYNC"; then fail "reader-mounts-sync-volume"; fi
[ "$(docker exec "$GATEWAY" stat -c '%a %U' "$READER_DIR")" = "700 node" ] || fail "exchange-mode"
say "key_isolation=ok gateway_user_reads_key=no sees_daemon=no reader_has_key=no reader_has_sync_volume=no exchange_mode=700"

CHECK=done
say "passed"
