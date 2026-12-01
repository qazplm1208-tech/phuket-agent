# Phuket Agent local API (v1)

The management API listens on loopback. Errors use `{ "error": { "code": string, "message": string } }`. `GET /api/health` returns `ok`, `app`, `apiVersion`, and `version`. Settings updates merge only the fields supplied: `theme` (`system`, `light`, `dark`), `language` (`zh-CN`), `autoCheckUpdates`, `autoSilentUpdate`, and `seenTutorialVersion`. Both update preferences are booleans and default to `true`. `autoCheckUpdates` controls the startup and four-hour background checks. On Windows installer builds, `autoSilentUpdate` enables background download and verification, followed by silent installation on normal quit without relaunch. macOS and portable builds only detect releases and offer a download link. `PATCH` is retained for the scaffold renderer.

## Connections and deployment

`GET /api/switch/status` returns `{ installed, dbPath, groups, error? }`; `dbPath` is nullable. Group keys are masked, and unsupported protocols are flagged. No management route resolves raw credentials. The default Subagent endpoint is empty. For manual connections set `keySource: "manual"`, `baseUrl`, `apiKey`, `protocol`, `model`, optional `models` and `notes`. Protocols: `openai-responses`, `openai-chat`, `anthropic-messages`. A retained manual key cannot follow an origin change. To bind the default connection or a profile to local Switch, set `keySource: "phuket-switch"` and `switchProviderId`. Resolution is read-only and happens afresh for deployment and runtime tests. Losing the binding does not silently select another key.

`PUT /api/subagent` saves configuration to the Agent database without deploying, changing targets or writing any client or user-environment files. Context and execution settings can be saved before a default endpoint is configured.

Preview returns redacted before/after text. Apply and remove affect only selected MCP client entries, managed runtime files and marked rules. On-disk MCP/profile configs can contain credentials; private backups stay local. Only an explicit Subagent `testUpstream` requests the configured models endpoint. Usage merges cumulative Subagent and Harness snapshots (newest per session); worker metadata is not summed twice.

## 多代理编排（预览版）

`PUT /api/harness` saves configuration without deploying. `modelRuntimes` binds profile/model IDs to allowed runtimes. 分区总管（Zone Lead） and cross-category board checks are off by default. Even when enabled, lightweight categories can remain two-tier; complex ones can use three tiers. `GET /api/harness/bus?teamId=…&category=…` returns conversation summaries plus only the selected board's `watchCategories` and category's `stewardFeed`. `DELETE` with the same query clears that scope, never a sibling conversation. Worklogs require a single `agentId` and optionally `teamId` and `limit` (1–50).

<!-- Generated route tables -->

| Method and path | Input | Status | Response |
| --- | --- | --- | --- |
| `GET /api/health` | `void` | 200 | `HealthStatus` |
| `GET /api/settings` | `void` | 200 | `AppSettings` |
| `PUT /api/settings` | `Partial<AppSettings>` | 200 | `AppSettings` |
| `PATCH /api/settings` | `Partial<AppSettings>` | 200 | `AppSettings` |
| `GET /api/switch/status` | `void` | 200 | `LocalSwitchStatus` |
| `GET /api/subagent` | `void` | 200 | `SubagentStatus` |
| `PUT /api/subagent` | `SaveSubagentRequest` | 200 | `SubagentStatus` |
| `GET /api/subagent/usage` | `void` | 200 | `SubagentUsageResponse` |
| `POST /api/subagent/preview-diff` | `ApplySubagentRequest` | 200 | `SubagentDiffPreview` |
| `POST /api/subagent/apply` | `ApplySubagentRequest` | 200 | `ApplySubagentResult` |
| `POST /api/subagent/remove` | `RemoveSubagentRequest` | 200 | `ApplySubagentResult` |
| `POST /api/subagent/test` | `SubagentTestRequest` | 200 | `SubagentTestResult` |
| `GET /api/harness` | `void` | 200 | `HarnessStatus` |
| `PUT /api/harness` | `SaveHarnessRequest` | 200 | `HarnessStatus` |
| `POST /api/harness/preview-diff` | `ApplyHarnessRequest` | 200 | `HarnessDiffPreview` |
| `POST /api/harness/apply` | `ApplyHarnessRequest` | 200 | `ApplyHarnessResult` |
| `POST /api/harness/remove` | `RemoveHarnessRequest` | 200 | `ApplyHarnessResult` |
| `POST /api/harness/test` | `HarnessTestRequest` | 200 | `HarnessTestResult` |
| `GET /api/harness/bus` | `HarnessBusQuery` | 200 | `HarnessBusSnapshot` |
| `GET /api/harness/worklogs` | `HarnessWorklogQuery` | 200 | `HarnessWorklogResponse` |
| `DELETE /api/harness/bus` | `HarnessBusQuery` | 204 | `void` |
