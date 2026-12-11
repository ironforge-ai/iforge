import { type Command, Option } from "commander";

export function registerRun(program: Command): void {
	program
		.command("run")
		.description("Run a command with iforge:// references resolved")
		.option("-p, --project <id-or-slug>", "Resolve references from an explicit project")
		.option("-a, --agent <agent-id-or-type>", "Resolve through workspace and linked projects")
		.option(
			"--env-file <file>",
			"Load dotenv-like file and resolve iforge:// references",
			(value, previous: string[]) => [...previous, value],
			[],
		)
		.option("--no-inherit-env", "Do not inherit the parent process environment")
		.option(
			"--allow-conflicts",
			"Allow first-match wins for workspace and linked-project vault conflicts",
		)
		.option("--no-project-folder", "Skip linked-folder project lookup")
		.option("--dry-run", "Show reference resolution plan without launching the command")
		.addOption(
			new Option(
				"--runtime-service <runtime+service>",
				"Run an internal hosted runtime service",
			).hideHelp(),
		)
		.argument("<command...>", "Command to run")
		.addHelpText(
			"after",
			`
Examples:
  $ iforge project folder link --project engineering
  $ iforge run --dry-run --env-file .env.iforge -- npm run dev
  $ iforge run --env-file .env.iforge -- npm run dev
  ✓ Resolved 2 iforge references

  $ iforge run --project @alice/engineering --env-file .env.iforge -- npm run dev
  $ iforge run --no-project-folder -- python main.py

Scope resolution:
  Exact iforge://project/... references carry their own project.
  Otherwise --project wins, then --agent, then linked folder, then default-write project.`,
		)
		.action(async (args, opts) => {
			const { run } = await import("../../commands/run.js");
			await run(args, opts);
		});
}
