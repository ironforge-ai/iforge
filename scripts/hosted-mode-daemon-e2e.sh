#!/usr/bin/env bash
# End-to-end proof of the hosted-mode daemon running as a SECOND container of the runtime image.
#
#   bash scripts/hosted-mode-daemon-e2e.sh openclaw|hermes
#
# What it shows, against a real local backend (no Clerk, no network beyond loopback):
#
#   1. the runtime image is built unchanged and `scripts/check_runtime_image.sh --runtime <runtime>`
#      prints `runtime-image: ok` (ENTRYPOINT/CMD untouched): the OpenClaw leg from
#      docker/iforge-runtime-openclaw.Dockerfile, the Hermes leg (D-07a) from
#      docker/iforge-runtime-hermes.Dockerfile, the pinned Hermes image plus the iforge binary
#   2. `iforge daemon run --auth-token-file ...`, started with only IFORGE_* env, the runtime-state
#      volume and a separate sync volume, and a managed env-bound key holding exactly
#      sessions:write, skills:read and skills:write, uploads the runtime's fixture session:
#      a `sessions` row owned by the agent and a set `agent_environments.last_sync_at`
#   3. the container stays healthy with no auth failure and no restart (a missing scope aborts
#      the whole sync engine), and the key is in no `docker run` argv and no container env
#   4. negative leg (OpenClaw): the same sidecar with one scope fewer (no skills:write) fails auth, so
#      the three-scope set is the minimum and not a guess
#   5. Hermes (D-07a): the sidecar runs with IFORGE_HERMES_APP_ROOT=/opt/hermes so profile discovery is
#      complete (no `profiles.discovery_incomplete` in its log); a second Hermes sidecar without that
#      variable logs `profiles.discovery_incomplete` with `app_root_unavailable` and uploads no session,
#      so discovery is still fail-closed. A second session written in WAL mode by a separate container
#      of the upstream Hermes image while the sidecar runs is uploaded too, and nothing the sidecar
#      created on either volume is owned by anyone but uid 10000
#
# The key reaches the daemon only as a 0600 file on the sync volume, written through a
# `--network none` container's stdin. `--network host` is the one difference from the hosted
# driver's argv (the local backend listens on loopback); IFORGE_SERVE_DEBUG=1 is the one extra
# env (logging only, to learn which read path the adapter takes).
#
# Env:
#   IFORGE_E2E_RUNTIME_IMAGE   use this image (the image of whichever leg runs) instead of building one
#                              (still checked with `check_runtime_image.sh --runtime <runtime>`)
#   TEST_PORT                  local backend port (default 18766)
#   DATABASE_URL               the local Postgres to use (AGENTS.md Local End-to-End default when unset)
#
# Output lines (stdout, grep-able): `hosted-mode-e2e: <runtime> <result>`; failures print
# `hosted-mode-e2e: <runtime> failed (<check>)` and exit 1. Never prints the key.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_DIR="$REPO_ROOT/backend"
RUNTIME="${1:-}"
case "$RUNTIME" in
openclaw | hermes) ;;
*)
	echo "usage: bash scripts/hosted-mode-daemon-e2e.sh openclaw|hermes" >&2
	exit 2
	;;
esac

TEST_PORT="${TEST_PORT:-18766}"
API_ORIGIN="http://127.0.0.1:$TEST_PORT"
HEX="$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
PFX="e2e-sync-$HEX"
LABEL="hosted_mode_e2e_$RUNTIME"
LABEL_NEG="${LABEL}_neg"
LABEL_NOROOT="${LABEL}_noroot"
SCRATCH="$(mktemp -d -t iforge-hosted-mode-e2e.XXXXXX)"
LOG_DIR="/tmp/iforge-hosted-mode-e2e-$RUNTIME-last"
rm -rf "$LOG_DIR"
mkdir -p "$LOG_DIR"
BACKEND_PID=""
SAMPLER_PID=""
FAILED=0
CHECK="setup"

SCOPES_FULL="sessions:write,skills:read,skills:write"
SCOPES_NARROW="sessions:write,skills:read"

say() { echo "hosted-mode-e2e: $RUNTIME $*"; }
fail() {
	FAILED=1
	say "failed ($1)"
	exit 1
}

