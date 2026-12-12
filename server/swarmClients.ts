import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  LEGACY_HARNESS_SERVER_NAME,
  LEGACY_SUBAGENT_SERVER_NAME,
  SWARM_CLIENT_LABELS,
  SWARM_SERVER_NAME,
  SWARM_VERSION,
} from '../shared/constants.js';
import {
  swarmClientIds,
  swarmRuntimeTypes,
  type SwarmClientId,
  type SwarmClientState,
  type SwarmConfig,
  type SwarmPythonInfo,
  type SwarmRuntimeInfo,
  type SwarmRuntimeType,
} from '../shared/types.js';
import { bad, conflict, getDataDir, getUserHome, isRecord, own } from './common.js';
import { jsonText, legacyPaths, managedText, parseJson, swarmPaths, swarmStateDir, type Plan } from './configFiles.js';
import type { StoredSwarmConfig } from './db.js';
import { dshPatch, dumpDshYaml, isDshMap } from './dshYaml.js';
import { bundledSwarmEngineScript, bundledSwarmServerScript } from './swarmPython.js';
import { configKeys, publicConfig, publicStrings, scrub, swarmPublicText } from './swarmRedaction.js';
import { editSwarmBlock, legacyHarnessBlock, legacySubagentBlock, stripLegacyRuleBlocks, swarmBlock } from './swarmRules.js';
import { renderSwarmRules, renderSwarmSkill } from './swarmTemplates.js';
import { parseToml, replaceTomlSubtree } from './surgicalToml.js';
import { scrubModelSettings } from './validation.js';

const dirExists = (dir: string) => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;

function appRootDir() {
  return path.resolve(import.meta.dirname, import.meta.filename.endsWith('.ts') ? '..' : '../..');
}

function hasBundledMediaBinary(dir: string) {
  const ext = process.platform === 'win32' ? '.exe' : '';
  return (
    fs.statSync(path.join(dir, `ffmpeg${ext}`), { throwIfNoEntry: false })?.isFile() === true ||
    fs.statSync(path.join(dir, `ffprobe${ext}`), { throwIfNoEntry: false })?.isFile() === true
  );
}

export function detectBundledFfmpegDir(): string | null {
  const envDir = (process.env.PHUKET_FFMPEG_DIR ?? '').trim();
  if (envDir && dirExists(envDir) && hasBundledMediaBinary(envDir)) return path.resolve(envDir);
  const root = appRootDir();
  const osTag = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : process.platform;
  const candidates = [
    path.join(path.dirname(root), 'bin'),
    path.join(root, 'vendor', 'ffmpeg', `${osTag}-${process.arch}`),
  ];
  for (const dir of candidates) {
    if (dirExists(dir) && hasBundledMediaBinary(dir)) return path.resolve(dir);
  }
  return null;
}

const cliCommands: Record<Exclude<SwarmRuntimeType, 'native'>, string> = {
  codex: 'codex',
  'claude-code': 'claude',
  'deepseek-harness': 'dsh',
};

