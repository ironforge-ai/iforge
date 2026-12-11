import { DESTINATIONS } from "@iforge/shared";
import { AGENT_FILES } from "@/lib/agent-files";

export function llmsTxt(publicOrigin: string, instanceOrigin: string): string {
	return `# iforge
> The best home for all your AI agents. Run them in the cloud or connect your own, with their context and tools in one place.

## Agents
- [Get started](${publicOrigin}${AGENT_FILES.getStarted.path}): Follow this guide to connect your machine and sync your agents.
- [iforge skill](${publicOrigin}${AGENT_FILES.skill.path}): The bundled Agent Skill, installed by iforge setup for supported agents.
- [Skill discovery index](${publicOrigin}${AGENT_FILES.discoveryIndex.path}): Agent Skills Discovery RFC v0.2.0 metadata and integrity digest.

## Documentation
- [Documentation](${DESTINATIONS.docsUrl}): Product and repository documentation.
- [README](${DESTINATIONS.githubUrl}/blob/main/README.md): Product overview, quickstart, CLI examples, and self-hosting entry point.

## Product
- [Dashboard](${instanceOrigin}/): Manage your agents, sessions, memory, skills, and vaults.

## Open source
- [GitHub](${DESTINATIONS.githubUrl}): Source code, issues, and contributions.
- [AGENTS.md](${DESTINATIONS.githubUrl}/blob/main/AGENTS.md): Contributor setup and verification commands.
`;
}
