import { createFileRoute } from "@tanstack/react-router";
import guide from "@/content/get-started.md?raw";
import { agentFileHeaders } from "@/lib/agent-file-headers";
import { AGENT_FILES } from "@/lib/agent-files";

export function GET(): Response {
	return new Response(guide, {
		headers: agentFileHeaders(AGENT_FILES.getStarted),
	});
}

export const Route = createFileRoute("/get-started.md")({
	server: { handlers: { GET } },
});