function findExecutable(command: string, dirs: string[]) {
  for (const dir of dirs) {
    for (const ext of process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : ['']) {
      const file = path.join(dir, command + ext);
      try {
        if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
        if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch { /* Unreadable PATH entry. Never execute a CLI for detection. */ }
    }
  }
  return null;
}

function runtimeSearchDirs() {
  const home = getUserHome(), isolated = process.env.PHUKET_AGENT_USER_HOME !== undefined;
  const at = (...parts: string[]) => path.join(home, ...parts);
  const userBins = [at('.local', 'bin'), at('.claude', 'local')];
  const fallback = process.platform === 'win32'
    ? [
      path.join(!isolated && process.env.APPDATA || at('AppData', 'Roaming'), 'npm'),
      ...userBins,
      path.join(!isolated && process.env.LOCALAPPDATA || at('AppData', 'Local'), 'Programs', 'claude'),
    ]
    : [...(isolated ? [] : ['/opt/homebrew/bin', '/usr/local/bin']), ...userBins, at('.npm-global', 'bin')];
  const envDirs = (process.env.PATH ?? '').split(path.delimiter).map(d => d.replace(/^"(.*)"$/, '$1'));
  return [...new Set([...envDirs, ...fallback].filter(d => path.isAbsolute(d)))];
}

export function detectSwarmRuntimes(python: SwarmPythonInfo): SwarmRuntimeInfo[] {
  const dirs = runtimeSearchDirs();
  return swarmRuntimeTypes.map(id => {
    if (id === 'native') {
      return {
        id,
        name: 'Phuket Native',
        available: python.meetsMinimum,
        executable: python.executable,
        supportsNativeSwarmTools: true,
        note: 'Built-in multi-protocol native worker with WebSocket, chunk compaction, and native board tools.',
      };
    }
    const executable = findExecutable(cliCommands[id], dirs);
    const label = id === 'codex' ? 'Codex CLI' : id === 'claude-code' ? 'Claude Code CLI' : 'DeepSeek Harness (dsh)';
    return {
      id,
      name: label,
      available: !!executable,
      executable,
      supportsNativeSwarmTools: true,
      note: 'External CLI worker with auto-injected phuket-swarm MCP board access.',
    };
  });
}

export function renderSwarmConfigFile(c: StoredSwarmConfig, masked = false, keys = configKeys(c)) {
  const scrubbed = scrubModelSettings(c, keys);
  const enabledProfiles = c.profiles.filter(p => p.enabled);
  const effectiveDefault = enabledProfiles.find(p => p.id === c.defaultProfileId)?.id ?? enabledProfiles[0]?.id ?? '';
  const profiles = enabledProfiles.map(p => {
    const fields = {
      id: p.id,
      name: scrub(p.name, keys),
      group_name: scrub(p.groupName, keys),
      enabled: true,
      protocol: p.protocol,
      base_url: p.baseUrl,
      model: p.model,
      models: p.models,
      reasoning_effort: p.reasoningEffort,
      max_context_tokens: p.maxContextTokens,
      notes: swarmPublicText(scrub(p.notes ?? '', keys)),
    };
    return { ...(masked ? publicStrings(fields, keys) : fields), api_key: masked ? '[REDACTED]' : p.apiKey };
  });

  const ffmpegDir = detectBundledFfmpegDir();

  return jsonText({
    version: SWARM_VERSION,
    default_profile: effectiveDefault,
    default_runtime: c.defaultRuntime,
    default_workspace_mode: c.defaultWorkspaceMode,
    default_mode: c.defaultMode,
    allowed_runtimes: c.allowedRuntimes,
    model_notes: scrubbed.modelNotes,
    model_runtimes: scrubbed.modelRuntimes,
    openai_websocket: c.openaiWebSocket,
    max_context_tokens: c.maxContextTokens,
    enable_chunk_compaction: c.enableChunkCompaction,
    compact_trigger_pct: c.compactTriggerPct,
    compact_keep_recent_groups: c.compactKeepRecentGroups,
    custom_instructions: swarmPublicText(scrub(c.customInstructions ?? '', keys)),
    ...(ffmpegDir ? { ffmpeg_dir: masked ? scrub(ffmpegDir, keys) : ffmpegDir } : {}),
    profiles,
  });
}

function clientPaths(id: SwarmClientId) {
  const f = swarmPaths();
  if (id === 'claude-code') {
    const cli = fs.existsSync(f.claudeMcp) || dirExists(path.dirname(f.claudeRules));
    const desktops = [f.desktopMcp, f.desktop3pMcp].filter(file => fs.existsSync(file) || dirExists(path.dirname(file)));
    const withCli = cli || !desktops.length;
    const mcp = [...(withCli ? [f.claudeMcp] : []), ...desktops];
    return {
      mcp,
      all: [f.claudeMcp, f.desktopMcp, f.desktop3pMcp],
      rules: withCli ? f.claudeRules : null,
      legacyRuleFiles: [f.claudeRules],
      root: path.dirname(withCli ? f.claudeRules : desktops[0]),
    };
  }
  const map: Record<Exclude<SwarmClientId, 'claude-code'>, [string, string | null, string[]]> = {
    antigravity: [f.pluginMcp, f.pluginRules, [f.geminiRules]],
    codex: [f.codexMcp, f.codexRules, [f.codexRules]],
    'gemini-cli': [f.geminiMcp, f.geminiRules, [f.geminiRules]],
    'deepseek-harness': [f.dshMcp, f.dshRules, [f.dshRules]],
    cursor: [f.cursorMcp, null, []],
    windsurf: [f.windsurfMcp, f.windsurfRules, [f.windsurfRules]],
    opencode: [f.opencodeMcp, f.opencodeRules, [f.opencodeRules]],
    cline: [dirExists(path.dirname(f.clineVsMcp)) ? f.clineVsMcp : f.clineMcp, f.clineRules, []],
  };
  const [file, rules, legacyRuleFiles] = map[id];
  return {
    mcp: [file],
    all: id === 'cline' ? [f.clineMcp, f.clineVsMcp] : [file],
    rules,
    legacyRuleFiles,
    root: id === 'antigravity'
      ? path.join(getUserHome(), '.gemini', 'config')
      : id === 'cline'
        ? path.join(getUserHome(), '.cline')
        : path.dirname(file),
  };
}

const configPathForClient = (id: SwarmClientId, f: ReturnType<typeof swarmPaths>) => (id === 'antigravity' ? f.pluginConfig : f.runtimeConfig);

function mcpEntry(id: SwarmClientId, file: string, command: string, c: Pick<StoredSwarmConfig, 'openaiWebSocket'>) {
  const f = swarmPaths();
  const script = id === 'antigravity' ? f.pluginServer : f.runtimeServer;
  const args = ['-I', '-S', '-B', '-u', script];
  const env: Record<string, string> = {
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    SWARM_CONFIG_FILE: configPathForClient(id, f),
    SWARM_STATE_DIR: swarmStateDir(),
    SWARM_RESPONSES_TRANSPORT: c.openaiWebSocket ? 'websocket' : 'http',
    ...(process.env.PHUKET_AGENT_USER_HOME !== undefined ? { PHUKET_AGENT_USER_HOME: getUserHome() } : {}),
  };
  if (id === 'opencode') return { type: 'local', command: [command, ...args], environment: env, enabled: true };
  return {
    command,
    args,
    env,
    ...(id === 'claude-code' && file === f.claudeMcp
      ? { type: 'stdio' }
      : id === 'codex'
        ? { enabled: true, startup_timeout_sec: 30, tool_timeout_sec: 300 }
        : id === 'gemini-cli'
          ? { timeout: 300000 }
          : id === 'cline'
            ? { disabled: false, autoApprove: [] }
            : {}),
  };
}

const dshInserts = (item: unknown): unknown[] => (isDshMap(item) && Array.isArray(item.insert) ? item.insert : []);
const isDshPlugin = (name: string) => (v: unknown): v is Record<string, unknown> => isDshMap(v) && v.id === name;

function configNode(id: SwarmClientId, text: string | null) {
  const doc = id === 'codex' ? parseToml(text ?? '') : parseJson(text);
  const key = id === 'codex' ? 'mcp_servers' : id === 'opencode' ? 'mcp' : 'mcpServers';
  if (doc[key] !== undefined && !isRecord(doc[key])) throw conflict('MCP servers must be a table.');
  return { doc, key, servers: own(doc[key]) };
}

function installedServers(id: SwarmClientId, src: string | null, name: string): Record<string, unknown>[] {
  if (src === null) return [];
  if (id === 'deepseek-harness') {
    return dshPatch(src).flatMap(dshInserts).filter(isDshPlugin(name)).map(p => own(p.config));
  }
  const value = configNode(id, src).servers[name];
  return isRecord(value) ? [value] : [];
}

function jsonMembers(src: string, open: number) {
  const lexer = /"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g;
  lexer.lastIndex = open + 1;
  const next = () => {
    const token = lexer.exec(src);
    if (!token) throw conflict('Invalid JSON configuration.');
    return token;
  };
  const fields: { key: string; at: number; start: number; end: number }[] = [];
  for (let name = next(); name[0] !== '}'; name = next()) {
    next(); // colon
    const value = next();
    let depth = Number(value[0] === '{' || value[0] === '[');
    while (depth) {
      const [token] = next();
      if (token === '}' || token === ']') depth--;
      else if (token === '{' || token === '[') depth++;
    }
    fields.push({ key: JSON.parse(name[0]), at: name.index, start: value.index, end: lexer.lastIndex });
    if (next()[0] === '}') break;
  }
  return fields;
}

function editJsonMember(src: string, open: number, key: string, value: object | null) {
  const fields = jsonMembers(src, open), index = fields.findIndex(f => f.key === key), field = fields[index];
  if (fields.some((f, i) => f.key === key && i !== index)) throw conflict('Duplicate managed JSON member.');
  const prior = fields[index - 1]?.end ?? open + 1, nl = src.includes('\r\n') ? '\r\n' : '\n';
  if (!value) {
    if (!field) return src;
    const end = index === 0 && fields.length > 1 ? src.indexOf(',', field.end) + 1 : field.end;
    return src.slice(0, prior) + src.slice(end);
  }
  const indent = (pos: number) => /^[ \t]*/.exec(src.slice(src.lastIndexOf('\n', pos - 1) + 1, pos))![0];
  const spaces = fields.length ? indent((field ?? fields[0]).at) : indent(open) + '  ';
  const text = JSON.stringify(value, null, 2).replace(/\n/g, nl + spaces);
  if (field) return src.slice(0, field.start) + text + src.slice(field.end);
  const at = fields.at(-1)?.end ?? open + 1;
  return src.slice(0, at) + (fields.length ? ',' : '') + nl + spaces + JSON.stringify(key) + ': ' + text + src.slice(at);
}

function renderMcpEntry(id: SwarmClientId, src: string | null, serverId: string, value: ReturnType<typeof mcpEntry> | null): string | null {
  if (id === 'deepseek-harness') {
    const patch = dshPatch(src);
    const match = isDshPlugin(serverId);
    const plugin = value && {
      id: serverId,
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: serverId, transport: 'stdio', toolCallTimeoutMs: 300000, ...value },
    };
    const nl = src?.includes('\r\n') ? '\r\n' : '\n', bom = src?.startsWith('\uFEFF') ? '\uFEFF' : '', body = (src ?? '').slice(bom.length);
    const fragment = (item: unknown) => dumpDshYaml([item]).replace(/\n/g, nl);
    const block = plugin ? fragment({ insert: [plugin] }) : '';
    const owned = patch.flatMap(dshInserts).filter(match);
    if (!owned.length) {
      if (!plugin) return src;
      const next = bom + block + body;
      try {
        if (isDeepStrictEqual(dshPatch(next), [{ insert: [plugin] }, ...patch])) return next;
      } catch { /* Flow-style patch; fall through to structured edit. */ }
    } else if (owned.length === 1 && isDshMap(patch[0]) && Object.keys(patch[0]).length === 1 && dshInserts(patch[0]).length === 1 && dshInserts(patch[0])[0] === owned[0]) {
      const prefix = fragment(patch[0]);
      if (body.startsWith(prefix)) return (bom + block + body.slice(prefix.length)) || null;
    }
    let found = false;
    const next = patch.flatMap(item => {
      if (!isDshMap(item) || !dshInserts(item).some(match)) return [item];
      const insert = dshInserts(item).flatMap(p => {
        if (!match(p)) return [p];
        const add = !found && plugin;
        found = true;
        return add ? [add] : [];
      });
      return insert.length || Object.keys(item).length > 1 ? [{ ...item, insert }] : [];
    });
    if (!found && !plugin) return src;
    if (!found) next.push({ insert: [plugin] });
    return next.length ? dumpDshYaml(next) : null;
  }

  const { doc, key, servers } = configNode(id, src);
  if (!value && !Object.hasOwn(servers, serverId)) return src;
  if (id === 'codex') {
    const source = src ?? '', section = [key, serverId];
    const rest = Object.hasOwn(servers, serverId) ? replaceTomlSubtree(source, section, null) : source;
    if (!value) return rest;
    const nl = source.includes('\r\n') ? '\r\n' : '\n';
    const envHeader = new RegExp(`\\n\\n(?=[ \\t]*\\[mcp_servers\\.${serverId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.env\\]\\n)`, 'g');
    const stanza = replaceTomlSubtree('', section, value).replace(envHeader, '\n').replace(/\n/g, nl);
    const out = rest + (rest && !rest.endsWith('\n') ? nl : '') + stanza;
    parseToml(out);
    return out;
  }

  if (!value && id === 'antigravity' && Object.keys(servers).length === 1 && Object.keys(doc).length === 1) return null;
  if (src === null) return value ? jsonText({ [key]: { [serverId]: value } }) : null;
  const root = src.indexOf('{'), maps = jsonMembers(src, root).filter(f => f.key === key);
  if (maps.length > 1) throw conflict('Duplicate MCP server tables in JSON.');
  return maps.length
    ? editJsonMember(src, maps[0].start, serverId, value)
    : editJsonMember(src, root, key, value && { [serverId]: value });
}