# Per-runtime facts: uid the sidecar runs as, the adapter's state dir inside the runtime image,
# the fixture the volume is seeded from.
case "$RUNTIME" in
openclaw)
	SYNC_UID=1000
	STATE_MOUNT=/home/node/.openclaw
	FIXTURE_DIR="$REPO_ROOT/packages/cli/tests/fixtures/openclaw/.openclaw"
	# OpenClaw 2026.11.x keeps sessions in agents/<id>/agent/openclaw-agent.sqlite and imports a legacy
	# sessions.json at the gateway's first start (`doctor --fix`). The committed fixture's `acp` block has
	# no backend, which that import refuses, so the e2e drops it from its COPY (the committed file is
	# untouched) and runs the same import the gateway runs, before the sidecar starts.
	prepare_fixture() {
		python3 -I -c '
import json, sys
path = sys.argv[1]
data = json.load(open(path))
for entry in data.values():
	entry.pop("acp", None)
json.dump(data, open(path, "w"))
' "$SEED_SRC/agents/main/sessions/sessions.json"
	}
	runtime_boot_state() {
		docker run --rm --network none --user "$SYNC_UID:$SYNC_UID" -v "$VOL_STATE:$STATE_MOUNT" "$IMAGE" \
			openclaw doctor --fix --non-interactive >"$LOG_DIR/runtime-boot.log" 2>&1 || fail "runtime-boot"
	}
	# The image's own entrypoint and user, `iforge` as the container command.
	SIDECAR_ENTRYPOINT=()
	SIDECAR_EXTRA_ENV=()
	SIDECAR_COMMAND=(iforge daemon run --auth-token-file /var/lib/iforge-sync/auth-token)
	TOKEN_EXTRA_DIRS=""
	# Throwaway containers of the image go through its own entrypoint (tini), `sh -c <script>` as the command.
	THROWAWAY_ENTRYPOINT=()
	THROWAWAY_SHELL=(sh -c)
	;;
hermes)
	SYNC_UID=10000
	STATE_MOUNT=/opt/data
	FIXTURE_DIR="$REPO_ROOT/packages/cli/tests/fixtures/hermes/.hermes"
	# D-07a: the Hermes sidecar runs from the Hermes sidecar image (iforge-runtime-hermes: the pinned Hermes
	# image plus the iforge binary). Its own entrypoint (s6, UID remap, chown of /opt/data) must not run, so
	# the binary is the entrypoint; HERMES_HOME points the adapter at the volume, HOME moves `.iforge`
	# off it onto the sync volume, and IFORGE_HERMES_APP_ROOT points profile discovery at the Hermes app
	# (`/opt/hermes` and its .venv). HERMES_DASHBOARD is never set. The same reason applies to every
	# throwaway container of this image below: `sh` is the entrypoint, not the init.
	HERMES_IMAGE="docker.io/nousresearch/hermes-agent@sha256:d4d5a7ccb8970eb225a094b96e310c3ab72f7ce271d79e9c54e91b5e7bf2bd7b"
	prepare_fixture() { :; }
	runtime_boot_state() {
		# The pinned Hermes image's own layout: /opt/data is 0700 and owned by uid 10000.
		docker run --rm --user 0 --network none -v "$VOL_STATE:/dest" "${THROWAWAY_ENTRYPOINT[@]}" "$IMAGE" "${THROWAWAY_SHELL[@]}" 'chmod 700 /dest' \
			>"$LOG_DIR/runtime-boot.log" 2>&1 || fail "runtime-boot"
	}
	SIDECAR_ENTRYPOINT=(--entrypoint /usr/local/bin/iforge)
	SIDECAR_EXTRA_ENV=(-e HERMES_HOME=/opt/data -e HOME=/var/lib/iforge-sync/home -e IFORGE_HERMES_APP_ROOT=/opt/hermes)
	SIDECAR_COMMAND=(daemon run --auth-token-file /var/lib/iforge-sync/auth-token)
	TOKEN_EXTRA_DIRS="/var/lib/iforge-sync/home"
	THROWAWAY_ENTRYPOINT=(--entrypoint sh)
	THROWAWAY_SHELL=(-c)
	;;
