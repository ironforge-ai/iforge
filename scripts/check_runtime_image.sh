#!/usr/bin/env bash
# Prove what is inside a tenant runtime image (06.5-28, D-27).
#
#   bash scripts/check_runtime_image.sh IMAGE_REF [--expect-revision SHA]
#
# IMAGE_REF is an iforge-runtime-openclaw image built from docker/iforge-runtime-openclaw.Dockerfile.
# Checks, in order, each one a stop when it fails: the revision label (equal to SHA when given), the
# four labels, `iforge --version` equal to packages/cli's version and to its label, the base-digest
# label equal to config/runtime-image.json, `node openclaw.mjs --version` equal to the base's, and the
# runtime contract (User, WorkingDir, Entrypoint, Cmd, Healthcheck) equal to the base's.
# Prints `runtime-image: ok` when all pass, else `runtime-image: failed (<check>)` and exits 1.
set -euo pipefail

usage() {
	echo "usage: bash scripts/check_runtime_image.sh IMAGE_REF [--expect-revision SHA]" >&2
	exit 2
}

image=""
expect=""
while [ "$#" -gt 0 ]; do
	case "$1" in
	--expect-revision)
		[ "$#" -ge 2 ] || usage
		expect="$2"
		shift 2
		;;
	-*) usage ;;
	*)
		[ -z "$image" ] || usage
		image="$1"
		shift
		;;
	esac
done
[ -n "$image" ] || usage

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
pin="$root/config/runtime-image.json"
cli_pkg="$root/packages/cli/package.json"

fail() {
	echo "runtime-image: failed ($1)"
	exit 1
}

pin_field() {
	python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$pin" "$1"
}

base="$(pin_field base_image)" || fail "pin"
base_digest="${base##*@}"
cli_version="$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "$cli_pkg")" ||
	fail "cli-package"
openclaw_version="$(pin_field version)" || fail "pin"

have() { docker image inspect "$1" >/dev/null 2>&1 || docker pull -q "$1" >/dev/null 2>&1; }
have "$image" || fail "image-unavailable"
have "$base" || fail "base-unavailable"

label() {
	docker image inspect "$1" --format "{{ index .Config.Labels \"$2\" }}" 2>/dev/null | grep -v '^<no value>$' || true
}

# The runtime contract: the fields the compute driver relies on, canonicalised for comparison.
contract() {
	docker image inspect "$1" --format '{{json .Config}}' | python3 -I -c '
import json, sys

c = json.load(sys.stdin)
keys = ("User", "WorkingDir", "Entrypoint", "Cmd", "Healthcheck")
print(json.dumps({k: c.get(k) for k in keys}, sort_keys=True))
'
}

# (1) the revision label.
revision="$(label "$image" org.opencontainers.image.revision)"
[[ "$revision" =~ ^[0-9a-f]{40}$ ]] || fail "revision"
if [ -n "$expect" ] && [ "$revision" != "$expect" ]; then
	fail "revision"
fi
echo "runtime-image-revision: $revision"

# (2) the iforge labels.
cli_label="$(label "$image" dev.iforge.cli.version)"
oc_label="$(label "$image" dev.iforge.openclaw.version)"
[ -n "$cli_label" ] && [ -n "$oc_label" ] || fail "labels"

# (3) the CLI inside the image is the one in this tree, and says so in its label.
reported="$(docker run --rm --entrypoint /usr/local/bin/iforge "$image" --version 2>/dev/null </dev/null | tr -d '\r' | tail -n 1)" ||
	fail "cli"
[ "$reported" = "$cli_version" ] || fail "cli"
[ "$cli_label" = "$cli_version" ] || fail "cli-label"
echo "runtime-image-cli: $reported"

# (4) the OpenClaw layer is the pinned one.
[ "$oc_label" = "$openclaw_version" ] || fail "openclaw-label"
want_oc="$(docker run --rm "$base" node openclaw.mjs --version 2>/dev/null </dev/null | tr -d '\r' | tail -n 1)" ||
	fail "openclaw"
got_oc="$(docker run --rm "$image" node openclaw.mjs --version 2>/dev/null </dev/null | tr -d '\r' | tail -n 1)" ||
	fail "openclaw"
[ -n "$want_oc" ] && [ "$got_oc" = "$want_oc" ] || fail "openclaw"
echo "runtime-image-openclaw: same"

# (5) the base is the pinned digest.
[ "$(label "$image" org.opencontainers.image.base.digest)" = "$base_digest" ] || fail "base"
echo "runtime-image-base: same"

# (6) the runtime contract is the base's.
[ "$(contract "$image")" = "$(contract "$base")" ] || fail "contract"
echo "runtime-image-contract: same"

echo "runtime-image: ok"
