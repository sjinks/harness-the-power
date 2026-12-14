# Runtime prompts

Edit the TypeScript modules in this directory to change the application's built-in model instructions:

- `default-system-prompt.ts`: base, subagent, and goal guidance.
- `agent-prompt.ts`: assembly of the main agent prompt and tool-efficiency guidance.
- `controller.ts`: agent modes, delegation, and goal-judge guidance.
- `compaction.ts`: observation, recall, and rolling-summary instructions.
- `progress.ts`: goal recovery, progress warnings, and completion-evidence guidance.
- `guidance.ts`: skill, router, continuation, and file-context guidance.
- `code-mode.ts`: instructions for retrieving paged Code Mode output.

The runtime also accepts user-supplied prompts, instructions, skills, agent files, hooks, and router guidance. Dependencies provide additional prompts. Tool descriptions and schema field descriptions remain with their tool definitions. Those sources are not stored here.