esac

cleanup() {
	local status=$?
	set +e
	trap - EXIT
	[ -n "$SAMPLER_PID" ] && kill "$SAMPLER_PID" 2>/dev/null
	if [ "$FAILED" = 1 ] || [ "$status" != 0 ]; then
		echo "=== hosted-mode-e2e failure (check: $CHECK); logs under $LOG_DIR ===" >&2
		for c in $(docker ps -a --filter "name=$PFX" --format '{{.Names}}' 2>/dev/null); do
			echo "=== docker logs $c (tail 25) ===" >&2
			docker logs --tail 25 "$c" 2>&1 | sed -E 's/iforge_[A-Za-z0-9_-]{8,}/iforge_<redacted>/g' >&2
		done
		echo "=== backend log (tail 25) ===" >&2
		tail -25 "$LOG_DIR/backend.log" 2>/dev/null >&2
	fi
	docker ps -a --filter "name=$PFX" --format '{{.Names}}' 2>/dev/null | xargs -r docker rm -f >/dev/null 2>&1
	docker volume ls -q --filter "name=$PFX" 2>/dev/null | xargs -r docker volume rm -f >/dev/null 2>&1
	[ -n "$BACKEND_PID" ] && kill "$BACKEND_PID" 2>/dev/null
	(cd "$BACKEND_DIR" && pdm run python scripts/seed_serve_test.py --label "$LABEL" --teardown) >/dev/null 2>&1
	(cd "$BACKEND_DIR" && pdm run python scripts/seed_serve_test.py --label "$LABEL_NEG" --teardown) >/dev/null 2>&1
	(cd "$BACKEND_DIR" && pdm run python scripts/seed_serve_test.py --label "$LABEL_NOROOT" --teardown) >/dev/null 2>&1
	rm -rf "$SCRATCH"
	exit "$status"
}
trap cleanup EXIT

command -v docker >/dev/null 2>&1 || fail "docker"
command -v pdm >/dev/null 2>&1 || fail "pdm"

seed() { (cd "$BACKEND_DIR" && pdm run python scripts/seed_serve_test.py "$@" 2>>"$LOG_DIR/seed.stderr.log"); }
seed_field() { sed -n "s/^$1=//p" <<<"$2" | head -1; }

# ---- 1. backend -------------------------------------------------------------------------------
CHECK=backend
# BILLING_GATE_ENABLED=false: the local backend has no billing service, and with the gate on every
# authenticated route answers 503 billing_unavailable (the daemon then exits at boot).
(cd "$BACKEND_DIR" && BILLING_GATE_ENABLED=false exec pdm run uvicorn app.main:app --host 127.0.0.1 --port "$TEST_PORT" --log-level warning) \
	>"$LOG_DIR/backend.log" 2>&1 &
BACKEND_PID=$!
for _ in $(seq 1 40); do
	curl -sf "$API_ORIGIN/health" >/dev/null 2>&1 && break
	sleep 1
done
curl -sf "$API_ORIGIN/health" >/dev/null 2>&1 || fail "backend"

# ---- 2. seed (the managed, env-bound, three-scope key) -----------------------------------------
CHECK=seed
SEED_OUT="$(seed --label "$LABEL" --agent-type "$RUNTIME" --managed-scopes "$SCOPES_FULL")" || fail "seed"
ENV_ID="$(seed_field ENV_ID "$SEED_OUT")"
MANAGED_KEY="$(seed_field MANAGED_RAW_KEY "$SEED_OUT")"
[ -n "$ENV_ID" ] && [ -n "$MANAGED_KEY" ] || fail "seed"

# ---- 3. image -----------------------------------------------------------------------------------
CHECK=image
SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"
json_field() { python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }
CLI_VERSION="$(json_field "$REPO_ROOT/packages/cli/package.json" version)"
if [ -n "${IFORGE_E2E_RUNTIME_IMAGE:-}" ]; then
	IMAGE="$IFORGE_E2E_RUNTIME_IMAGE"