function dirHasAnyFile(dir: string): boolean {
  if (!dirExists(dir)) return false;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return true; }
    for (const e of entries) {
      if (e.isDirectory()) stack.push(path.join(cur, e.name));
      else return true;
    }
  }
  return false;
}

function detectLegacyForClient(id: SwarmClientId) {
  const lp = legacyPaths();
  const cp = clientPaths(id);
  let legacyHarnessInstalled = false;
  let legacySubagentInstalled = false;

  if (id === 'antigravity') {
    const hRoot = path.join(getUserHome(), '.gemini', 'config', 'plugins', LEGACY_HARNESS_SERVER_NAME);
    const sRoot = path.join(getUserHome(), '.gemini', 'config', 'plugins', LEGACY_SUBAGENT_SERVER_NAME);
    legacyHarnessInstalled ||= dirHasAnyFile(hRoot) || fs.existsSync(lp.harnessPluginManifest) || fs.existsSync(lp.harnessPluginMcp);
    legacySubagentInstalled ||= dirHasAnyFile(sRoot) || fs.existsSync(lp.subagentPluginManifest) || fs.existsSync(lp.subagentPluginMcp);
  } else {
    for (const file of cp.all) {
      try {
        const src = managedText(file);
        if (installedServers(id, src, LEGACY_HARNESS_SERVER_NAME).length > 0) legacyHarnessInstalled = true;
        if (installedServers(id, src, LEGACY_SUBAGENT_SERVER_NAME).length > 0) legacySubagentInstalled = true;
      } catch { /* Handled as configuration warning elsewhere. */ }
    }
  }

  if (id === 'cline') {
    legacyHarnessInstalled ||= fs.existsSync(lp.clineLegacyHarnessRules);
    legacySubagentInstalled ||= fs.existsSync(lp.clineLegacySubagentRules);
  } else {
    for (const ruleFile of cp.legacyRuleFiles) {
      try {
        const src = managedText(ruleFile) ?? '';
        if (legacyHarnessBlock(src)) legacyHarnessInstalled = true;
        if (legacySubagentBlock(src)) legacySubagentInstalled = true;
      } catch { /* ignore */ }
    }
  }

  return { legacyHarnessInstalled, legacySubagentInstalled };
}

