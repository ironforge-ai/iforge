#!/usr/bin/env bash
# Does the reader's long-lived transcript worker see what a live gateway writes between two reads?
#
#   bash scripts/hosted-mode-reader-freshness-e2e.sh
#
# The reader serves transcript reads from ONE OpenClaw SDK process that stays up between requests. The unit
# tests (packages/cli/src/adapters/openclaw-reader/transcript-worker.test.ts) use a stub SDK that rereads a
# file on every call; they prove the process is reused, not that the REAL SDK read skips whatever the real
# gateway has written since. A stale answer would be remembered by the daemon as the content of a newer
# revision, so this runs the real thing: a live gateway, the keyless reader beside it (the hosted driver's
# argv, as in scripts/hosted-mode-reader-e2e.sh) and a stub OpenAI-compatible provider (dummy keys, no
# outbound call), and checks, asking the reader's exchange directly (no daemon, no backend):
#
#   1. a conversation of one turn is read through the reader (the worker starts)
#   2. a second turn is appended through the gateway; the next read is answered by the SAME worker process
#      (same pid) and holds the new message with its exact text
#   3. a conversation created after the worker started is read by that same process with its exact text
#
# Takes about two minutes. Env:
#   IFORGE_E2E_RUNTIME_IMAGE   use this image instead of building one from docker/iforge-runtime-openclaw.Dockerfile
#   STUB_PORT                  stub provider port on the Docker bridge address (default 18193)
#
# Output lines (stdout): `reader-freshness: <result>`; a failure prints `reader-freshness: failed (<check>)` and
# exits 1.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STUB_PORT="${STUB_PORT:-18193}"
HEX="$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
PFX="reader-fresh-$HEX"
LOG_DIR="/tmp/iforge-reader-freshness-last"
rm -rf "$LOG_DIR"
mkdir -p "$LOG_DIR"
STUB_PID=""
CHECK="setup"

STATE_DIR=/home/node/.openclaw
READER_DIR="$STATE_DIR/.iforge-xchg"
GATEWAY_PORT=18789
# A worker idle for longer than this is replaced by the reader (TRANSCRIPT_WORKER_DEFAULTS.idleMs is 20 s).
MAX_GAP_MS=15000

say() { echo "reader-freshness: $*"; }
fail() {
	say "failed ($1)"
	exit 1
}

cleanup() {
	local status=$?
	set +e
	trap - EXIT
	if [ "$status" != 0 ]; then
		echo "=== reader-freshness failure (check: $CHECK); logs under $LOG_DIR ===" >&2
		for c in $(docker ps -a --filter "name=$PFX" --format '{{.Names}}' 2>/dev/null); do
			echo "=== docker logs $c (tail 20) ===" >&2
			docker logs --tail 20 "$c" 2>&1 >&2
		done
	fi
	docker ps -a --filter "name=$PFX" --format '{{.Names}}' 2>/dev/null | xargs -r docker rm -f >/dev/null 2>&1
	docker volume ls -q --filter "name=$PFX" 2>/dev/null | xargs -r docker volume rm -f >/dev/null 2>&1
	[ -n "$STUB_PID" ] && kill "$STUB_PID" 2>/dev/null
	exit "$status"
}
trap cleanup EXIT

command -v docker >/dev/null 2>&1 || fail "docker"
json_field() { python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }

# ---- image ----------------------------------------------------------------------------------------
CHECK=image
if [ -n "${IFORGE_E2E_RUNTIME_IMAGE:-}" ]; then
	IMAGE="$IFORGE_E2E_RUNTIME_IMAGE"
else
	SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"
	CLI_VERSION="$(json_field "$REPO_ROOT/packages/cli/package.json" version)"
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

# ---- the stub provider: answers locally, dummy keys -----------------------------------------------------
CHECK=stub
BRIDGE_IP="$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')"
[ -n "$BRIDGE_IP" ] || fail "stub"
STUB_PY='
import http.server, json, sys, time
REPLY = "READER-FRESHNESS-CANNED-REPLY"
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
            for choice in (
                {"index": 0, "delta": {"role": "assistant", "content": ""}, "finish_reason": None},
                {"index": 0, "delta": {"content": REPLY}, "finish_reason": None},
                {"index": 0, "delta": {}, "finish_reason": "stop"},
            ):
                event = {"id": "c", "object": "chat.completion.chunk", "created": int(time.time()), "model": model, "choices": [choice]}
                self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
            usage = {"id": "c", "object": "chat.completion.chunk", "created": int(time.time()), "model": model, "choices": [], "usage": {"prompt_tokens": 7, "completion_tokens": 5, "total_tokens": 12}}
            self.wfile.write(("data: " + json.dumps(usage) + "\n\ndata: [DONE]\n\n").encode())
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