elif [ "$RUNTIME" = hermes ]; then
	IMAGE="iforge-runtime-hermes:e2e-${SHA:0:12}"
	PIN="$REPO_ROOT/config/runtime-image-hermes.json"
	if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
		docker build -q -f "$REPO_ROOT/docker/iforge-runtime-hermes.Dockerfile" \
			--build-arg "HERMES_BASE=$(json_field "$PIN" base_image)" \
			--build-arg "HERMES_VERSION=$(json_field "$PIN" version)" \
			--build-arg "IFORGE_SOURCE_COMMIT=$SHA" \
			--build-arg "IFORGE_CLI_VERSION=$CLI_VERSION" \
			-t "$IMAGE" "$REPO_ROOT" >"$LOG_DIR/build.log" 2>&1 || fail "image-build"
	fi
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
bash "$REPO_ROOT/scripts/check_runtime_image.sh" --runtime "$RUNTIME" "$IMAGE" >"$LOG_DIR/check-image.log" 2>&1 || fail "image"
grep -qx 'runtime-image: ok' "$LOG_DIR/check-image.log" || fail "image"
docker image inspect "$IMAGE" --format 'entrypoint={{json .Config.Entrypoint}} cmd={{json .Config.Cmd}} user={{.Config.User}}
env_names={{range .Config.Env}}{{index (split . "=") 0}} {{end}}' >"$LOG_DIR/image-inspect.txt" 2>/dev/null ||
	docker image inspect "$IMAGE" --format 'entrypoint={{json .Config.Entrypoint}} cmd={{json .Config.Cmd}} user={{.Config.User}}' >"$LOG_DIR/image-inspect.txt"

# ---- 4. volumes: runtime state (fixture + marker) and sync (token) ------------------------------
CHECK=volumes
VOL_STATE="$PFX-state"
VOL_SYNC="$PFX-sync"
docker volume create "$VOL_STATE" >/dev/null
docker volume create "$VOL_SYNC" >/dev/null
SEED_SRC="$SCRATCH/fixture"
mkdir -p "$SEED_SRC"
cp -a "$FIXTURE_DIR/." "$SEED_SRC/"
prepare_fixture
docker run --rm --user 0 --network none -v "$VOL_STATE:/dest" -v "$SEED_SRC:/src:ro" "${THROWAWAY_ENTRYPOINT[@]}" "$IMAGE" \
	"${THROWAWAY_SHELL[@]}" "cp -a /src/. /dest/ && chown -R $SYNC_UID:$SYNC_UID /dest" \
	>"$LOG_DIR/volume-seed.log" 2>&1 || fail "volumes"
runtime_boot_state
# The marker goes in last: everything newer than it was written by the daemon, not by setup.
docker run --rm --user 0 --network none -v "$VOL_STATE:/dest" "${THROWAWAY_ENTRYPOINT[@]}" "$IMAGE" \
	"${THROWAWAY_SHELL[@]}" "touch /dest/.e2e-marker && chown $SYNC_UID:$SYNC_UID /dest/.e2e-marker" \
	>>"$LOG_DIR/volume-seed.log" 2>&1 || fail "volumes"

# The key goes on a --network none writer's stdin only: never argv, never env.
write_token() { # <sync volume> <key>
	printf '%s' "$2" | docker run --rm -i --network none --user 0 -v "$1:/var/lib/iforge-sync" "${THROWAWAY_ENTRYPOINT[@]}" "$IMAGE" \
		"${THROWAWAY_SHELL[@]}" "umask 077; cat > /var/lib/iforge-sync/auth-token; mkdir -p /var/lib/iforge-sync/state $TOKEN_EXTRA_DIRS; chown -R $SYNC_UID:$SYNC_UID /var/lib/iforge-sync" \
		>>"$LOG_DIR/token-write.log" 2>&1
}
CHECK=token
write_token "$VOL_SYNC" "$MANAGED_KEY" || fail "token"

