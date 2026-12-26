# shellcheck shell=bash
# shellcheck disable=SC2034  # CHECK is read by the cleanup trap in common.sh
# The `harness` scenario of scripts/runtime-addon-e2e.sh: proves the harness itself on both
# runtimes, with no add-on behaviour under test. Sourced after common.sh.

# Every file under `dest` in the image is root's, mode 0644 in directories of mode 0755, and
# `marker` is among them.
harness_addon_files() {
	local image="$1" dest="${2%/}" marker="$3" wrong
	wrong="$(docker run --rm --network none --entrypoint sh "$image" -c \
		'[ -f "$1/$2" ] || echo "missing $2"
		find "$1" ! -user root -o ! -group root -o -type f ! -perm 644 -o -type d ! -perm 755' \
		sh "$dest" "$marker")" || return 1
	[ -z "$wrong" ] || {
		echo "$wrong"
		return 1
	}
}

harness_scenarios() {
	local marker_addon="$SCRATCH/marker-addon" mark runtime

	CHECK="harness images"
	mkdir -p "$marker_addon"
	echo "addon-e2e marker" >"$marker_addon/marker"
	# Group-writable on purpose, as a checkout under umask 0002 is: the image must not be.
	chmod 0660 "$marker_addon/marker"
	chmod 0770 "$marker_addon"
	thin_image openclaw
	thin_image hermes "$marker_addon"
	# shellcheck disable=SC2153  # IMAGE is common.sh's table of images
	harness_addon_files "${IMAGE[openclaw]}" "${ADDON_DEST[openclaw]}" index.js ||
		fail "harness openclaw add-on files"
	harness_addon_files "${IMAGE[hermes]}" "${ADDON_DEST[hermes]}" marker ||
		fail "harness hermes add-on files"

	CHECK="harness network"
	[ "$(docker network inspect "$NETWORK" --format '{{.Internal}}')" = true ] ||
		fail "harness: the network is not internal"

	fake_control '{"memories": [{"content": "my name is brad", "category": "fact"}]}'
	for runtime in openclaw hermes; do
		CHECK="harness $runtime"
		start_runtime "$runtime"
		CHECK="harness $runtime"
		# No default route: nothing outside this machine can be reached.
		# shellcheck disable=SC2016  # awk's own variables
		runtime_exec "$runtime" sh -c 'awk "NR > 1 && \$2 == \"00000000\"" /proc/net/route' \
			>"$SCRATCH/routes" || fail "harness $runtime: routes"
		[ ! -s "$SCRATCH/routes" ] || fail "harness $runtime: the runtime has a route out"

		mark="$(log_mark)"
		send_turn "$runtime" addon-e2e-harness "What's my name?" || fail "harness $runtime: no reply"
		log_check "$mark" "$runtime" <<'PY' || fail "harness $runtime: request"
runtime = args[0]
asked = [e for e in turns if "What's my name?" in e["user"]]
if len(asked) != 1:
    refuse("not one model request holds the question")
if asked[0]["key"] != "ummy":
    refuse("the model was not called with the dummy key")
if "tools/list" not in rpc_methods:
    refuse("the runtime did not ask the fake MCP server for its tools")
if runtime == "openclaw":
    # The real add-on against the fake backend.
    if len(recalls) != 1 or "- my name is brad" not in asked[0]["user"]:
        refuse("the seeded memory is not in the turn")
else:
    # The four host settings: the iforge tools are direct, and no other connector shop.
    names = asked[0]["tools"]
    if "mcp__iforge__COMPOSIO_MULTI_EXECUTE_TOOL" not in names:
        refuse("the iforge tools are not direct")
    if {"tool_search", "manage_connections"} & set(names):
        refuse("a deferral or hosted connector tool is offered")
print(f"first request: {asked[0]['size']} bytes, {len(asked[0]['tools'])} tools")
PY

		# A scripted tool call goes through the runtime to the fake MCP server and back.
		local tool=mcp__iforge__COMPOSIO_MULTI_EXECUTE_TOOL
		local arguments='{"tools": [{"tool_slug": "GMAIL_FETCH_EMAILS", "arguments": {}}]}'
		if [ "$runtime" = openclaw ]; then
			arguments="{\"id\": \"iforge__COMPOSIO_MULTI_EXECUTE_TOOL\", \"args\": $arguments}"
			tool=dispatch_action
		fi
		mark="$(log_mark)"
		fake_control "{\"steps\": [{\"tool_calls\": [{\"name\": \"$tool\", \"arguments\": $arguments}]},
			{\"text\": \"ADDON-E2E-AFTER-TOOL\"}]}"
		send_turn "$runtime" addon-e2e-tool "Read my mail" ADDON-E2E-AFTER-TOOL ||
			fail "harness $runtime: no reply after the tool call"
		log_check "$mark" <<'PY' || fail "harness $runtime: tool call"
if [c["name"] for c in calls] != ["COMPOSIO_MULTI_EXECUTE_TOOL"]:
    refuse("the fake MCP server did not get the one call")
if not any("ADDON-E2E-FAKE-MAIL-SUBJECT" in r for e in turns for r in e["tool_results"]):
    refuse("the result did not reach the model")
PY
		runtime_logs "$runtime" >"$LOG_DIR/$runtime-runtime.log"
		[ -s "$LOG_DIR/$runtime-runtime.log" ] || fail "harness $runtime: no runtime log"
	done

	# The dashboard chat's gateway: two turns of one conversation, and the runtime still serves
	# one-shot turns afterwards.
	CHECK="harness hermes chat"
	mark="$(log_mark)"
	hermes_chat "first chat turn" "second chat turn" >"$LOG_DIR/hermes-chat.log" ||
		fail "harness hermes chat"
	log_check "$mark" <<'PY' || fail "harness hermes chat: requests"
said = [e["user"] for e in turns]
if said != ["first chat turn", "second chat turn"]:
    refuse("the two turns are not the model's two requests")
if len(turns[1]["body"]["messages"]) <= len(turns[0]["body"]["messages"]):
    refuse("the second turn is not of the same conversation")
PY
	send_turn hermes addon-e2e-after "after the chat" || fail "harness hermes: no reply after the chat"

	stop_runtime openclaw
	stop_runtime hermes
	say "harness ok"
}
