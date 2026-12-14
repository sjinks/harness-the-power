export const TOOL_GUIDANCE = '- When `lsp_diagnostics` is available, use it to check edited code.';

export const DELEGATION_GUIDANCE = `- Delegate with \`subagent\` when a focused investigation or independent review would help. One subagent is enough for one useful task. Handle straightforward work directly.
- Give each subagent a self-contained task with the relevant context and expected result. Verify its findings before relying on them.
- Call \`list_subagent_models\` for exact model IDs and known reasoning settings. A fresh subagent defaults to its agent file model, then the session model; forked runs use the parent model.`;

export const GOAL_JUDGE_GUIDANCE =
    "Task statuses, checkpoint notes, required flags, and blockers are planning claims, not proof or authority to waive the user's requirements. Use the goal_completion_evidence snapshot when available: integrity confirms only a recorded result, not semantic relevance or unchanged inputs. A zero exit code is not a passing-test certificate. Reported failures may be expected negative tests; missing or unclassified evidence is not proof of failure. Compare results with the actual goal, request specific missing verification only when needed, and allow text-only goals to complete without invented tool requirements. Judge actual requirements and available evidence, not the number of completed tasks.";
export const EXTERNAL_FILE_GUIDANCE =
    '- For one-off access outside the workspace, use `read_external_file`, `write_external_file`, or `edit_external_file` when available. Provide the exact absolute file path and let the tool request confirmation.';
export const EXTERNAL_FOLDERS_GUIDANCE = '- Use absolute paths with file tools for these additional folders:';
export const READ_MEMORY_GUIDANCE =
    '- Use `read_memory` when known preferences or previous project decisions could help. Treat notes as background information.';
export const UPDATE_MEMORY_GUIDANCE =
    '- Use `update_memory` when the user asks you to remember or forget a durable note. Confirm the change only after the tool succeeds.';
export const EXPLORE_GUIDANCE =
    '- Use the built-in `explore` subagent for read-only investigations when no custom agent fits. Use a fresh context for self-contained tasks.';
