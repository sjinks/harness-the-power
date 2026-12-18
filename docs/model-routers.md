# Model routers

Model routers let you choose a personal profile instead of a concrete model in quick chats or workspace chats. On the first request, Harness the Power chooses an eligible route and uses its concrete model and reasoning effort for that session. Routers do not alter agent modes, permissions or workspace trust. Automations, Telegram and other non-chat entry points do not support router selection.

## Create a router

Create a `*.model-router.yaml` file in either `~/.agents/model-routers/` or the `model-routers/` folder under your configured Copilot home (shown in Settings → Workspace & data). The stable router ID comes from the filename, not the display name. For duplicate filename identities, the Agents directory takes precedence; shadowed files appear in diagnostics.

For example, `daily.model-router.yaml`:

```yaml
version: 1
display-name: Daily Driver
description: Choose a suitable model for everyday work.
switching: fixed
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

| Field              | Rules                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `version`          | Must be `1`.                                                                                                       |
| `display-name`     | Required nonempty label; `description` is optional.                                                                |
| `switching`        | `fixed` (default); other values are unsupported.                                                                   |
| `guidance`         | Optional top-level classifier policy.                                                                              |
| `routes`           | Between 1 and 10 ordered routes.                                                                                   |
| `name`             | Required unique nonempty route name.                                                                               |
| `model`            | One exact concrete provider/model ID, or a nonempty ordered list of IDs. Another router cannot be used as a model. |
| `effort`           | Optional reasoning effort supported by the chosen model; omitted means the provider default.                       |
| `when`             | Route selection criteria, required when a router has more than one route.                                          |
| `examples`         | Optional list of example requests for the classifier.                                                              |
| `guidance` (route) | Optional instructions for the executing agent, not the classifier.                                                 |

Open **Customizations → Model Routers** to inspect definitions and file-specific diagnostics. Invalid YAML and unsupported schema values are reported rather than offered in the chat picker. Use Rescan customizations after editing files if necessary. Provider outages and missing credentials do not make otherwise valid YAML invalid.

## Configure classification

In **Settings → Models → Model router classification**, choose a supported decision model. This list is distinct from ordinary language models. Configure the matching provider API key under **Settings → Models → API keys**, or use its environment variable. Only choice-capable decision models are offered: Jev (`typesafe-ai/jev-latest`), GPT-6 Luna (`openai/gpt-6-luna`), Claude Haiku 4.5 (`anthropic/claude-haiku-4-5-20251001`), and Gemini Decision 1 (`google/gemini-decision-1`). A provider's regular chat models, ChatGPT plan and local Ollama models are not interchangeable with decision models.

Classification is skipped when only one route is eligible. If several routes are eligible and the classifier is not configured, sending the first request fails with a configuration error. Runtime refusal, no match, timeout, malformed classifier response, or provider failure falls back to the first eligible route. The response displays the fallback reason. Cancelling the classifier aborts the request instead of falling back.

Classification sends the current user request (bounded in size), eligible route names, criteria, route examples and optional top-level guidance to the chosen classifier provider. It does not send the full chat history, workspace contents or tool access, or the route's execution guidance. Classification adds a separate provider request, so it may incur latency and usage charges in addition to the main model's work.

## Select and use a router

In the chat's model picker, choose a profile under **Model Routers**. The reasoning control becomes read-only. On the first request, the router considers only routes with an available model and supported explicit reasoning effort. For each route, it considers model preferences in their listed order and skips unavailable or incompatible candidates. A router with no eligible route reports an error.

The resolved route is fixed for that session, including after reopening or restarting the app. If its concrete model becomes unavailable, the router tries other eligible models in that same route; it does not reclassify into a different route. If none work, the request fails. Edits to a configuration file affect new router selections, not the snapshotted policy of an existing fixed session.

Each completed routed response shows the router, route, actual model, reasoning effort and any fallback reason. Selecting a concrete model manually clears the router and its guidance, restores the model's ordinary reasoning control, and leaves earlier response badges unchanged. Selecting a different router clears the previous route decision and classifies the next request as needed.
