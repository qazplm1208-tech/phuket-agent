# Phuket Agent

Phuket Agent 是独立的 Subagent 与 Multi-Agent Harness 桌面工作台。它可选地以只读方式发现本机 Phuket Switch 分组，无需安装 Switch、登录网站或绑定服务商。公开接口仅返回脱敏的密钥提示；Agent 状态与 Switch 数据分开存储。

Phuket Agent is a standalone desktop workbench for Subagent and Multi-Agent Harness. Local Phuket Switch discovery is optional and read-only. No website or provider account is required. This foundation release includes a group inspector, local settings and state storage, and stdio MCP entry points; model dispatch and deployment are not implemented in this scaffold.

## Run locally

Use Node.js 24.x (includes SQLite) and npm. Python 3.10+ is required only for the MCP entry points and their tests.

```sh
npm ci
npm run dev       # browser UI: http://127.0.0.1:5173
npm run desktop   # builds and launches the desktop app
```

The production UI and API share `127.0.0.1:15730`. Set `PHUKET_AGENT_PORT` to change the backend port. For Electron with a running Vite server, set `PHUKET_AGENT_DEV_URL=http://127.0.0.1:5173` before `npm run desktop:start` (build the backend first).

## Local data

| Variable | Default / purpose |
| --- | --- |
| `PHUKET_AGENT_USER_HOME` | User home for resolving default storage paths |
| `PHUKET_AGENT_HOME` | Agent-only storage, defaults to `~/.phuket-agent` |
| `PHUKET_SWITCH_HOME` | Optional discovery directory, defaults to `~/.phuket-switch` |
| `PHUKET_AGENT_SWITCH_DB_PATH` | Optional explicit Switch database file; takes precedence over the discovery directory |

Agent writes `phuket-agent.db` only in its own data directory. Discovery opens `phuket-switch.db` read-only for the duration of one query. No credentials are copied to Agent storage. See [the local API contract](shared/api-contract.md).

## Verify

```sh
node scripts/generate-desktop-icons.mjs
node scripts/api-contract.mjs --check
npm run typecheck
npm test
python -m unittest discover -s subagent
npm run build
```

Stable `vX.Y.Z` tags build Windows installers and ad-hoc-signed macOS disk images and archives. GitHub Releases is the desktop update channel.