export function swarmClientStates(c: StoredSwarmConfig, exe: string, display: SwarmConfig = publicConfig(c, configKeys(c))): SwarmClientState[] {
  const f = swarmPaths();
  const configMeta = new Map<string, { version: string | null; count: number }>();

  const readConfigMeta = (file: string) => {
    if (!configMeta.has(file)) {
      const parsed = parseJson(managedText(file));
      const profiles = Array.isArray(parsed.profiles) ? parsed.profiles.filter(p => isRecord(p) && p.enabled !== false).length : 0;
      const version = typeof parsed.version === 'string' ? parsed.version : null;
      configMeta.set(file, { version, count: profiles });
    }
    return configMeta.get(file)!;
  };

  return swarmClientIds.map(id => {
    const p = clientPaths(id), file = p.mcp[0], notes: string[] = [];
    const legacy = detectLegacyForClient(id);
    const state: SwarmClientState = {
      id,
      name: SWARM_CLIENT_LABELS[id],
      detected: dirExists(p.root),
      installed: false,
      rulesInstalled: false,
      supportsRules: !!p.rules,
      legacyHarnessInstalled: legacy.legacyHarnessInstalled,
      legacySubagentInstalled: legacy.legacySubagentInstalled,
      installedVersion: null,
      installedProfileCount: 0,
      mcpPath: file,
      rulesPath: p.rules,
      snippet: renderMcpEntry(id, null, SWARM_SERVER_NAME, mcpEntry(id, file, exe, c))!,
      rulesSnippet: renderSwarmRules(display, id),
      notes,
    };
    if (!p.rules) {
      notes.push(id === 'cursor' ? '将规则粘贴至 .cursor/rules/phuket-swarm.mdc。' : '请将规则手动粘贴到项目说明中。');
    }
    if (p.mcp.length > 1) notes.push('同时管理: ' + p.mcp.slice(1).join(', '));
    try {
      for (const mcpFile of p.mcp) {
        const src = managedText(mcpFile);
        state.detected ||= src !== null || (id !== 'claude-code' && dirExists(path.dirname(mcpFile)));
        for (const server of installedServers(id, src, SWARM_SERVER_NAME)) {
          state.installed = true;
          const expectedCfg = configPathForClient(id, f);
          if (own(server.env ?? server.environment).SWARM_CONFIG_FILE === expectedCfg) {
            try {
              const meta = readConfigMeta(expectedCfg);
              state.installedVersion = meta.version;
              state.installedProfileCount = meta.count;
            } catch {
              notes.push('已安装的 swarm.json 无法读取。');
            }
          }
        }
      }
      if (p.rules) state.rulesInstalled = !!swarmBlock(managedText(p.rules) ?? '');
    } catch {
      notes.push('配置文件格式异常或包含不支持的链接路径。');
    }
    return state;
  });
}

