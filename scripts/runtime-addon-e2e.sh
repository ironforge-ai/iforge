#!/usr/bin/env bash
# End-to-end proof of the iforge add-on inside a real agent runtime image, against fakes or a real
# local backend: no real key, no model download and no outbound call.
#
#   bash scripts/runtime-addon-e2e.sh openclaw|hermes|cross|all|harness \
#     [--image-openclaw REF] [--image-hermes REF]
#
# Each name runs runtime_addon_e2e/NAME.sh, which says what its scenarios are; `all` is openclaw,
# hermes and cross. `harness` proves the harness itself on thin images of both runtimes and takes
# no image. A name whose scenario file or add-on directory is missing fails: nothing passes by not
# running.
#
# Without --image-openclaw or --image-hermes a runtime's image is a thin test image: the pinned
# base of config/runtime-image*.json plus the add-on's files, root-owned, mode 0644 and 0755.
#
# The runtime runs on a Docker network with no route out. The backend and the fakes listen on
# that network's host address, so they are all the runtime can reach.
#
# Needs: docker, curl, python3, and for the real backend backend/.venv (`uv sync` in backend/).
#
# Env:
#   DATABASE_URL        use this Postgres instead of a throwaway container (it is migrated to head)
#   ADDON_E2E_LOG_DIR   copy the run's logs into this directory on exit
#
# Output lines (stdout): `addon-e2e: RUNTIME SCENARIO ok`; a failure prints
# `addon-e2e: failed (CHECK)` and exits 1. Everything the script makes is removed on exit.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
E2E_DIR="$REPO_ROOT/scripts/runtime_addon_e2e"

usage() {
	echo "usage: bash scripts/runtime-addon-e2e.sh openclaw|hermes|cross|all|harness [--image-openclaw REF] [--image-hermes REF]" >&2
	exit 2
}

NAME=""
# shellcheck disable=SC2034  # both are read by common.sh
IMAGE_OPENCLAW=""
# shellcheck disable=SC2034
IMAGE_HERMES=""
while [ "$#" -gt 0 ]; do
	case "$1" in
	openclaw | hermes | cross | all | harness)
		[ -z "$NAME" ] || usage
		NAME="$1"
		;;
	--image-openclaw)
		if [ "$#" -lt 2 ] || [ -z "$2" ]; then usage; fi
		IMAGE_OPENCLAW="$2"
		shift
		;;
	--image-hermes)
		if [ "$#" -lt 2 ] || [ -z "$2" ]; then usage; fi
		IMAGE_HERMES="$2"
		shift
		;;
	*) usage ;;
	esac
	shift
done
[ -n "$NAME" ] || usage
if [ "$NAME" = harness ] && [ -n "$IMAGE_OPENCLAW$IMAGE_HERMES" ]; then usage; fi

# shellcheck source=scripts/runtime_addon_e2e/common.sh
source "$E2E_DIR/common.sh"

# What is asked for, and the add-ons it needs, all checked before anything is made. The harness
# brings its own Hermes add-on.
case "$NAME" in
all) NAMES=(openclaw hermes cross) RUNTIMES=(openclaw hermes) ;;
cross) NAMES=(cross) RUNTIMES=(openclaw hermes) ;;
harness) NAMES=(harness) RUNTIMES=(openclaw) ;;
*) NAMES=("$NAME") RUNTIMES=("$NAME") ;;
esac
for runtime in "${RUNTIMES[@]}"; do
	has_addon "$runtime" || fail "no add-on files for $runtime"
done
for name in "${NAMES[@]}"; do
	[ -f "$E2E_DIR/$name.sh" ] || fail "no scenarios for $name"
done

require_tools
make_network
start_fakes
for name in "${NAMES[@]}"; do
	# shellcheck source=/dev/null
	source "$E2E_DIR/$name.sh"
	fake_reset
	"${name}_scenarios"
done
