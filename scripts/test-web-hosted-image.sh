#!/usr/bin/env bash
# Hosted dashboard image smoke (phase 06.4.1, plan 02).
#
# Proves that apps/web/Dockerfile, built with hosted fixture values, produces an
# image that (a) consumes every hosted build arg, (b) serves a signed-out
# /sign-in with 200, a CSP nonce and no-store on port 3000, (c) carries the bun
# server preset, and (d) has the runtime host suffix and the deploy-API origin
# baked into its client assets.
#
# Local only: it contacts no registry and no host. The fixture values are not
# real. Run it from the repository root:
#
#   bash scripts/test-web-hosted-image.sh
set -euo pipefail

fail() {
	echo "hosted image smoke: FAIL $1" >&2
	exit 1
}

RUN_ID="$$-$(date +%s)"
TAG="iforge-web-hosted-smoke:${RUN_ID}"
CONTAINER="iforge-web-hosted-smoke-${RUN_ID}"
BUILD_LOG="$(mktemp)"

cleanup() {
	docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
	docker rmi -f "$TAG" >/dev/null 2>&1 || true
	rm -f "$BUILD_LOG"
}
trap cleanup EXIT

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

CLERK_FIXTURE_KEY="pk_test_c3NyLmNsZXJrLmFjY291bnRzLmRldiQ="
SUFFIX_FIXTURE=".runtime.smoke.invalid"
DEPLOY_HOST_FIXTURE="deploy-api.smoke.invalid"

BUILD_ARGS=(
	"VITE_IFORGE_HOSTED=true"
	"VITE_IFORGE_API_URL=https://cloud-api.smoke.invalid"
	"VITE_IFORGE_DEPLOY_API_URL=https://${DEPLOY_HOST_FIXTURE}"
	"VITE_CLERK_PUBLISHABLE_KEY=${CLERK_FIXTURE_KEY}"
	"VITE_STRIPE_PUBLISHABLE_KEY=pk_test_smoke_fixture"
	"VITE_IFORGE_RUNTIME_HOST_SUFFIXES=${SUFFIX_FIXTURE}"
	"VITE_POSTHOG_TOKEN="
	"VITE_SENTRY_DSN="
)

# BuildKit does not warn about an undeclared --build-arg, so check the
# Dockerfile directly: every name passed must be an ARG of the builder stage.
BUILDER_STAGE="$(awk '/^FROM deps AS builder/{on=1; next} /^FROM /{on=0} on' apps/web/Dockerfile)"
MISSING=""
for pair in "${BUILD_ARGS[@]}"; do
	name="${pair%%=*}"
	printf '%s\n' "$BUILDER_STAGE" | grep -Eq "^ARG ${name}(=.*)?$" || MISSING="${MISSING:+${MISSING} }${name}"
done
if [ -n "$MISSING" ]; then
	fail "build arg not consumed: ${MISSING}"
fi

BUILD_ARG_FLAGS=()
for pair in "${BUILD_ARGS[@]}"; do
	BUILD_ARG_FLAGS+=(--build-arg "$pair")
done

if ! docker build --progress=plain --file apps/web/Dockerfile \
	"${BUILD_ARG_FLAGS[@]}" \
	--tag "$TAG" . >"$BUILD_LOG" 2>&1; then
	tail -n 40 "$BUILD_LOG" >&2
	fail "docker build failed"
fi

# Older builders also print: "One or more build-args [A B] were not consumed".
UNCONSUMED="$(grep -E 'build-args? \[.*\] were not consumed' "$BUILD_LOG" | sed -E 's/.*\[(.*)\].*/\1/' | head -n 1 || true)"
if [ -n "$UNCONSUMED" ]; then
	fail "build arg not consumed: ${UNCONSUMED}"
fi

PORT="$(python3 -I -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"

docker run -d --name "$CONTAINER" \
	-p "127.0.0.1:${PORT}:3000" \
	-e "CLERK_SECRET_KEY=sk_test_smoke_fixture" \
	-e "CLERK_TELEMETRY_DISABLED=1" \
	"$TAG" >/dev/null || fail "docker run failed"

HEADERS="$(mktemp)"
trap 'rm -f "$HEADERS"; cleanup' EXIT
STATUS=""
for _ in $(seq 1 60); do
	STATUS="$(curl -s -o /dev/null -D "$HEADERS" -w '%{http_code}' "http://127.0.0.1:${PORT}/sign-in" || true)"
	[ "$STATUS" = "200" ] && break
	sleep 1
done
if [ "$STATUS" != "200" ]; then
	docker logs "$CONTAINER" 2>&1 | tail -n 30 >&2 || true
	fail "/sign-in answered ${STATUS:-no response}, expected 200"
fi
grep -i '^content-security-policy:' "$HEADERS" | grep -q "'nonce-" || fail "/sign-in has no CSP nonce"
grep -i '^cache-control:' "$HEADERS" | grep -qi 'no-store' || fail "/sign-in is not no-store"

# Preset: nitro.json names it when present, else the entry must use Bun's serve.
if docker exec "$CONTAINER" test -f .output/nitro.json; then
	PRESET_CHECK="nitro.json"
	docker exec "$CONTAINER" grep -Eq '"preset"[[:space:]]*:[[:space:]]*"bun"' .output/nitro.json \
		|| fail "nitro.json does not name the bun preset"
else
	PRESET_CHECK="entry-serve"
	docker exec "$CONTAINER" grep -q 'Bun\.serve\|Bun\b.*serve' .output/server/index.mjs \
		|| fail "server entry does not reference Bun's serve"
fi
echo "hosted image smoke: preset check = ${PRESET_CHECK}" >&2

docker exec "$CONTAINER" grep -rlF -- "$SUFFIX_FIXTURE" .output/public >/dev/null \
	|| fail "runtime host suffix is not baked into the client assets"
docker exec "$CONTAINER" grep -rlF -- "$DEPLOY_HOST_FIXTURE" .output/public >/dev/null \
	|| fail "deploy-API origin is not baked into the client assets"

echo "hosted image smoke: preset=bun sign-in=200 baked=ok"