export function swarmInstallPlan(ids: SwarmClientId[], c: StoredSwarmConfig, exe: string, keys = configKeys(c)): Plan {
  const f = swarmPaths(), plan: Plan = new Map(), display = publicConfig(c, keys);
  const configText = renderSwarmConfigFile(c, false, keys);
  if (Buffer.byteLength(configText) > 2 * 1024 * 1024) {
    throw bad('Swarm configuration exceeds the runtime limit of 2 MiB.');
  }
  const serverScript = fs.readFileSync(bundledSwarmServerScript(), 'utf8');
  const engineScript = fs.readFileSync(bundledSwarmEngineScript(), 'utf8');

  if (ids.some(id => id !== 'antigravity')) {
    plan.set(f.runtimeConfig, configText);
    plan.set(f.runtimeServer, serverScript);
    plan.set(f.runtimeEngine, engineScript);
  }

  for (const id of ids) {
    const p = clientPaths(id);
    for (const file of p.mcp) {
      plan.set(file, renderMcpEntry(id, managedText(file), SWARM_SERVER_NAME, mcpEntry(id, file, exe, c)));
    }
    if (p.rules) {
      const before = managedText(p.rules);
      if (c.writeRules || before !== null) {
        plan.set(p.rules, editSwarmBlock(before ?? '', c.writeRules ? renderSwarmRules(display, id) : null));
      }
    }
    if (id === 'antigravity') {
      const manifest = parseJson(managedText(f.pluginManifest));
      plan.set(
        f.pluginManifest,
        jsonText({
          ...manifest,
          name: SWARM_SERVER_NAME,
          version: SWARM_VERSION,
          displayName: 'Phuket Swarm',
          description: 'Universal multi-agent swarm orchestration with shared message board, git worktrees, and native/CLI runtimes.',
          author: manifest.author ?? 'Phuket Agent',
          keywords: ['swarm', 'multi-agent', 'mcp', 'coding'],
          mcpConfig: './mcp_config.json',
          rules: c.writeRules ? ['./rules/AGENTS.md'] : [],
          skills: ['./skills'],
          suggestedPrompts: [
            '启动 phuket-swarm 蜂群，拆分前后端与测试由多个 worker 并行完成',
            '为并行编辑的 worker 开启 share 工作树并安排 verifier 独立验收',
            '检查蜂群留言板状态并在遇到配额问题时热切换模型',
          ],
        }),
      );
      plan.set(f.pluginSkill, renderSwarmSkill(display));
      plan.set(f.pluginConfig, configText);
      plan.set(f.pluginServer, serverScript);
      plan.set(f.pluginEngine, engineScript);
    }
  }
  return plan;
}

