# Model routers

Model routers let you choose a personal profile instead of a concrete model in quick chats or workspace chats. On the first request, Harness the Power chooses an eligible route and uses its concrete model and reasoning effort. Fixed routing keeps that choice; automatic routing can change it between idle user turns. Routers do not alter agent modes, permissions or workspace trust. Automations, Telegram and other non-chat entry points do not support router selection.

## Create a router

Create a `*.model-router.yaml` file in either `~/.agents/model-routers/` or the `model-routers/` folder under your configured Copilot home (shown in Settings → Workspace & data). The stable router ID comes from the filename, not the display name. For duplicate filename identities, the Agents directory takes precedence; shadowed files appear in diagnostics.

For example, `daily.model-router.yaml`:

```yaml
version: 1
display-name: Daily Driver
description: Choose a suitable model for everyday work.
switching: false
guidance: Prefer the quick route for short informational requests.
routes:
    - name: implementation
      model: [openai/gpt-5, anthropic/claude-sonnet-4-5]
      effort: high
      when: Multi-step implementation, diagnosis, or design.
      examples:
          - Refactor a feature across several files.
      guidance: Inspect relevant code and verify changes.
    - name: quick
      model: openai/gpt-5-mini
      effort: low
      when: Simple questions, translations, or small edits.
```

The model IDs are illustrative. Use the exact provider-qualified IDs available in your model catalog, and ensure the model supports the requested effort.

| Field              | Rules                                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `version`          | Must be `1`.                                                                                                                                                 |
| `display-name`     | Required nonempty label; `description` is optional.                                                                                                          |
| `switching`        | `false` (default), `fixed` and `first-turn` keep the first route; `true` and `auto` enable automatic switching. `mid-turn` is reserved and treated as fixed. |
| `guidance`         | Optional top-level classifier policy.                                                                                                                        |
| `routes`           | Between 1 and 10 ordered routes.                                                                                                                             |
| `name`             | Required unique nonempty route name.                                                                                                                         |
| `model`            | One exact concrete provider/model ID, or a nonempty ordered list of IDs. Another router cannot be used as a model.                                           |
| `effort`           | Optional reasoning effort supported by the chosen model; omitted means the provider default.                                                                 |
| `when`             | Route selection criteria, required when a router has more than one route.                                                                                    |
| `examples`         | Optional list of example requests for the classifier.                                                                                                        |
| `guidance` (route) | Optional instructions for the executing agent, not the classifier.                                                                                           |

Open **Customizations → Model Routers** to inspect definitions and file-specific diagnostics. Invalid YAML and unsupported schema values are reported rather than offered in the chat picker. Use Rescan customizations after editing files if necessary. Provider outages and missing credentials do not make otherwise valid YAML invalid.

## Configure classification

In **Settings → Models → Model router classification**, choose a supported decision model. This list is distinct from ordinary language models. Configure the matching provider API key under **Settings → Models → API keys**, or use its environment variable. Only choice-capable decision models are offered: Jev (`typesafe-ai/jev-latest`), GPT-6 Luna (`openai/gpt-6-luna`), Claude Haiku 4.5 (`anthropic/claude-haiku-4-5-20251001`), and Gemini Decision 1 (`google/gemini-decision-1`). A provider's regular chat models, ChatGPT plan and local Ollama models are not interchangeable with decision models.

Classification is skipped when only one route is eligible. If several routes are eligible and the classifier is not configured, sending the first request fails with a configuration error. On the first request, runtime refusal, no match, timeout, malformed response or provider failure falls back to the first eligible route. On later automatic turns, these failures or a disabled/unconfigured classifier retain the current eligible route. The response displays the fallback reason. Cancelling the classifier aborts the request instead of falling back.

Classification sends the current user request (bounded in size), eligible route names, criteria, route examples and optional top-level guidance to the chosen classifier provider. In automatic mode, later idle turns also send the current route and up to six recent same-thread user requests (each capped at 800 characters) paired with their actual routed responses' route labels. The total request text and continuity context are bounded together. It does not send tool output, assistant messages, unrelated threads, system prompts, recognized host-generated continuation messages, or embedded selected-file/attachment snapshots; it does not give the classifier tool access or route execution guidance. As with initial routing, text typed directly in a user request is sent to the classifier. Classification adds a separate provider request, so it may incur latency and usage charges in addition to the main model's work.

## Select and use a router

In the chat's model picker, choose a profile under **Model Routers**. The reasoning control becomes read-only. On the first request, the router considers only routes with an available model and supported explicit reasoning effort. For each route, it considers model preferences in their listed order and skips unavailable or incompatible candidates. A router with no eligible route reports an error.

With fixed routing, the resolved route is sticky, including after reopening or restarting the app. If its concrete model becomes unavailable, the router tries other eligible models within that route; if none remain, the request fails without cross-route reclassification.

With automatic routing, an idle new user request can select a new route. The classifier is instructed to retain a follow-up's earlier work route, including when returning to a recent previous task; escalation requires clear evidence in the request. Ambiguous replies retain the current route. If the current route no longer has an eligible model, an explicit new classification may choose another route; a failure or ambiguous result instead reports the unavailable current route. A single surviving route matching the current one does not need a classifier. Routing is never repeated during a running turn, active steering or queued work, scheduled invocations, automatic retries, or internal handoffs. Each route's guidance and reasoning effort follow the decision; switching concrete models uses ordinary provider model switching and does not promise cache reuse.

Automatic routing excludes candidates with a known insufficient input budget for estimated retained memory plus incoming text. It can choose a longer-window configured model in the same route; if no suitable alternative is known, it retains the current eligible route. Catalog, local-runtime and explicit override limits are used when available; unknown limits, provider pricing and the full provider prompt (including tools and system instructions) are not guaranteed, so automatic selection is not a context-fit or cost guarantee.

Edits to a configuration file affect new router selections, not the snapshotted policy of an existing chat session.

Each completed routed response shows the router, route, actual model, reasoning effort and any fallback reason. Selecting a concrete model manually clears the router and its guidance, restores the model's ordinary reasoning control, and leaves earlier response badges unchanged. Selecting a different router clears the previous route decision and classifies the next request as needed.
