# Runtime prompts

Edit the TypeScript modules in this directory to change the application's built-in model instructions:

- `default-system-prompt.ts`: base, subagent, and goal guidance.
- `agent-prompt.ts`: assembly of the main agent prompt and tool-efficiency guidance.
- `agents/*.agent.md`: built-in Agent, Ask, Plan, Review, Explorer, and Generic names, descriptions, instructions, and static tool lists. The controller retains mode transitions and dynamically adds MCP tools to Ask and Plan; Review uses its listed tools. Generic uses tools permitted by its caller and session.
- `controller.ts`: delegation and goal-judge guidance.
- `compaction.ts`: observation, recall, and rolling-summary instructions.
- `progress.ts`: goal recovery, progress warnings, and completion-evidence guidance.
- `guidance.ts`: skill, router, continuation, and file-context guidance.
- `code-mode.ts`: instructions for retrieving paged Code Mode output.

The build copies the built-in agent files into the runtime output. Restart the development process after editing these files; the TypeScript watcher does not watch Markdown. Ask and Plan use their listed built-in tools plus configured MCP tools. Explorer uses its listed workspace tools. Generic inherits the caller's preapproved tools. Plan's approval transition and fresh-subagent behavior remain enforced by the runtime.

The runtime also accepts user-supplied prompts, instructions, skills, agent files, hooks, and router guidance. Dependencies provide additional prompts. Tool descriptions and schema field descriptions remain with their tool definitions. Those sources are not stored here.