export function swarmUninstallPlan(ids: SwarmClientId[], removeRules: boolean): Plan {
  const plan: Plan = new Map(), f = swarmPaths();
  const cleanDirs: string[] = [];

  for (const id of ids) {
    const p = clientPaths(id);
    for (const file of p.all) {
      const src = managedText(file);
      if (src !== null) plan.set(file, renderMcpEntry(id, src, SWARM_SERVER_NAME, null));
    }
    if (removeRules && p.rules) {
      const src = managedText(p.rules);
      if (src !== null && swarmBlock(src)) {
        const rest = editSwarmBlock(src, null);
        plan.set(p.rules, (id === 'cline' || id === 'antigravity') && !rest.trim() ? null : rest);
      }
    }
    if (id === 'antigravity') {
      for (const file of [f.pluginManifest, f.pluginSkill, f.pluginConfig, f.pluginServer, f.pluginEngine]) {
        plan.set(file, null);
      }
      const root = path.join(getUserHome(), '.gemini', 'config', 'plugins', SWARM_SERVER_NAME);
      cleanDirs.push(
        path.join(root, 'server'),
        path.join(root, 'rules'),
        path.join(root, 'skills', SWARM_SERVER_NAME),
        path.join(root, 'skills'),
        root,
      );
    }
  }

  const stillUsed = swarmClientIds.some(
    id =>
      id !== 'antigravity' &&
      !ids.includes(id) &&
      clientPaths(id).all.some(file => {
        try {
          return installedServers(id, managedText(file), SWARM_SERVER_NAME).length > 0;
        } catch {
          return true;
        }
      }),
  );
  if (!stillUsed && ids.some(id => id !== 'antigravity')) {
    for (const file of [f.runtimeConfig, f.runtimeServer, f.runtimeEngine]) plan.set(file, null);
    cleanDirs.push(path.join(getDataDir(), 'swarm', 'server'));
  }

  if (cleanDirs.length) plan.cleanDirs = cleanDirs;
  return plan;
}

