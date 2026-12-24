import type { Command } from "commander";

export function registerOpenClawReader(program: Command): void {
	const reader = program
		.command("openclaw-reader", { hidden: true })
		.description("Internal: serve OpenClaw state reads to the Hosted sync daemon");

	reader
		.command("run", { hidden: true })
		.description("Run the keyless OpenClaw reader until it is stopped")
		.action(async () => {
			const { runOpenClawReaderCommand } = await import(
				"../../adapters/openclaw-reader/service.js"
			);
			await runOpenClawReaderCommand();
		});
}
