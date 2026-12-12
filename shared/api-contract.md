# Phuket Agent local API (v2)

The management API listens on loopback (`127.0.0.1:15730`). Errors use `{ "error": { "code": string, "message": string } }`. `GET /api/health` returns `ok`, `app`, `apiVersion: 2`, and `version`. Settings updates merge only the fields supplied: `theme` (`system`, `light`, `dark`), `language` (`zh-CN`), `autoCheckUpdates`, `autoSilentUpdate`, and `seenTutorialVersion`.

## Phuket Swarm configuration & deployment

`GET /api/switch/status` reads local Phuket Switch provider metadata read-only and never exposes raw credentials. Supported protocols: `openai-responses`, `openai-chat`, `anthropic-messages`, `gemini-native`.

`GET /api/swarm` and `PUT /api/swarm` manage unified `profiles`, `defaultProfileId`, `defaultRuntime` (`native`, `codex`, `claude-code`, `deepseek-harness`), `defaultWorkspaceMode` (`inherit`, `share`, `branch`), `defaultMode` (`edit`, `readonly`), `allowedRuntimes`, `modelNotes`, `modelRuntimes`, `openaiWebSocket`, context compaction parameters, `writeRules`, `pythonPath`, and `customInstructions`. On first boot of v2.0, any existing v1.x `subagent` / `harness` documents are automatically migrated losslessly into `swarm`.

`POST /api/swarm/preview-diff`, `POST /api/swarm/apply`, and `POST /api/swarm/remove` manage `phuket-swarm` across all 9 supported clients (`antigravity`, `claude-code`, `codex`, `gemini-cli`, `deepseek-harness`, `cursor`, `windsurf`, `opencode`, `cline`), writing secrets only into private `0600` `swarm.json` files and creating local backups before any write.

`POST /api/swarm/cleanup-legacy` cleanly removes legacy `phuket-harness` and `gpt-astra-subagent` MCP entries, Antigravity plugin folders, legacy shared runtimes, and marked rule blocks across requested or all 9 clients with local backups, without deleting historical usage logs.

`POST /api/swarm/refresh-models` queries each enabled profile's live upstream models endpoint (`/v1/models`, or `/v1beta/models` with `/v1/models` fallback for `gemini-native`), merges and sorts discovered models newest-first without overwriting user selections or notes, persists changes to `phuket-agent.db`, and atomically hot-syncs existing deployed `swarm.json` files.

`POST /api/swarm/test` runs an isolated MCP `initialize` + `tools/list` handshake against `swarm/swarm_mcp_server.py` and optionally verifies the upstream `/models` endpoint when `testUpstream: true`.

## Live Swarm Board & Usage

`GET /api/swarm/boards` and `GET /api/swarm/board?swarmId=…&channel=…` read live swarm state (`meta.json`, `plan.json`, `roster.json`, `channels.json`, `board.jsonl`) from `SWARM_STATE_DIR/swarms/`. `GET /api/swarm/board/screenshot?swarmId=…&seq=…&index=…` serves only validated image files referenced by a recorded board message. `POST /api/swarm/board/post`, `POST /api/swarm/board/kill`, and `DELETE /api/swarm/board?swarmId=…` operate under `.swarm.lock`.

`GET /api/swarm/usage` aggregates cumulative session token usage from `SWARM_STATE_DIR/swarms/*/sessions/*.json` (`source: "swarm"`) alongside read-only historical totals from legacy `~/.gemini/antigravity/plugin_data/{phuket-harness,gpt-astra-subagent}` (`source: "legacy"`).

<!-- Generated route tables -->

| Method and path | Input | Status | Response |
| --- | --- | --- | --- |
| `GET /api/health` | `void` | 200 | `HealthStatus` |
| `GET /api/settings` | `void` | 200 | `AppSettings` |
| `PUT /api/settings` | `Partial<AppSettings>` | 200 | `AppSettings` |
| `PATCH /api/settings` | `Partial<AppSettings>` | 200 | `AppSettings` |
| `GET /api/switch/status` | `void` | 200 | `LocalSwitchStatus` |
| `GET /api/swarm` | `void` | 200 | `SwarmStatus` |
| `PUT /api/swarm` | `SaveSwarmRequest` | 200 | `SwarmStatus` |
| `POST /api/swarm/preview-diff` | `ApplySwarmRequest` | 200 | `SwarmDiffPreview` |
| `POST /api/swarm/apply` | `ApplySwarmRequest` | 200 | `ApplySwarmResult` |
| `POST /api/swarm/remove` | `RemoveSwarmRequest` | 200 | `ApplySwarmResult` |
| `POST /api/swarm/cleanup-legacy` | `CleanupLegacyRequest` | 200 | `CleanupLegacyResult` |
| `POST /api/swarm/refresh-models` | `RefreshSwarmModelsRequest` | 200 | `RefreshSwarmModelsResult` |
| `POST /api/swarm/test` | `SwarmTestRequest` | 200 | `SwarmTestResult` |
| `GET /api/swarm/boards` | `void` | 200 | `SwarmBoardsResponse` |
| `GET /api/swarm/board` | `SwarmBoardQuery` | 200 | `SwarmBoardSnapshot` |
| `GET /api/swarm/board/screenshot` | `SwarmScreenshotQuery` | 200 | `ArrayBuffer` |
| `POST /api/swarm/board/post` | `PostSwarmBoardRequest` | 200 | `PostSwarmBoardResponse` |
| `POST /api/swarm/board/kill` | `KillSwarmMemberRequest` | 200 | `KillSwarmMemberResponse` |
| `DELETE /api/swarm/board` | `DeleteSwarmBoardQuery` | 204 | `void` |
| `GET /api/swarm/usage` | `void` | 200 | `SwarmUsageResponse` |