export function cleanupLegacyPlan(ids: SwarmClientId[], removeRules = true) {
  const plan: Plan = new Map();
  const lp = legacyPaths();
  const cleanDirs: string[] = [];
  const purgeDirs: string[] = [];
  const removedClients = new Set<SwarmClientId>();
  const removedPlugins = new Set<string>();

  const setIfChanged = (file: string, next: string | null) => {
    const before = plan.has(file) ? plan.get(file)! : managedText(file);
    if (before !== next) {
      plan.set(file, next);
      return true;
    }
    return false;
  };

  for (const id of ids) {
    const p = clientPaths(id);
    if (id === 'antigravity') {
      const harnessFiles = [
        lp.harnessPluginManifest,
        lp.harnessPluginMcp,
        lp.harnessPluginRules,
        lp.harnessPluginSkill,
        lp.harnessPluginConfig,
        lp.harnessPluginServer,
        lp.harnessPluginAstra,
      ];
      let removedH = false;
      for (const file of harnessFiles) {
        if (managedText(file) !== null) {
          plan.set(file, null);
          removedH = true;
        }
      }
      const hRoot = path.join(getUserHome(), '.gemini', 'config', 'plugins', LEGACY_HARNESS_SERVER_NAME);
      if (dirExists(hRoot)) {
        removedH = true;
        purgeDirs.push(hRoot);
      }
      if (removedH) {
        removedClients.add(id);
        removedPlugins.add(LEGACY_HARNESS_SERVER_NAME);
      }

      const subagentFiles = [
        lp.subagentPluginManifest,
        lp.subagentPluginMcp,
        lp.subagentPluginRules,
        lp.subagentPluginSkill,
        lp.subagentPluginProfiles,
        lp.subagentPluginServer,
      ];
      let removedS = false;
      for (const file of subagentFiles) {
        if (managedText(file) !== null) {
          plan.set(file, null);
          removedS = true;
        }
      }
      const sRoot = path.join(getUserHome(), '.gemini', 'config', 'plugins', LEGACY_SUBAGENT_SERVER_NAME);
      if (dirExists(sRoot)) {
        removedS = true;
        purgeDirs.push(sRoot);
      }
      if (removedS) {
        removedClients.add(id);
        removedPlugins.add(LEGACY_SUBAGENT_SERVER_NAME);
      }
    } else {
      for (const file of p.all) {
        const before = plan.has(file) ? plan.get(file)! : managedText(file);
        if (before === null) continue;
        let current: string | null = before;
        if (installedServers(id, current, LEGACY_HARNESS_SERVER_NAME).length > 0) {
          current = renderMcpEntry(id, current, LEGACY_HARNESS_SERVER_NAME, null);
          removedClients.add(id);
          removedPlugins.add(LEGACY_HARNESS_SERVER_NAME);
        }
        if (current !== null && installedServers(id, current, LEGACY_SUBAGENT_SERVER_NAME).length > 0) {
          current = renderMcpEntry(id, current, LEGACY_SUBAGENT_SERVER_NAME, null);
          removedClients.add(id);
          removedPlugins.add(LEGACY_SUBAGENT_SERVER_NAME);
        }
        if (current !== before) plan.set(file, current);
      }
    }

    if (removeRules) {
      if (id === 'cline') {
        if (managedText(lp.clineLegacyHarnessRules) !== null) {
          plan.set(lp.clineLegacyHarnessRules, null);
          removedClients.add(id);
          removedPlugins.add(LEGACY_HARNESS_SERVER_NAME);
        }
        if (managedText(lp.clineLegacySubagentRules) !== null) {
          plan.set(lp.clineLegacySubagentRules, null);
          removedClients.add(id);
          removedPlugins.add(LEGACY_SUBAGENT_SERVER_NAME);
        }
      } else {
        for (const ruleFile of p.legacyRuleFiles) {
          const before = plan.has(ruleFile) ? plan.get(ruleFile)! : managedText(ruleFile);
          if (before === null) continue;
          const hadH = !!legacyHarnessBlock(before);
          const hadS = !!legacySubagentBlock(before);
          if (!hadH && !hadS) continue;
          const stripped = stripLegacyRuleBlocks(before);
          if (setIfChanged(ruleFile, stripped)) {
            removedClients.add(id);
            if (hadH) removedPlugins.add(LEGACY_HARNESS_SERVER_NAME);
            if (hadS) removedPlugins.add(LEGACY_SUBAGENT_SERVER_NAME);
          }
        }
      }
    }
  }

  // Clean legacy shared runtime servers under ~/.phuket-agent/{harness,subagent}/server when unused.
  const remainingUses = (legacyName: string) =>
    swarmClientIds.some(
      id =>
        id !== 'antigravity' &&
        !ids.includes(id) &&
        clientPaths(id).all.some(file => {
          try {
            return installedServers(id, managedText(file), legacyName).length > 0;
          } catch {
            return true;
          }
        }),
    );

  if (!remainingUses(LEGACY_HARNESS_SERVER_NAME)) {
    for (const file of [lp.harnessRuntimeConfig, lp.harnessRuntimeServer, lp.harnessRuntimeAstra]) {
      if (managedText(file) !== null) {
        plan.set(file, null);
        removedPlugins.add(LEGACY_HARNESS_SERVER_NAME);
      }
    }
    cleanDirs.push(path.join(getDataDir(), 'harness', 'server'), path.join(getDataDir(), 'harness'));
  }

  if (!remainingUses(LEGACY_SUBAGENT_SERVER_NAME)) {
    for (const file of [lp.subagentRuntimeProfiles, lp.subagentRuntimeServer]) {
      if (managedText(file) !== null) {
        plan.set(file, null);
        removedPlugins.add(LEGACY_SUBAGENT_SERVER_NAME);
      }
    }
    cleanDirs.push(path.join(getDataDir(), 'subagent', 'server'), path.join(getDataDir(), 'subagent'));
  }

  if (cleanDirs.length) plan.cleanDirs = cleanDirs;
  if (purgeDirs.length) plan.purgeDirs = purgeDirs;
  return {
    plan,
    removedClients: [...removedClients],
    removedPlugins: [...removedPlugins],
  };
}