# ---- the gateway and the reader: the hosted driver's argv ---------------------------------------------------
CHECK=gateway
VOL_STATE="$PFX-state"
GATEWAY="$PFX-runtime"
READER="$PFX-reader"
docker volume create "$VOL_STATE" >/dev/null
GATEWAY_CONFIG="$(python3 -I -c '
import json, sys
print(json.dumps({
    "gateway": {"mode": "local", "port": 18789, "bind": "lan", "auth": {"mode": "token", "token": "e2e-dummy-gateway-token"},
                "controlUi": {"allowedOrigins": ["https://hdep-e2e.invalid"], "dangerouslyAllowHostHeaderOriginFallback": False}},
    "models": {"mode": "merge", "providers": {"openrouter": {"auth": "api-key", "apiKey": "sk-e2e-dummy", "api": "openai-completions",
               "baseUrl": sys.argv[1], "models": [{"id": "stub/canned", "name": "stub/canned"}]}}},
    "agents": {"defaults": {"model": {"primary": "openrouter/stub/canned"}}},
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
CHECK=reader
docker run -d --restart unless-stopped --name "$READER" --pid "container:$GATEWAY_ID" --network "container:$GATEWAY_ID" \
	--user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --memory 1g --pids-limit 256 --cpus 1 \
	-v "$VOL_STATE:$STATE_DIR" -e "IFORGE_OPENCLAW_READER_DIR=$READER_DIR" \
	"$IMAGE" iforge openclaw-reader run >/dev/null || fail "reader"
sleep 4
[ "$(docker inspect -f '{{.State.Status}}|{{.RestartCount}}' "$READER")" = "running|0" ] || fail "reader-state"
docker exec "$GATEWAY" test -d "$READER_DIR/req" || fail "reader-exchange-dir"

# ---- the daemon-side client of the exchange (protocol v1), run as the gateway's user ---------------------------
# It asks for the transcript of L_SESSION (session key L_KEY) and prints one JSON line: the answer's status,
# the pids of the reader's SDK worker visible in the shared PID namespace, and each message as {role, text}.
# shellcheck disable=SC2016  # the JS is single-quoted on purpose: the shell must not touch its ${...}
READ_JS='
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
const ROOT = "/home/node/.openclaw/.iforge-xchg";
function workerPids() {
	const found = [];
	for (const pid of fs.readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name))) {
		try {
			const command = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
			if (command.includes("--max-old-space-size=256") && command.includes("--input-type=module") && command.includes("createInterface")) found.push(Number(pid));
		} catch {}
	}
	return found;
}
const id = randomBytes(16).toString("hex");
const request = path.join(ROOT, "req", `${id}.json`);
const started = Date.now();
fs.writeFileSync(`${request}.tmp`, JSON.stringify({ v: 1, id, op: "transcript", agentId: "main", sessionId: process.env.L_SESSION, sessionKey: process.env.L_KEY }), { mode: 0o600 });
fs.renameSync(`${request}.tmp`, request);
const metaPath = path.join(ROOT, "res", `${id}.json`);
while (!fs.existsSync(metaPath)) {
	if (Date.now() - started > 150000) { console.log(JSON.stringify({ status: "client-timeout" })); process.exit(3); }
	await new Promise((resolve) => setTimeout(resolve, 25));
}
const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
const answer = { status: meta.status, reason: meta.reason, workerPids: workerPids(), messages: [] };
if (meta.status === "ok") {
	const body = fs.readFileSync(path.join(ROOT, "res", `${id}.out`));
	answer.shaOk = body.length === meta.bytes && createHash("sha256").update(body).digest("hex") === meta.sha256;
	const text = (content) => typeof content === "string" ? content : (content ?? []).map((part) => (part && typeof part === "object" ? (part.text ?? "") : "")).join("");
	answer.messages = JSON.parse(body.toString("utf8")).map((entry) => ({ role: entry.message?.role, text: text(entry.message?.content) }));
}
for (const name of [`${id}.json`, `${id}.out`]) fs.rmSync(path.join(ROOT, "res", name), { force: true });
console.log(JSON.stringify(answer));
'
now_ms() { date +%s%3N; }
turn() { # <session id> <message> <log name>
	docker exec "$GATEWAY" node openclaw.mjs agent --session-id "$1" --message "$2" --timeout 90 >"$LOG_DIR/$3.log" 2>&1
}
session_key() { # <session id>: the gateway's own key for it
	docker exec "$GATEWAY" node openclaw.mjs sessions --json --all-agents 2>>"$LOG_DIR/sessions.err" | python3 -I -c '
import json, sys
data = json.load(sys.stdin)
rows = data["sessions"] if isinstance(data, dict) else data
print([row["key"] for row in rows if row.get("sessionId") == sys.argv[1]][0])' "$1"
}
read_session() { # <session id> <session key>: one JSON line
	printf '%s' "$READ_JS" | docker exec -i -e "L_SESSION=$1" -e "L_KEY=$2" "$GATEWAY" node --input-type=module -
}
# The transcript as "role:text|role:text", the assistant's text left out (it is the stub's canned reply).
user_texts() { python3 -I -c '
import json, sys
print("|".join(m["text"] for m in json.loads(sys.argv[1])["messages"] if m["role"] == "user"))' "$1"
}
field() { python3 -I -c 'import json, sys; v = json.loads(sys.argv[1])[sys.argv[2]]; print(json.dumps(v) if isinstance(v, (list, dict)) else v)' "$1" "$2"; }

# ---- 1. a conversation of one turn, read through the reader ------------------------------------------------
CHECK=first-read
turn reader-fresh-1 "READER-FRESH-ONE" turn-1 || fail "turn-1"
KEY_1="$(session_key reader-fresh-1)" || fail "session-key"
FIRST="$(read_session reader-fresh-1 "$KEY_1")" || fail "first-read"
echo "$FIRST" >"$LOG_DIR/first.json"
if [ "$(field "$FIRST" status)" != ok ] || [ "$(field "$FIRST" shaOk)" != True ]; then fail "first-read-status"; fi
[ "$(user_texts "$FIRST")" = "READER-FRESH-ONE" ] || fail "first-read-content"
PIDS_FIRST="$(field "$FIRST" workerPids)"
[ "$PIDS_FIRST" != "[]" ] || fail "no-worker-seen"
FIRST_DONE="$(now_ms)"
say "first_read=ok worker=$PIDS_FIRST"

# ---- 2. a turn appended through the gateway: the same worker sees it -------------------------------------------
CHECK=append
turn reader-fresh-1 "READER-FRESH-TWO" turn-2 || fail "turn-2"
SECOND="$(read_session reader-fresh-1 "$KEY_1")" || fail "second-read"
GAP=$(($(now_ms) - FIRST_DONE))
echo "$SECOND" >"$LOG_DIR/second.json"
[ "$(field "$SECOND" status)" = ok ] || fail "second-read-status"
if [ "$(field "$SECOND" workerPids)" != "$PIDS_FIRST" ]; then
	[ "$GAP" -gt "$MAX_GAP_MS" ] && fail "worker-replaced-by-idle (the two reads were ${GAP} ms apart: rerun on a quieter machine)"
	fail "worker-replaced ($PIDS_FIRST then $(field "$SECOND" workerPids))"
fi
[ "$(user_texts "$SECOND")" = "READER-FRESH-ONE|READER-FRESH-TWO" ] || fail "stale-read (the second read does not hold the appended turn)"
say "append=seen same_worker=$PIDS_FIRST gap_ms=$GAP user_messages=2"

# ---- 3. a conversation created after the worker started ---------------------------------------------------------
CHECK=new-session
turn reader-fresh-2 "READER-FRESH-NEW" turn-3 || fail "turn-3"
KEY_2="$(session_key reader-fresh-2)" || fail "session-key-2"
THIRD="$(read_session reader-fresh-2 "$KEY_2")" || fail "third-read"
echo "$THIRD" >"$LOG_DIR/third.json"
[ "$(field "$THIRD" status)" = ok ] || fail "third-read-status"
[ "$(user_texts "$THIRD")" = "READER-FRESH-NEW" ] || fail "new-session-content"
[ "$(field "$THIRD" workerPids)" = "$PIDS_FIRST" ] || say "note: the new session was read by another worker process ($(field "$THIRD" workerPids)), the idle limit had passed"
say "new_session=seen"

CHECK=finished
say "passed"
