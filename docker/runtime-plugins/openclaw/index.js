// The iforge add-on for OpenClaw: before a turn of the owner, the saved notes are put in front of
// the user's words and an asked-for "remember" is saved, so neither needs the model to call a tool.
// It also offers the connected services as two tools of their own.
import {
	backendFrom,
	callConnector,
	connectorRunArguments,
	connectorSearchArguments,
	fetchRecall,
	GUIDANCE,
	NOT_SAVED_LINE,
	ownerSurface,
	recallBlock,
	rememberedFact,
	SAVED_LINE,
	saveMemory,
	toolArguments,
	unseenNotes,
} from "./lib.js";

// Each request gives up well inside the hook's own limit, so a slow backend costs only the notes.
// The save and the recall run side by side, each with its own limit.
const REQUEST_TIMEOUT_MS = 2500;
const HOOK_TIMEOUT_MS = 4000;

const text = (description) => ({ type: "string", description });
const parameters = (required, properties) => ({
	type: "object",
	properties,
	required,
	additionalProperties: false,
});

// Flat arguments a small model gets right; the connector server's own shapes are built from them.
const CONNECTOR_TOOLS = [
	{
		name: "iforge_find_connector_tools",
		label: "Find connector tools",
		description:
			"Find the tools for the user's connected services (Gmail, Calendar, Drive, Slack, GitHub, Notion and more). Returns tool slugs, their input schemas and a session_id. Call this before iforge_run_connector_tool.",
		parameters: parameters(["task"], {
			task: text("The task in plain words, for example: list my newest emails"),
		}),
		call: (server, params, signal) =>
			callConnector(server, "COMPOSIO_SEARCH_TOOLS", connectorSearchArguments(params), signal),
	},
	{
		name: "iforge_run_connector_tool",
		label: "Run connector tool",
		description:
			"Run one tool that iforge_find_connector_tools returned, on the user's connected account.",
		parameters: parameters(["tool_slug", "arguments"], {
			tool_slug: text("A tool slug exactly as iforge_find_connector_tools returned it"),
			arguments: {
				type: "object",
				description: "That tool's own arguments, as its input schema asks; {} when it takes none",
				additionalProperties: true,
			},
			session_id: text("The session_id iforge_find_connector_tools returned"),
			account: text("Which connected account, when the user has more than one"),
		}),
		// Before the schema check, so arguments written as a string of JSON pass it.
		prepareArguments: (args) =>
			args && typeof args === "object"
				? { ...args, arguments: toolArguments(args.arguments) }
				: args,
		call: (server, params, signal) =>
			callConnector(server, "COMPOSIO_MULTI_EXECUTE_TOOL", connectorRunArguments(params), signal),
	},
];

export default {
	id: "iforge",
	name: "iforge",
	// Only registers: this config is also loaded by processes that run no turn.
	register(api) {
		// Read on each use, so a re-keyed config is followed without a restart.
		const server = () => api.runtime.config.current()?.mcp?.servers?.iforge;
		for (const { call, ...tool } of CONNECTOR_TOOLS) {
			api.registerTool({
				...tool,
				// Offered to the model itself, not behind the runtime's tool search.
				catalogMode: "direct-only",
				execute: (_id, params, signal) => call(server(), params, signal),
			});
		}
		const warn = (line) => api.logger?.warn?.(line);
		api.on(
			"before_prompt_build",
			async (event, ctx) => {
				let guidance;
				try {
					// The turn's own words where the runtime names them: the prompt can carry history.
					const request = event.currentUserMessage ?? event.prompt;
					if (!ownerSurface(ctx, request)) return;
					const backend = backendFrom(server());
					if (!backend) return;
					guidance = { appendSystemContext: GUIDANCE };
					const fact = rememberedFact(request);
					const [saved, items] = await Promise.all([
						fact && saveMemory(backend, fact, AbortSignal.timeout(REQUEST_TIMEOUT_MS)),
						fetchRecall(backend, request, AbortSignal.timeout(REQUEST_TIMEOUT_MS)).catch(
							() => null,
						),
					]);
					// One fixed line at most: what the runtime logs must not quote anything.
					if (!items) warn("iforge: recall skipped");
					else if (saved && saved !== "saved") warn("iforge: save failed");
					const line = saved ? (saved === "saved" ? SAVED_LINE : NOT_SAVED_LINE) : "";
					const block = recallBlock(unseenNotes(items ?? [], event.messages, fact));
					const prependContext = [line, block].filter(Boolean).join("\n\n");
					return prependContext ? { ...guidance, prependContext } : guidance;
				} catch {
					// Nothing thrown may leave: the runtime logs its message, which could quote the
					// request or the answer.
					warn("iforge: turn skipped");
					return guidance;
				}
			},
			{ timeoutMs: HOOK_TIMEOUT_MS },
		);
	},
};