# ---- 5. the sidecar -------------------------------------------------------------------------------
sidecar_argv() { # <name> <sync volume> <env id> [no-app-root] -> sets ARGV
	local extra=() i
	for ((i = 0; i < ${#SIDECAR_EXTRA_ENV[@]}; i++)); do
		# no-app-root drops the `-e IFORGE_HERMES_APP_ROOT=...` pair (the discovery negative check)
		if [ "${4:-}" = no-app-root ] && [ "${SIDECAR_EXTRA_ENV[i]}" = -e ] && [[ "${SIDECAR_EXTRA_ENV[i + 1]:-}" == IFORGE_HERMES_APP_ROOT=* ]]; then
			i=$((i + 1))
			continue
		fi
		extra+=("${SIDECAR_EXTRA_ENV[i]}")
	done
	ARGV=(docker run -d --restart unless-stopped --name "$1" --network host
		--user "$SYNC_UID:$SYNC_UID" --cap-drop ALL --security-opt no-new-privileges
		-v "$VOL_STATE:$STATE_MOUNT" -v "$2:/var/lib/iforge-sync"
		-e IFORGE_RUNTIME_MODE=hosted -e "IFORGE_AGENT_TYPE=$RUNTIME" -e "IFORGE_ENVIRONMENT_ID=$3"
		-e "IFORGE_API_URL=$API_ORIGIN" -e "IFORGE_AUTH_TOKEN_ORIGIN=$API_ORIGIN"
		-e IFORGE_SERVE_MODE=container -e IFORGE_STATE_DIR=/var/lib/iforge-sync/state
		-e IFORGE_SERVE_DEBUG=1 "${extra[@]}"
		--health-cmd 'test -n "$(find /var/lib/iforge-sync/state -name health -mmin -3)"'
		--health-interval 10s --health-retries 3 --health-start-period 60s
		"${SIDECAR_ENTRYPOINT[@]}" "$IMAGE" "${SIDECAR_COMMAND[@]}")
}
CHECK=sidecar
SIDECAR="$PFX"
sidecar_argv "$SIDECAR" "$VOL_SYNC" "$ENV_ID"
printf '%q ' "${ARGV[@]}" >"$LOG_DIR/argv.txt"
echo >>"$LOG_DIR/argv.txt"
"${ARGV[@]}" >/dev/null || fail "sidecar"

mib_of() { # "123.4MiB" | "1.2GiB" | "900KiB" -> integer MiB
	awk -v v="$1" 'BEGIN { n = v + 0; if (v ~ /GiB/) n *= 1024; else if (v ~ /KiB/) n /= 1024; else if (v ~ /kB/) n /= 1024; printf "%d", n + 0.5 }'
}
sample_loop() { # <container> -> max MiB in $LOG_DIR/peak_mem_mib, max pids in $LOG_DIR/peak_pids
	local max=0 maxp=0 line mem pids
	while :; do
		line="$(docker stats --no-stream --format '{{.MemUsage}}|{{.PIDs}}' "$1" 2>/dev/null)" || line=""
		if [ -n "$line" ]; then
			mem="$(mib_of "$(cut -d' ' -f1 <<<"${line%%|*}")")"
			pids="${line##*|}"
			[ "$mem" -gt "$max" ] && max="$mem"
			[[ "$pids" =~ ^[0-9]+$ ]] && [ "$pids" -gt "$maxp" ] && maxp="$pids"
			echo "$max" >"$LOG_DIR/peak_mem_mib"
			echo "$maxp" >"$LOG_DIR/peak_pids"
		fi
		sleep 2
	done
}
sample_loop "$SIDECAR" &
SAMPLER_PID=$!

# ---- 6. poll: rows, heartbeat, health, restarts, auth failures ---------------------------------------
CHECK=sync
SESSIONS=0
LAST_SYNC_AT=none
HEALTH=none
deadline=$((SECONDS + 180))
TOP_TAKEN=0
while [ "$SECONDS" -lt "$deadline" ]; do
	REPORT="$(seed --label "$LABEL" --report || true)"
	SESSIONS="$(seed_field SESSIONS "$REPORT")"
	LAST_SYNC_AT="$(seed_field LAST_SYNC_AT "$REPORT")"
	HEALTH="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$SIDECAR" 2>/dev/null || echo none)"
	if [ "$TOP_TAKEN" = 0 ] && [ -n "$(docker ps -q --filter "name=^$SIDECAR\$")" ]; then
		docker top "$SIDECAR" >"$LOG_DIR/docker-top.txt" 2>&1 || true
		TOP_TAKEN=1
	fi
	if [ "${SESSIONS:-0}" -ge 1 ] && [ "$LAST_SYNC_AT" != none ] && [ "$HEALTH" = healthy ]; then
		break
	fi
	sleep 4
done
docker logs "$SIDECAR" >"$LOG_DIR/sidecar.log" 2>&1 || true
if [ "$RUNTIME" = hermes ] && grep -q 'profiles.discovery_incomplete' "$LOG_DIR/sidecar.log"; then
	# The adapter lists Hermes profiles by running the Hermes app's own Python from its install root;
	# with IFORGE_HERMES_APP_ROOT=/opt/hermes (D-07a) discovery must be complete.
	say "note $(grep -o 'profiles.discovery_incomplete[^}]*' "$LOG_DIR/sidecar.log" | head -1 | tr -d '"')"
	fail "profile-discovery"
fi
{ [ "${SESSIONS:-0}" -ge 1 ] && [ "$LAST_SYNC_AT" != none ]; } || fail "session"
[ "$HEALTH" = healthy ] || fail "health"
RESTARTS="$(docker inspect -f '{{.RestartCount}}' "$SIDECAR")"
[ "$RESTARTS" = 0 ] || fail "restarts"
grep -q 'engine.start' "$LOG_DIR/sidecar.log" || fail "engine-start"
AUTH_FAILURES="$(grep -cE 'engine\.auth_failed| 403' "$LOG_DIR/sidecar.log" || true)"
[ "$AUTH_FAILURES" = 0 ] || fail "auth-failures"
say "session=ok heartbeat=ok health=healthy auth_failures=0 restarts=0"

# ---- 6b. Hermes: a second session written in WAL mode by a separate (Hermes image) container ---------------
if [ "$RUNTIME" = hermes ]; then
	CHECK=wal
	docker image inspect "$HERMES_IMAGE" >/dev/null 2>&1 || docker pull -q "$HERMES_IMAGE" >/dev/null 2>&1 || fail "wal-image"
	WAL_PY='
import sqlite3, time
now = time.time()
db = sqlite3.connect("/opt/data/state.db", timeout=30)
db.execute("PRAGMA journal_mode=WAL")
cols = [r[1] for r in db.execute("PRAGMA table_info(sessions)")]
row = dict(zip(cols, db.execute("SELECT * FROM sessions ORDER BY started_at LIMIT 1").fetchone()))
old_id = row["id"]
row.update(id="s-wal-second", started_at=now - 60, ended_at=now - 30, last_activity_at=now - 30)
db.execute("INSERT INTO sessions (%s) VALUES (%s)" % (",".join(cols), ",".join("?" * len(cols))), [row[c] for c in cols])
mcols = [r[1] for r in db.execute("PRAGMA table_info(messages)") if r[1] != "id"]
rows = db.execute("SELECT %s FROM messages WHERE session_id = ? ORDER BY id" % ",".join(mcols), (old_id,)).fetchall()
for i, values in enumerate(rows):
	m = dict(zip(mcols, values))
	m.update(session_id="s-wal-second", timestamp=now - 60 + i)
	db.execute("INSERT INTO messages (%s) VALUES (%s)" % (",".join(mcols), ",".join("?" * len(mcols))), [m[c] for c in mcols])
db.commit()
print("wal-writer committed", db.execute("PRAGMA journal_mode").fetchone()[0], len(rows), "messages")
time.sleep(5)
'
	BEFORE_WAL="$SESSIONS"
	docker run --rm --network none --user 10000:10000 --entrypoint /opt/hermes/.venv/bin/python3 \
		-v "$VOL_STATE:/opt/data" "$HERMES_IMAGE" -c "$WAL_PY" >"$LOG_DIR/wal-writer.log" 2>&1 || fail "wal-writer"
	wal_deadline=$((SECONDS + 120))
	WAL_OK=0
	while [ "$SECONDS" -lt "$wal_deadline" ]; do
		REPORT="$(seed --label "$LABEL" --report || true)"
		if [ "$(seed_field SESSIONS "$REPORT")" -ge $((BEFORE_WAL + 1)) ]; then
			WAL_OK=1
			break
		fi
		sleep 4
	done
	[ "$WAL_OK" = 1 ] || fail "wal"
	say "wal_second_session=ok"
fi

kill "$SAMPLER_PID" 2>/dev/null || true
SAMPLER_PID=""
PEAK_MEM="$(cat "$LOG_DIR/peak_mem_mib" 2>/dev/null || echo 0)"
PEAK_PIDS="$(cat "$LOG_DIR/peak_pids" 2>/dev/null || echo 0)"

# ---- 7. what the daemon wrote into the runtime volume; the key is nowhere in inspect ---------------------
CHECK=runtime-writes
docker run --rm --user 0 --network none -v "$VOL_STATE:/state:ro" "${THROWAWAY_ENTRYPOINT[@]}" "$IMAGE" \
	"${THROWAWAY_SHELL[@]}" 'cd /state && find . -newer .e2e-marker -type f | sort' >"$LOG_DIR/runtime-writes.txt" 2>/dev/null || fail "runtime-writes"
RUNTIME_WRITES="$(grep -c . "$LOG_DIR/runtime-writes.txt" || true)"
say "peak_mem_mib=$PEAK_MEM runtime_writes=$RUNTIME_WRITES"
say "peak_pids=$PEAK_PIDS"

CHECK=token-leak
docker inspect "$SIDECAR" --format '{{json .Config.Env}} {{json .Args}} {{json .Config.Cmd}} {{json .Path}}' >"$SCRATCH/inspect.txt"
grep -qF -- "$MANAGED_KEY" "$SCRATCH/inspect.txt" && fail "token-leak"
grep -qF -- "$MANAGED_KEY" "$LOG_DIR/sidecar.log" && fail "token-leak"
grep -qF -- "$MANAGED_KEY" "$LOG_DIR/argv.txt" && fail "token-leak"

# ---- 7b. Hermes: nothing the sidecar created may be root-owned (RESEARCH Pitfall 3) ---------------------------
if [ "$RUNTIME" = hermes ]; then
	CHECK=ownership
	docker run --rm --user 0 --network none -v "$VOL_STATE:/state:ro" -v "$VOL_SYNC:/sync:ro" "${THROWAWAY_ENTRYPOINT[@]}" "$IMAGE" \
		"${THROWAWAY_SHELL[@]}" 'find /state /sync -not -user 10000 -not -name .e2e-marker' >"$LOG_DIR/ownership.txt" 2>&1 || fail "ownership"
	[ ! -s "$LOG_DIR/ownership.txt" ] || fail "ownership"
fi

# ---- 8. negative leg: one scope fewer fails auth ---------------------------------------------------------
if [ "$RUNTIME" = hermes ]; then
	# The scope set is runtime-independent and was proven on the OpenClaw leg. The Hermes negative check is
	# the app-root one: without IFORGE_HERMES_APP_ROOT discovery is incomplete and fails closed (D-07a).
	CHECK=discovery-fail-closed
	docker stop "$SIDECAR" >/dev/null || fail "discovery-fail-closed"
	SEED_NOROOT="$(seed --label "$LABEL_NOROOT" --agent-type "$RUNTIME" --managed-scopes "$SCOPES_FULL")" || fail "discovery-fail-closed"
	NOROOT_ENV="$(seed_field ENV_ID "$SEED_NOROOT")"
	NOROOT_KEY="$(seed_field MANAGED_RAW_KEY "$SEED_NOROOT")"
	[ -n "$NOROOT_ENV" ] && [ -n "$NOROOT_KEY" ] || fail "discovery-fail-closed"
	VOL_SYNC_NOROOT="$PFX-noroot-sync"
	docker volume create "$VOL_SYNC_NOROOT" >/dev/null
	write_token "$VOL_SYNC_NOROOT" "$NOROOT_KEY" || fail "discovery-fail-closed"
	SIDECAR_NOROOT="$PFX-noroot"
	sidecar_argv "$SIDECAR_NOROOT" "$VOL_SYNC_NOROOT" "$NOROOT_ENV" no-app-root
	printf '%q ' "${ARGV[@]}" >"$LOG_DIR/argv-noroot.txt"
	echo >>"$LOG_DIR/argv-noroot.txt"
	if grep -q 'IFORGE_HERMES_APP_ROOT' "$LOG_DIR/argv-noroot.txt"; then fail "discovery-fail-closed"; fi
	"${ARGV[@]}" >/dev/null || fail "discovery-fail-closed"
	noroot_deadline=$((SECONDS + 90))
	NOROOT_SEEN=0
	while [ "$SECONDS" -lt "$noroot_deadline" ]; do
		if docker logs "$SIDECAR_NOROOT" 2>&1 | grep 'profiles.discovery_incomplete' | grep -q 'app_root_unavailable'; then
			NOROOT_SEEN=1
			break
		fi
		sleep 2
	done
	docker logs "$SIDECAR_NOROOT" >"$LOG_DIR/sidecar-noroot.log" 2>&1 || true
	[ "$NOROOT_SEEN" = 1 ] || fail "discovery-fail-closed"
	# After the log line, give the engine a few sync cycles and require that this agent still has no session.
	sleep 12
	NOROOT_REPORT="$(seed --label "$LABEL_NOROOT" --report || true)"
	[ "$(seed_field SESSIONS "$NOROOT_REPORT")" = 0 ] || fail "discovery-fail-closed"
	if grep -qF -- "$NOROOT_KEY" "$LOG_DIR/sidecar-noroot.log" "$LOG_DIR/argv-noroot.txt"; then fail "token-leak"; fi
	docker run --rm --user 0 --network none -v "$VOL_STATE:/state:ro" -v "$VOL_SYNC:/sync:ro" -v "$VOL_SYNC_NOROOT:/sync2:ro" \
		"${THROWAWAY_ENTRYPOINT[@]}" "$IMAGE" "${THROWAWAY_SHELL[@]}" 'find /state /sync /sync2 -not -user 10000 -not -name .e2e-marker' \
		>"$LOG_DIR/ownership-noroot.txt" 2>&1 || fail "ownership"
	[ ! -s "$LOG_DIR/ownership-noroot.txt" ] || fail "ownership"
	docker rm -f "$SIDECAR_NOROOT" >/dev/null
	docker start "$SIDECAR" >/dev/null || fail "discovery-fail-closed"
	[ "$(docker inspect -f '{{.State.Running}}' "$SIDECAR")" = true ] || fail "discovery-fail-closed"
	say "discovery=complete negative=app_root_unavailable"
	CHECK=done
	say "passed"
	exit 0
fi
CHECK=negative
docker rm -f "$SIDECAR" >/dev/null
SEED_NEG="$(seed --label "$LABEL_NEG" --agent-type "$RUNTIME" --managed-scopes "$SCOPES_NARROW")" || fail "negative"
NEG_ENV="$(seed_field ENV_ID "$SEED_NEG")"
NEG_KEY="$(seed_field MANAGED_RAW_KEY "$SEED_NEG")"
[ -n "$NEG_ENV" ] && [ -n "$NEG_KEY" ] || fail "negative"
VOL_SYNC_NEG="$PFX-negsync"
docker volume create "$VOL_SYNC_NEG" >/dev/null
write_token "$VOL_SYNC_NEG" "$NEG_KEY" || fail "negative"
SIDECAR_NEG="$PFX-neg"
sidecar_argv "$SIDECAR_NEG" "$VOL_SYNC_NEG" "$NEG_ENV"
"${ARGV[@]}" >/dev/null || fail "negative"
neg_deadline=$((SECONDS + 60))
NEG_SEEN=0
while [ "$SECONDS" -lt "$neg_deadline" ]; do
	if docker logs "$SIDECAR_NEG" 2>&1 | grep -qE 'engine\.auth_failed| 403'; then
		NEG_SEEN=1
		break
	fi
	sleep 2
done
docker logs "$SIDECAR_NEG" >"$LOG_DIR/sidecar-negative.log" 2>&1 || true
[ "$NEG_SEEN" = 1 ] || fail "negative"
say "negative=auth_failed"

CHECK=done
say "passed"
