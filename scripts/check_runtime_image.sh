#!/usr/bin/env bash
# Prove what is inside a tenant runtime image (06.5-28, D-27; Hermes sidecar image, 09-17, D-07a).
#
#   bash scripts/check_runtime_image.sh [--runtime openclaw|hermes] IMAGE_REF [--expect-revision SHA]
#
# IMAGE_REF is an iforge-runtime-openclaw image built from docker/iforge-runtime-openclaw.Dockerfile
# (the default, --runtime openclaw) or an iforge-runtime-hermes image built from
# docker/iforge-runtime-hermes.Dockerfile (--runtime hermes). The pin is config/runtime-image.json or
# config/runtime-image-hermes.json.
# Checks, in order, each one a stop when it fails: the revision label (equal to SHA when given), the
# four labels, `iforge --version` equal to packages/cli's version and to its label, the runtime layer
# (openclaw: `node openclaw.mjs --version` equal to the base's; hermes: the runtime label equal to the
# pin, the base's layers a strict prefix of the image's, and the Hermes app importable with its own
# .venv Python), the base-digest label equal to the pin, the runtime contract (User, WorkingDir,
# Entrypoint, Cmd, Healthcheck) equal to the base's, and the iforge add-on: the image's add-on
# directory holds exactly the files of docker/runtime-plugins, byte for byte, all of it root's and
# writable by nobody else.
# Prints `runtime-image: ok` when all pass, else `runtime-image: failed (<check>)` and exits 1.
set -euo pipefail

usage() {
	echo "usage: bash scripts/check_runtime_image.sh [--runtime openclaw|hermes] IMAGE_REF [--expect-revision SHA]" >&2
	exit 2
}

image=""
expect=""
runtime="openclaw"
while [ "$#" -gt 0 ]; do
	case "$1" in
	--runtime)
		[ "$#" -ge 2 ] || usage
		runtime="$2"
		shift 2
		;;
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
case "$runtime" in
openclaw | hermes) ;;
*) usage ;;
esac

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ "$runtime" = "hermes" ]; then
	pin="$root/config/runtime-image-hermes.json"
else
	pin="$root/config/runtime-image.json"
fi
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
runtime_version="$(pin_field version)" || fail "pin"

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
rt_label="$(label "$image" "dev.iforge.$runtime.version")"
[ -n "$cli_label" ] && [ -n "$rt_label" ] || fail "labels"

# (3) the CLI inside the image is the one in this tree, and says so in its label.
reported="$(docker run --rm --entrypoint /usr/local/bin/iforge "$image" --version 2>/dev/null </dev/null | tr -d '\r' | tail -n 1)" ||
	fail "cli"
[ "$reported" = "$cli_version" ] || fail "cli"
[ "$cli_label" = "$cli_version" ] || fail "cli-label"
echo "runtime-image-cli: $reported"

# (4) the runtime layer is the pinned one.
if [ "$runtime" = "hermes" ]; then
	[ "$rt_label" = "$runtime_version" ] || fail "hermes-label"
	# The image is the pinned base with layers only added: the base's layers are a strict prefix.
	layers_of() { docker image inspect "$1" --format '{{json .RootFS.Layers}}'; }
	python3 -I -c '
import json, sys

base, image = json.loads(sys.argv[1]), json.loads(sys.argv[2])
sys.exit(0 if base and len(image) > len(base) and image[: len(base)] == base else 1)
' "$(layers_of "$base")" "$(layers_of "$image")" || fail "hermes-layers"
	echo "runtime-image-hermes: same"
	# The Hermes app is importable at /opt/hermes with its own .venv Python (the upstream entrypoint is an
	# init that must not run for a probe, so the interpreter is the entrypoint).
	docker run --rm --entrypoint /opt/hermes/.venv/bin/python3 "$image" -c '
import sys

sys.path.insert(0, "/opt/hermes")
import hermes_cli.profiles
' >/dev/null 2>&1 </dev/null || fail "hermes-app"
	echo "runtime-image-hermes-app: ok"
else
	[ "$rt_label" = "$runtime_version" ] || fail "openclaw-label"
	want_oc="$(docker run --rm "$base" node openclaw.mjs --version 2>/dev/null </dev/null | tr -d '\r' | tail -n 1)" ||
		fail "openclaw"
	got_oc="$(docker run --rm "$image" node openclaw.mjs --version 2>/dev/null </dev/null | tr -d '\r' | tail -n 1)" ||
		fail "openclaw"
	[ -n "$want_oc" ] && [ "$got_oc" = "$want_oc" ] || fail "openclaw"
	echo "runtime-image-openclaw: same"
fi

# (5) the base is the pinned digest.
[ "$(label "$image" org.opencontainers.image.base.digest)" = "$base_digest" ] || fail "base"
echo "runtime-image-base: same"

# (6) the runtime contract is the base's.
[ "$(contract "$image")" = "$(contract "$base")" ] || fail "contract"
echo "runtime-image-contract: same"

# (7) the add-on. `docker cp` reads it from a container that is never started, as a tar stream that
# keeps owners and modes; nothing of it is written here.
if [ "$runtime" = "hermes" ]; then
	addon_source="$root/docker/runtime-plugins/hermes/iforge"
	addon_dest=/opt/hermes/plugins/memory/iforge
else
	addon_source="$root/docker/runtime-plugins/openclaw"
	addon_dest=/opt/iforge-openclaw-plugin
fi
addon_same() {
	python3 -I -c '
import pathlib, sys, tarfile

source = pathlib.Path(sys.argv[1])
want = {
    path.relative_to(source).as_posix(): path.read_bytes()
    for path in source.rglob("*")
    if path.is_file() and "__pycache__" not in path.parts
}
have, problems = {}, []
try:
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as stream:
        for member in stream:
            name = member.name.rstrip("/").partition("/")[2]
            shown = name or "the directory"
            if member.uid or member.gid:
                problems.append(f"{shown} is not owned by root")
            if member.mode & 0o022:
                problems.append(f"{shown} is writable by others than root")
            if member.isfile():
                have[name] = stream.extractfile(member).read()
            elif not member.isdir():
                problems.append(f"{shown} is no plain file")
except tarfile.TarError:
    problems.append("the image has no readable add-on directory")
if not want:
    problems.append("this tree has no add-on files")
problems += [f"{name} is missing" for name in sorted(want.keys() - have.keys())]
problems += [f"{name} is not in this tree" for name in sorted(have.keys() - want.keys())]
problems += [f"{name} differs" for name in sorted(want.keys() & have.keys()) if want[name] != have[name]]
for problem in problems:
    print("runtime-image-addon: " + problem, file=sys.stderr)
sys.exit(1 if problems else 0)
' "$addon_source"
}
addon_container="$(docker create "$image" 2>/dev/null </dev/null)" || fail "addon"
trap 'docker rm -f -v "$addon_container" >/dev/null 2>&1 || true' EXIT
docker cp "$addon_container:$addon_dest" - 2>/dev/null </dev/null | addon_same || fail "addon"
echo "runtime-image-addon: ok"

echo "runtime-image: ok"
