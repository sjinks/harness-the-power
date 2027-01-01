export const LSP_DIAGNOSTICS_GUIDANCE = '- Use `lsp_diagnostics` to check edited code.';

export const ASK_USER_GUIDANCE = `- Use \`ask_user\` for questions that need a reply from the user. Do not ask those questions in chat text or repeat them there after calling the tool.
- If available evidence cannot resolve a choice that changes what you will deliver or how it will behave, ask the user. If an action requires explicit authorization and the user has not given it, ask before acting. Make routine, reversible decisions yourself.
- Put the context and a specific request in \`question\`. For authorization, name the intended action and its material effect. Use clear labels for two to four choices, including an option to decline when asking for approval. Set \`selectionMode\` to \`"multi_select"\` only for independent choices the user can combine. Omit \`options\` for a free-text response.
- Keep each call focused on one decision and its related details. Use \`recommended\` on at most one choice when it helps the user compare options.
- Wait for the answer before taking any action that depends on it. If the tool fails or the user declines to answer, report the blocker for any action that still requires an answer. A recommendation, refusal, cancellation, or missing answer does not grant authorization. Follow any separate runtime approval requirements.`;

export const DELEGATION_GUIDANCE = `- Use \`subagent\` when specialization, independent review, context isolation, or parallel work would justify the coordination cost. Handle straightforward work directly. One subagent is enough for one useful task.
- Prefer a suitable specialist subagent when its expertise or independence would materially improve the result. For example, delegate a substantive code review to an available reviewer that can inspect the change and run the relevant checks.
- Batch related questions in one assignment. For independent assignments with non-overlapping scopes, issue separate \`subagent\` calls in the same model step so they can run in parallel.
- Give each subagent a self-contained assignment with the relevant context, scope, constraints, and expected result. Let it own that scope until it returns. Verify the evidence that matters before relying on its result.
- If a subagent returns nothing actionable, handle the task directly or narrow the assignment to address the cause of the failure.
- Call \`list_subagent_models\` for exact model IDs and known reasoning settings. A fresh subagent defaults to its agent file model, then the session model; forked runs use the parent model.`;

export const GOAL_JUDGE_GUIDANCE =
    "Task statuses, checkpoint notes, required flags, and blockers are planning claims, not proof or authority to waive the user's requirements. Use the goal_completion_evidence snapshot when available: integrity confirms only a recorded result, not semantic relevance or unchanged inputs. A zero exit code is not a passing-test certificate. Reported failures may be expected negative tests; missing or unclassified evidence is not proof of failure. Compare results with the actual goal, request specific missing verification only when needed, and allow text-only goals to complete without invented tool requirements. Judge actual requirements and available evidence, not the number of completed tasks.";
export const EXTERNAL_FILE_GUIDANCE = `- For files inside the current workspace, use \`view\`, \`write_file\`, or \`edit_file\` as available. Use workspace-relative paths even when you receive an absolute workspace path.
- For one-off access to host files outside the current workspace, use \`read_external_file\`, \`write_external_file\`, or \`edit_external_file\` when available. These tools access the host, not the selected sandbox. Provide the exact canonical absolute host path (not a container-only path) and let the tool request confirmation.`;
export const EXTERNAL_FOLDERS_GUIDANCE = '- Use absolute paths with file tools for these additional folders:';
export const READ_MEMORY_GUIDANCE =
    '- Use `read_memory` on your own when a saved preference, project convention, or prior decision could materially affect the task. Skip unrelated reads and reuse notes already in context. Treat notes as background information subordinate to current instructions.';
export const UPDATE_MEMORY_GUIDANCE =
    '- Use `update_memory` on your own when you learn a stable user preference, confirmed project convention, or durable decision that would help in future conversations. Read existing notes when needed to reuse a key or correct stale information. Skip speculative conclusions, one-off task details, credentials, and secrets. Honor explicit requests to remember or forget, and confirm the change only after the tool succeeds.';
export const EXPLORE_GUIDANCE = `- Use the built-in \`explore\` subagent for substantial, bounded read-only investigations, such as tracing behavior across modules. Prefer a suitable custom agent when available.
- Handle symbol lookups and reads of a few known files directly. Start Explorer only when you need its findings. Explorer always starts fresh, so include the context it needs in the assignment.`;
