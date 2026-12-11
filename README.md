# Phuket Agent (v2.0 — Universal Swarm Edition)

Phuket Agent 是跨客户端的 **Phuket Swarm (`phuket-swarm`)** 通用多代理蜂群桌面工作台。它提供统一的模型与运行器配置、9 端一键部署（含 DeepSeek Harness）、旧版插件一键清理、实时蜂群总览与多频道共享留言板，以及统一用量账本。它以只读方式可选发现本机 `Phuket Switch` 分组，无需绑定特定服务商，所有凭据仅以受控权限存于本地。

Phuket Agent v2.0 is a standalone desktop workbench for **Phuket Swarm (`phuket-swarm`)**, a universal multi-agent swarm MCP server (`swarm`, `post_message`, `read_board`, `swarm_wait`) supporting native multi-protocol workers and external CLI workers (`codex`, `claude-code`, `deepseek-harness`).

## Supported Clients (9)

- Antigravity (`~/.gemini/config/plugins/phuket-swarm/`)
- Claude Code & Claude Desktop (`~/.claude.json`, `~/.claude/CLAUDE.md`)
- Codex (`~/.codex/config.toml`, `~/.codex/AGENTS.md`)
- Gemini CLI (`~/.gemini/settings.json`, `~/.gemini/GEMINI.md`)
- DeepSeek Harness (`~/.dsh/cordis.patch.yml`, `~/.dsh/AGENTS.md`)
- Cursor (`~/.cursor/mcp.json`)
- Windsurf (`~/.codeium/windsurf/mcp_config.json`, `global_rules.md`)
- OpenCode (`~/.config/opencode/opencode.json`, `AGENTS.md`)
- Cline (`cline_mcp_settings.json`, `~/.cline/rules/phuket-swarm.md`)

## Run locally

Use Node.js 24.x (includes SQLite) and npm. Python 3.10+ (pure stdlib, `-I -S -B` compatible) is required for the bundled `swarm/` MCP server.

```sh
npm ci
npm run dev       # browser UI: http://127.0.0.1:5173
npm run desktop   # builds and launches the desktop app
```

The production UI and API share `127.0.0.1:15730`. Set `PHUKET_AGENT_PORT` to change the backend port.

## Local data

| Variable | Default / purpose |
| --- | --- |
| `PHUKET_AGENT_USER_HOME` | User home for resolving default storage paths |
| `PHUKET_AGENT_HOME` | Agent-only storage, defaults to `~/.phuket-agent` |
| `SWARM_STATE_DIR` | Live swarm board & session state, defaults to `~/.phuket-agent/swarm/data` |
| `PHUKET_SWITCH_HOME` | Optional read-only Switch discovery directory, defaults to `~/.phuket-switch` |
| `PHUKET_AGENT_SWITCH_DB_PATH` | Optional explicit Switch database file; takes precedence over `PHUKET_SWITCH_HOME` |

Agent writes `phuket-agent.db` only in its own data directory (automatically migrating v1.x `subagent` / `harness` configs on first v2.0 boot). See [the local API contract](shared/api-contract.md).

## Verify

```sh
node scripts/api-contract.mjs --check
npm run typecheck
npm test
python -I -S -B -m unittest discover -s swarm -p "test_*.py" -v
npm run build
```

Stable `vX.Y.Z` tags build Windows installers and ad-hoc-signed macOS disk images and archives. GitHub Releases is the desktop update channel.
