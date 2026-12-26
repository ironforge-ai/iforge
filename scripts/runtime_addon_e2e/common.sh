# shellcheck shell=bash
# Shared parts of scripts/runtime-addon-e2e.sh. Sourced, never run. Needs REPO_ROOT, E2E_DIR,
# IMAGE_OPENCLAW and IMAGE_HERMES (empty unless a built image was given).
#
# A scenario file runtime_addon_e2e/NAME.sh defines NAME_scenarios and uses:
#   runtime_image RUNTIME             sets IMAGE[RUNTIME]: the given image, or thin_image
#   start_runtime RUNTIME [ORIGIN KEY]  a fresh runtime with its host's settings, its backend and
#                                     MCP server at ORIGIN (the fakes unless said otherwise)
#   stop_runtime RUNTIME
#   send_turn RUNTIME SESSION MESSAGE [REPLY]  one turn; 0 when the reply holds REPLY
#   hermes_chat STEP...               the dashboard chat's gateway (platform `tui`): each STEP is
#                                     a message, /new, /compress or rpc:{"method":..,"params":..}
#   runtime_exec RUNTIME CMD...       a command in the runtime, as the user it runs as
#   runtime_logs RUNTIME              the container's output and the runtime's log files
#   fake_control JSON, fake_reset     see fake_services.py for the settings
#   log_mark, fake_log                how many requests the fakes have seen; all of them
#   log_check MARK [ARG...] <<'PY'    Python over the requests since MARK: entries, model, turns
#                                     (model requests that offer tools), recalls, creates, calls
#                                     (MCP tools/call params), rpc_methods, args, refuse(why)
# Also FAKE_ORIGIN, FAKE_AGENT_KEY, TENANT_KEY, USER_KEY, say, fail, CHECK and LOG_DIR.
# A runtime is `openclaw` or `hermes`. Every container, network, volume and image this run makes
# is removed on exit.

BACKEND_DIR="$REPO_ROOT/backend"
VENV_PYTHON="$BACKEND_DIR/.venv/bin/python"
# Every container, network, volume and image this run makes carries this prefix.
PFX="addon-e2e-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
SCRATCH="$(mktemp -d -t iforge-addon-e2e.XXXXXX)"
LOG_DIR="$SCRATCH/logs"
mkdir -p "$LOG_DIR" "$SCRATCH/backend"
chmod 700 "$SCRATCH"
CHECK="setup"
FAILED=0
BACKEND_PID=""
BACKEND_ENV=()
FAKE_PID=""
NETWORK="$PFX-net"
HOST_IP=""
BACKEND_ORIGIN=""
FAKE_ORIGIN=""
DB_URL=""
TENANT_KEY=""
USER_KEY=""
# What a runtime holds when its backend is the fakes: obviously fake, as is the model's key.
FAKE_AGENT_KEY="iforge_e2e-fake-agent-key"
FAKE_REPLY="ADDON-E2E-CANNED-REPLY"

# The add-on of each runtime: its directory here, its place in the image, the pin of its base.
declare -A ADDON_SOURCE=(
	[openclaw]=docker/runtime-plugins/openclaw
	[hermes]=docker/runtime-plugins/hermes/iforge
)
declare -A ADDON_DEST=(
	[openclaw]=/opt/iforge-openclaw-plugin/
	[hermes]=/opt/hermes/plugins/memory/iforge/
)
declare -A BASE_PIN=(
	[openclaw]=config/runtime-image.json
	[hermes]=config/runtime-image-hermes.json
)
declare -A IMAGE=()

OPENCLAW_STATE=/home/node/.openclaw
OPENCLAW_PORT=18789
HERMES_STATE=/opt/data

say() { echo "addon-e2e: $*"; }
fail() {
	FAILED=1
	say "failed ($1)"
	exit 1
}

redact() {
	sed -E -e 's/iforge_[A-Za-z0-9_-]{8,}/iforge_<redacted>/g' -e 's/(Bearer )[A-Za-z0-9._-]+/\1<redacted>/g'
}

