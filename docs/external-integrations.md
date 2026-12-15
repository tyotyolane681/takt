# External Integrations

[English](./external-integrations.md) | [日本語](./external-integrations.ja.md) | [简体中文](./external-integrations.zh-CN.md)

This page introduces community TAKT integrations. For GitHub and GitLab setup, see the [configuration guide](./configuration.md) and [CI/CD guide](./ci-cd.md).

The community maintains these integrations. Check each project's license, dependencies, and security before using it.

To add an integration here, open a PR with a one-line description and a link to a public repository.

## Methodology Kits

Workflows, facets, and scripts for using a particular development method with TAKT.

| Integration | Description |
|-------------|-------------|
| [j5ik2o/takt-sdd](https://github.com/j5ik2o/takt-sdd) | An SDD kit with workflows and facets from requirements through implementation and validation. Supports Claude and Codex. Install with `npm install -g takt-sdd`. |

## Audit Trail / Receipt Signing

| Integration | Description |
|-------------|-------------|
| [ScopeBlind/examples/takt-workflow-receipts](https://github.com/ScopeBlind/examples/tree/main/takt-workflow-receipts) | Adds Ed25519-signed receipts and Cedar policy enforcement via an MCP server declared in a step's `mcp_servers` (the transport must first be allowed through the `workflow_mcp_servers` config policy). Receipts sit alongside TAKT's NDJSON logs and can be verified offline. No TAKT core changes required. |

## Knowledge Server (AI_Knowledge)

| Integration | Description |
|-------------|-------------|
| AI_Knowledge shared server | A shared knowledge base served over MCP (`search_knowledge`, `propose_knowledge`, `review_knowledge`, `deprecate_knowledge`). Run it in shared mode with `KNOWLEDGE_TOKEN` set, then enable it in TAKT with `takt knowledge setup --url <url> --token-env <ENV>`. A standalone local server (`git-knowledge serve`, no authentication) works too: omit `--token-env` for a loopback url. Move to shared mode with `serve --shared` and one `token issue` token per user, each kept in the user's own environment variable (start the daemon from a shell where it is exported; never paste a token into a conversation or log). TAKT searches it automatically at the start of a run (fail-open, recorded in `knowledge-search.json`) and registers it as an http MCP server in `.takt/runtime.yaml` so agents can save and deprecate knowledge. TAKT approves `search_knowledge`, `propose_knowledge` and `deprecate_knowledge` for agents automatically (including `edit: false` steps; only `search_knowledge` for strict-readonly agents and report/status phases; `review_knowledge` is never approved), so no `.claude/settings.json` allow rule is needed. Per-provider support is listed in [Configuration > Automatic tool approval](./configuration.md#automatic-tool-approval). With `knowledge.capture.enabled: true` (off by default; one extra AI call per successful run), TAKT also reads the run's reports after completion and saves up to 3 new entries with `propose_knowledge`, fail-open and recorded in `knowledge-capture.json`; try it on a small repository first (see [Configuration > Knowledge capture](./configuration.md#knowledge-capture-knowledgecapture)). See [Configuration > Knowledge auto-search](./configuration.md#knowledge-auto-search-knowledge). |

## Run Monitoring

| Integration | Description |
|-------------|-------------|
| [kanae-chaika/takt-dashboard](https://github.com/kanae-chaika/takt-dashboard) | A read-only local web dashboard for watching runs started from the CLI across repositories and worktrees. Shows the timeline, judge results, provider switches, and reports. No dependencies. Install with `npm install -g takt-dashboard`. |

## Runtime MCP vs legacy workflow `mcp_servers`

TAKT has two MCP configuration modes:

- **Legacy workflow mode**: MCP servers are declared per-step through `mcp_servers` and allowed through the `workflow_mcp_servers` config policy. This is what the community integrations above use.
- **Runtime MCP mode**: MCP servers are defined and assigned in the `mcp` section of `runtime.yaml` (`servers`, `defaults`, `targets`). Provider/model resolution stays on `config.yaml` when only the `mcp` section is active.

The two modes must not be mixed. When an active `mcp` section in `runtime.yaml` coexists with a workflow `mcp_servers` declaration or the `workflow_mcp_servers` policy, TAKT fails fast before any agent runs and reports the workflow/step and the migration target:

- The config `workflow_mcp_servers` is a transport permission policy; its values cannot be copied directly into runtime assignments. Remove the legacy policy during migration.
- Move server definitions from the step's `mcp_servers` to `mcp.servers`, then manually assign their names through `mcp.targets.steps`.

In runtime MCP mode, workflows cannot specify MCP server command, URL, header, or env. Define them in the `mcp` section in `runtime.yaml`. See [Configuration > Runtime MCP Configuration](./configuration.md#runtime-mcp-configuration-in-runtimeyaml) for the schema, effective server resolution, provider transport compatibility, and migration details.
