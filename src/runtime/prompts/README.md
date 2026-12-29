# Runtime prompts

Edit the TypeScript modules in this directory to change the application's built-in model instructions:

- `default-system-prompt.ts`: base, subagent, and goal guidance.
- `agent-prompt.ts`: assembly of the main agent prompt and tool-efficiency guidance.
- `agents/*.agent.md`: built-in Agent, Ask, Plan, Review, Explorer, and Generic names, descriptions, instructions, and static tool lists. The controller retains mode transitions and dynamically adds MCP tools to Ask and Plan; Review uses its listed tools. Generic uses tools permitted by its caller and session.
- `controller.ts`: runtime guidance for tools, including structured questions and delegation, and for goal judging.
- `compaction.ts`: observation, recall, and rolling-summary instructions.
- `progress.ts`: goal recovery, progress warnings, and completion-evidence guidance.
- `guidance.ts`: skill, router, continuation, and file-context guidance.
- `code-mode.ts`: instructions for retrieving paged Code Mode output.

The build copies the built-in agent files into the runtime output. Restart the development process after editing these files; the TypeScript watcher does not watch Markdown. Ask and Plan use their listed built-in tools plus configured MCP tools. Explorer uses its listed workspace tools. Generic inherits the caller's preapproved tools. Plan's approval transition and fresh-subagent behavior remain enforced by the runtime.

The runtime also accepts user-supplied prompts, instructions, skills, agent files, hooks, and router guidance. Dependencies provide additional prompts. Tool descriptions and schema field descriptions remain with their tool definitions. Those sources are not stored here.

## System Prompt settings

Use **Settings → System Prompt** to edit the base prompt, choose a personality, or enable and disable sections of the main agent prompt. The selected mode supplies its own instructions.

Expand a section to edit its text or restore its default, then select **Save prompt**. In sections that use live data, keep `{{content}}` where the app should insert the current instructions, route guidance, tool guidance, or platform. The always-on instructions and route sections appear when that context is available. A disabled section keeps its saved text for when it is enabled again.

Expand **Tool guidance** to find **Subagent guidance**. You can edit or disable Delegation and Explorer independently. Both are included through Tool guidance’s `{{content}}` when the session can delegate. Explorer guidance applies in Agent mode.

Use **Customizations → New → Personality** to create a Markdown file in the selected scope. Open an existing file from the **Personalities** list. Personal files live in `personalities/` under the app data directory. Workspace files live in `.htp/personalities/` at the workspace root.

Select a file in the **Personality** dropdown and save the prompt. The Markdown body becomes the Personality section. If the selected file is unavailable, the session omits that section.

```markdown
---
name: Concise
description: Short answers with concrete details
---

Lead with the result. Include the details needed to verify it.
```