cleanup() {
	local status=$? name log
	set +e
	trap - EXIT INT TERM
	if [ "$FAILED" = 1 ] || [ "$status" != 0 ]; then
		echo "=== addon-e2e failure (check: $CHECK) ===" >&2
		for log in "$LOG_DIR"/*.log; do
			[ -s "$log" ] || continue
			echo "=== ${log##*/} (tail 20) ===" >&2
			tail -n 20 "$log" | cut -c1-600 | redact >&2
		done
		for name in $(docker ps -a --filter "name=$PFX" --format '{{.Names}}' 2>/dev/null); do
			echo "=== docker logs $name (tail 30) ===" >&2
			docker logs --tail 30 "$name" 2>&1 | redact >&2
		done
	fi
	if [ -n "$BACKEND_PID" ]; then
		kill -CONT "$BACKEND_PID" 2>/dev/null
		kill "$BACKEND_PID" 2>/dev/null
		wait "$BACKEND_PID" 2>/dev/null
	fi
	if [ -n "$FAKE_PID" ]; then
		kill "$FAKE_PID" 2>/dev/null
		wait "$FAKE_PID" 2>/dev/null
	fi
	docker ps -a --filter "name=$PFX" --format '{{.Names}}' 2>/dev/null | xargs -r docker rm -f -v >/dev/null 2>&1
	docker volume ls -q --filter "name=$PFX" 2>/dev/null | xargs -r docker volume rm -f >/dev/null 2>&1
	docker network ls -q --filter "name=$PFX" 2>/dev/null | xargs -r docker network rm >/dev/null 2>&1
	docker images --format '{{.Repository}}:{{.Tag}}' --filter "reference=$PFX-*" 2>/dev/null |
		xargs -r docker image rm >/dev/null 2>&1
	if [ -n "${ADDON_E2E_LOG_DIR:-}" ]; then
		mkdir -p "$ADDON_E2E_LOG_DIR" && cp "$LOG_DIR"/* "$ADDON_E2E_LOG_DIR"/ 2>/dev/null
	fi
	rm -rf "${SCRATCH:?}"
	exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

require_tools() {
	CHECK=tools
	command -v docker >/dev/null 2>&1 || fail "docker"
	command -v python3 >/dev/null 2>&1 || fail "python3"
	command -v curl >/dev/null 2>&1 || fail "curl"
}

json_field() { python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }
random_hex() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }
free_port() {
	python3 -I -c 'import socket, sys; s = socket.socket(); s.bind((sys.argv[1], 0)); print(s.getsockname()[1])' "$1"
}

make_network() {
	CHECK=network
	docker network create --internal "$NETWORK" >/dev/null || fail "network"
	HOST_IP="$(docker network inspect "$NETWORK" --format '{{(index .IPAM.Config 0).Gateway}}')"
	[ -n "$HOST_IP" ] || fail "network"
}

# --- the images ---------------------------------------------------------------------------------

has_addon() {
	local dir="$REPO_ROOT/${ADDON_SOURCE[$1]}"
	[ -d "$dir" ] && [ -n "$(find "$dir" -type f)" ]
}

# A thin test image: the pinned base plus the add-on directory at its place, root-owned with mode
# 0644 files in 0755 directories whatever the checkout's umask gave them.
thin_image() {
	local runtime="$1" source="${2:-$REPO_ROOT/${ADDON_SOURCE[$1]}}" context="$SCRATCH/$1-image"
	CHECK="$runtime-image"
	[ -d "$source" ] || fail "no add-on files for $runtime"
	rm -rf "${context:?}"
	mkdir -p "$context/addon"
	cp -R "$source/." "$context/addon/"
	printf 'FROM %s\nCOPY --chown=root:root --chmod=u=rwX,go=rX addon/ %s\n' \
		"$(json_field "$REPO_ROOT/${BASE_PIN[$runtime]}" base_image)" "${ADDON_DEST[$runtime]}" \
		>"$context/Dockerfile"
	IMAGE[$runtime]="$PFX-$runtime-image:test"
	DOCKER_BUILDKIT=1 docker build -q -t "${IMAGE[$runtime]}" "$context" >"$LOG_DIR/$runtime-build.log" 2>&1 ||
		fail "$runtime-image"
}

runtime_image() {
	local given
	case "$1" in
	openclaw) given="$IMAGE_OPENCLAW" ;;
	hermes) given="$IMAGE_HERMES" ;;
	*) fail "unknown runtime $1" ;;
	esac
	if [ -n "$given" ]; then
		# Only a local image: `docker run` would pull a mistyped name from a registry.
		docker image inspect "$given" >/dev/null 2>&1 || fail "no local image $given"
		IMAGE[$1]="$given"
	elif [ -z "${IMAGE[$1]:-}" ]; then
		thin_image "$1"
	fi
}

# --- the real local backend ---------------------------------------------------------------------

# The backend and its scripts get exactly this environment and run outside the checkout, so no
# developer .env file and no real key can reach them. The keys are random and die with the run.
set_backend_env() {
	BACKEND_ENV=(
		PATH="$PATH" HOME="$SCRATCH/backend" PYTHONPATH="$BACKEND_DIR"
		DATABASE_URL="$DB_URL"
		ENCRYPTION_KEY="$(random_hex)" VAULT_ENCRYPTION_KEY="$(random_hex)"
		MEMORY_EMBEDDING_MODE=api MEMORY_EMBEDDING_API_KEY=
		BILLING_GATE_ENABLED=false PLUGIN_CATALOG_SYNC_ENABLED=false
	)
}
backend_python() { (cd "$SCRATCH/backend" && env -i "${BACKEND_ENV[@]}" "$VENV_PYTHON" "$@"); }

start_database() {
	CHECK=database
	[ -x "$VENV_PYTHON" ] || fail "backend-venv: run 'uv sync' in backend/"
	if [ -n "${DATABASE_URL:-}" ]; then
		DB_URL="$DATABASE_URL"
	else
		local image container="$PFX-postgres" port
		image="$(head -n 1 "$REPO_ROOT/config/postgres-image.txt")"
		# A name (`all`) can ask for a second database: each gets an empty one.
		docker rm -f -v "$container" >/dev/null 2>&1 || true
		docker run -d --name "$container" -p 127.0.0.1::5432 \
			--tmpfs /var/lib/postgresql:rw,nosuid,nodev,noexec,size=1g \
			-e POSTGRES_DB=iforge_addon -e POSTGRES_USER=iforge -e POSTGRES_PASSWORD=addon-e2e-fake \
			"$image" >"$LOG_DIR/database-run.log" 2>&1 || fail "database"
		for _ in $(seq 1 60); do
			# TCP only: the image's first-start server listens on the socket alone.
			docker exec "$container" pg_isready -h 127.0.0.1 -U iforge -d iforge_addon >/dev/null 2>&1 && break
			sleep 1
		done
		docker exec "$container" pg_isready -h 127.0.0.1 -U iforge -d iforge_addon >/dev/null 2>&1 || fail "database"
		port="$(docker port "$container" 5432/tcp | head -n 1 | sed 's/.*://')"
		DB_URL="postgresql+asyncpg://iforge:addon-e2e-fake@127.0.0.1:$port/iforge_addon"
	fi
	set_backend_env
	backend_python -m alembic -c "$BACKEND_DIR/alembic.ini" upgrade head >"$LOG_DIR/migrate.log" 2>&1 ||
		fail "migrate"
}

seed_field() { sed -n "s/^$1=//p" <<<"$2" | head -n 1; }

# The real backend on the isolated network's host address, seeded with one owner: a user key and
# the scoped, environment-bound key a hosted runtime holds.
start_backend() {
	CHECK=backend
	local port seed
	port="$(free_port "$HOST_IP")"
	BACKEND_ORIGIN="http://$HOST_IP:$port"
	(
		cd "$SCRATCH/backend" || exit 1
		exec env -i "${BACKEND_ENV[@]}" "$VENV_PYTHON" -m uvicorn --app-dir "$BACKEND_DIR" app.main:app \
			--host "$HOST_IP" --port "$port"
	) >"$LOG_DIR/backend.log" 2>&1 &
	BACKEND_PID=$!
	for _ in $(seq 1 60); do
		curl -sf --max-time 2 "$BACKEND_ORIGIN/health" >/dev/null 2>&1 && break
		sleep 1
	done
	curl -sf --max-time 2 "$BACKEND_ORIGIN/health" >/dev/null 2>&1 || fail "backend"

	CHECK=seed
	seed="$(backend_python "$BACKEND_DIR/scripts/seed_serve_test.py" \
		--label "${PFX//-/_}" --agent-type openclaw \
		--managed-scopes connectors:read,connectors:invoke,memories:read,memories:write \
		2>>"$LOG_DIR/seed.log")" || fail "seed"
	USER_KEY="$(seed_field USER_RAW_KEY "$seed")"
	TENANT_KEY="$(seed_field MANAGED_RAW_KEY "$seed")"
	{ [ -n "$USER_KEY" ] && [ -n "$TENANT_KEY" ]; } || fail "seed"
}

# POST one memory as the owner. The key goes to curl on stdin, never in an argument.
create_memory() {
	local content="$1" category="$2"
	printf 'Authorization: Bearer %s\n' "$USER_KEY" |
		curl -sSf --max-time 20 -H @- -H 'Content-Type: application/json' \
			--data "$(python3 -I -c 'import json, sys; print(json.dumps({"content": sys.argv[1], "category": sys.argv[2], "source": "manual"}))' "$content" "$category")" \
			"$BACKEND_ORIGIN/v1/memories" >"$LOG_DIR/create-memory.log" 2>&1
}

# --- the fakes ----------------------------------------------------------------------------------

start_fakes() {
	CHECK=fakes
	local port
	port="$(free_port "$HOST_IP")"
	FAKE_ORIGIN="http://$HOST_IP:$port"
	python3 -I "$E2E_DIR/fake_services.py" --host "$HOST_IP" --port "$port" \
		--log "$LOG_DIR/fake-requests.jsonl" >"$LOG_DIR/fakes.log" 2>&1 &
	FAKE_PID=$!
	for _ in $(seq 1 20); do
		curl -sf --max-time 2 "$FAKE_ORIGIN/v1/models" >/dev/null 2>&1 && break
		sleep 0.5
	done
	curl -sf --max-time 2 "$FAKE_ORIGIN/v1/models" >/dev/null 2>&1 || fail "fakes"
}

fake_control() {
	curl -sSf --max-time 5 -X POST --data-binary "$1" "$FAKE_ORIGIN/control" >/dev/null ||
		fail "fake-control"
}
fake_reset() { fake_control '{"reset": true}'; }
fake_log() { curl -sSf --max-time 20 "$FAKE_ORIGIN/log"; }
log_mark() {
	fake_log | python3 -I -c 'import json, sys; print(len(json.load(sys.stdin)["entries"]))'
}

log_check() {
	local mark="$1" code
	shift
	code="$(cat)"
	fake_log >"$SCRATCH/fake-log.json" || fail "fake-log"
	python3 -I -c '
import json, sys

with open(sys.argv[1], encoding="utf-8") as handle:
    entries = json.load(handle)["entries"][int(sys.argv[2]) :]
args = sys.argv[4:]
model = [e for e in entries if e["service"] == "model"]
turns = [e for e in model if e["tools"]]
recalls = [e for e in entries if e["service"] == "backend" and e["path"].endswith("/recall")]
creates = [e for e in entries if e["service"] == "backend" and e["path"] == "/v1/memories"]
rpcs = [e["body"] for e in entries if e["service"] == "mcp" and e["body"]]
rpc_methods = [b.get("method") for b in rpcs]
calls = [b["params"] for b in rpcs if b.get("method") == "tools/call"]


def refuse(reason):
    print(f"request check: {reason} ({len(entries)} request(s) seen)")
    for e in entries:
        said = e.get("user", e["body"] if e["service"] != "model" else "")
        print(" ", e["service"], e["method"], e["path"], e["status"], repr(str(said)[-200:]))
    sys.exit(1)


if not entries:
    refuse("nothing was recorded")
exec(compile(sys.argv[3], "scenario", "exec"))
' "$SCRATCH/fake-log.json" "$mark" "$code" "$@"
}

# --- the runtimes -------------------------------------------------------------------------------

runtime_container() { echo "$PFX-$1"; }

stop_runtime() {
	docker rm -f -v "$(runtime_container "$1")" >/dev/null 2>&1 || true
	docker volume rm -f "$PFX-$1-state" >/dev/null 2>&1 || true
}

# The config a hosted OpenClaw is given (gateway, MCP server, the add-on's plugin block), with the
# fake model as its provider. The key is in the writer's environment and then on the stdin of
# `config patch`, in no argument.
openclaw_config() {
	ADDON_KEY="$2" python3 -I -c '
import json, os, sys

backend, model = sys.argv[1], sys.argv[2]
print(json.dumps({
    "gateway": {"mode": "local", "port": 18789, "bind": "lan",
                "auth": {"mode": "token", "token": "e2e-dummy-gateway-token"},
                "controlUi": {"allowedOrigins": ["https://addon-e2e.invalid"],
                              "dangerouslyAllowHostHeaderOriginFallback": False}},
    "models": {"mode": "merge", "providers": {"openrouter": {
        "auth": "api-key", "apiKey": "sk-e2e-dummy", "api": "openai-completions",
        "baseUrl": model + "/v1", "models": [{"id": "stub/canned", "name": "stub/canned"}]}}},
    "agents": {"defaults": {"model": {"primary": "openrouter/stub/canned"}}},
    "mcp": {"servers": {"iforge": {
        "url": backend + "/v1/mcp/clawdi", "transport": "streamable-http",
        "headers": {"Authorization": "Bearer " + os.environ["ADDON_KEY"]},
        "requestTimeoutMs": 10000}}},
    "plugins": {"load": {"paths": ["/opt/iforge-openclaw-plugin"]},
                "entries": {"iforge": {"enabled": True, "hooks": {"allowConversationAccess": True}}}},
}))' "$1" "$FAKE_ORIGIN"
}

openclaw_healthy() {
	docker exec "$1" node -e \
		"fetch('http://127.0.0.1:$OPENCLAW_PORT/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" \
		2>/dev/null
}

openclaw_start() {
	local origin="$1" key="$2" container volume="$PFX-openclaw-state"
	container="$(runtime_container openclaw)"
	CHECK=openclaw-config
	openclaw_config "$origin" "$key" | docker run --rm -i --name "$PFX-openclaw-config" --network none \
		-v "$volume:$OPENCLAW_STATE" "${IMAGE[openclaw]}" node openclaw.mjs config patch --stdin \
		>"$LOG_DIR/openclaw-config.log" 2>&1 || fail "openclaw-config"
	CHECK=openclaw-gateway
	docker run -d --name "$container" --network "$NETWORK" -v "$volume:$OPENCLAW_STATE" \
		"${IMAGE[openclaw]}" node openclaw.mjs gateway run >/dev/null || fail "openclaw-gateway"
	for _ in $(seq 1 90); do
		openclaw_healthy "$container" && break
		sleep 2
	done
	openclaw_healthy "$container" || fail "openclaw-gateway-health"
}

# The settings a hosted Hermes is given: the provider (here the fake model), and the four that
# choose the iforge add-on, leave the iforge tools direct and turn off the hosted connectors.
# shellcheck disable=SC2016  # expanded inside the container
HERMES_SETTINGS='set -eu
umask 077
hermes config set model.provider custom
hermes config set model.base_url "$1"
hermes config set model.api_key sk-e2e-dummy
hermes config set model.default stub/canned
hermes config set memory.provider iforge
hermes config set tools.connectors.enabled false
hermes config set tools.tool_search.enabled off
hermes config set agent.disabled_toolsets "[\"connections\"]"
'
# The MCP server, written as a host writes it: by the image's own config writer, the key on stdin.
HERMES_MCP='import sys
from hermes_cli.config import read_raw_config, save_config

key = sys.stdin.readline().rstrip("\n")
config = read_raw_config()
config.setdefault("mcp_servers", dict())["iforge"] = dict(
    url=sys.argv[1], headers=dict(Authorization="Bearer " + key)
)
save_config(config)'

hermes_running() {
	local status
	status="$(docker exec "$(runtime_container hermes)" hermes gateway status 2>&1)" || return 1
	[[ "$status" == *"Gateway is running"* ]]
}

hermes_wait() {
	for _ in $(seq 1 60); do
		hermes_running && return 0
		sleep 2
	done
	return 1
}

hermes_start() {
	local origin="$1" key="$2" container volume="$PFX-hermes-state"
	container="$(runtime_container hermes)"
	CHECK=hermes-config
	docker run --rm --name "$PFX-hermes-config" --network none -v "$volume:$HERMES_STATE" \
		"${IMAGE[hermes]}" sh -c "$HERMES_SETTINGS" sh "$FAKE_ORIGIN/v1" \
		>"$LOG_DIR/hermes-config.log" 2>&1 || fail "hermes-config"
	CHECK=hermes-gateway
	docker run -d --name "$container" --network "$NETWORK" -v "$volume:$HERMES_STATE" \
		"${IMAGE[hermes]}" gateway run >/dev/null || fail "hermes-gateway"
	hermes_wait || fail "hermes-gateway-running"
	CHECK=hermes-mcp
	printf '%s\n' "$key" | docker exec -i -u hermes -e HOME="$HERMES_STATE" "$container" \
		/opt/hermes/.venv/bin/python3 -c "$HERMES_MCP" "$origin/v1/mcp/clawdi" \
		>"$LOG_DIR/hermes-mcp.log" 2>&1 || fail "hermes-mcp"
}

start_runtime() {
	local runtime="$1" origin="${2:-$FAKE_ORIGIN}" key="${3:-$FAKE_AGENT_KEY}"
	runtime_image "$runtime"
	stop_runtime "$runtime"
	CHECK="$runtime-volume"
	docker volume create "$PFX-$runtime-state" >/dev/null || fail "$runtime-volume"
	"${runtime}_start" "$origin" "$key"
}

send_turn() {
	local runtime="$1" session="$2" message="$3" reply="${4:-$FAKE_REPLY}" log
	log="$LOG_DIR/$runtime-$session.log"
	case "$runtime" in
	openclaw)
		timeout 150 docker exec "$(runtime_container openclaw)" node openclaw.mjs agent \
			--session-id "$session" --message "$message" --timeout 90 >"$log" 2>&1 || return 1
		;;
	hermes)
		# A one-shot turn has a conversation of its own; SESSION only names its log.
		timeout 150 docker exec "$(runtime_container hermes)" hermes -z "$message" >"$log" 2>&1 ||
			return 1
		;;
	*) fail "unknown runtime $runtime" ;;
	esac
	grep -qF "$reply" "$log"
}

# The chat gateway wants the state directory to itself, so the supervised gateway rests meanwhile.
# Prints what each step answered, one line or more each.
hermes_chat() {
	local container status=0
	container="$(runtime_container hermes)"
	docker exec "$container" hermes gateway stop >"$LOG_DIR/hermes-gateway-stop.log" 2>&1 || return 1
	for _ in $(seq 1 30); do
		hermes_running || break
		sleep 1
	done
	timeout 300 docker exec -i -u hermes -e HOME="$HERMES_STATE" "$container" \
		/opt/hermes/.venv/bin/python3 - "$@" <"$E2E_DIR/hermes_chat.py" \
		2>"$LOG_DIR/hermes-chat-driver.log" || status=$?
	docker exec "$container" hermes gateway start >"$LOG_DIR/hermes-gateway-start.log" 2>&1 || return 1
	hermes_wait || return 1
	return "$status"
}

runtime_exec() {
	local runtime="$1"
	shift
	case "$runtime" in
	hermes) docker exec -i -u hermes -e HOME="$HERMES_STATE" "$(runtime_container hermes)" "$@" ;;
	*) docker exec -i "$(runtime_container "$runtime")" "$@" ;;
	esac
}

runtime_logs() {
	local runtime="$1" directories
	case "$runtime" in
	openclaw) directories="/tmp/openclaw $OPENCLAW_STATE/logs" ;;
	hermes) directories="$HERMES_STATE/logs" ;;
	*) fail "unknown runtime $runtime" ;;
	esac
	docker logs "$(runtime_container "$runtime")" 2>&1
	runtime_exec "$runtime" sh -c \
		"for d in $directories; do [ ! -d \"\$d\" ] || find \"\$d\" -type f -exec cat {} +; done"
}
