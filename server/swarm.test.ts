import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { SWARM_SERVER_NAME, SWARM_VERSION } from '../shared/constants.js';
import {
  swarmClientIds,
  type ApplySwarmResult,
  type CleanupLegacyResult,
  type KillSwarmMemberResponse,
  type PostSwarmBoardResponse,
  type SwarmBoardSnapshot,
  type SwarmBoardsResponse,
  type SwarmStatus,
  type SwarmUsageResponse,
} from '../shared/types.js';
import { createApp } from './app.js';
import { legacyPaths, swarmPaths, swarmStateDir } from './configFiles.js';
import { AgentDb } from './db.js';
import { DshJsExpr, dshPatch } from './dshYaml.js';
import { testSwarm } from './swarmManager.js';
import { switchDbPath } from './switchBridge.js';
import { isolate } from './test/fixtures.js';

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex',
);

const hasBundledSwarm = () =>
  fs.existsSync(path.resolve(import.meta.dirname, '..', 'swarm', 'swarm_mcp_server.py')) &&
  fs.existsSync(path.resolve(import.meta.dirname, '..', 'swarm', 'swarm_engine.py'));

function makeSwitchDb(rows: Array<Record<string, unknown>>) {
  const file = switchDbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE providers (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO providers VALUES (?, ?)');
    for (const row of rows) insert.run(String(row.id), JSON.stringify(row));
  } finally {
    db.close();
  }
}

async function withServer(fn: (base: string, db: AgentDb) => Promise<void>) {
  const db = new AgentDb();
  const server = createApp(db).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    await fn(base, db);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    db.close();
  }
}

test('Swarm config CRUD, Switch binding, gemini-native protocol, and secret redaction', async t => {
  isolate(t);
  const manualKey = 'sk-manual-secret-99887766';
  const switchKey = 'sk-switch-secret-55443322';
  makeSwitchDb([
    {
      id: 'sw-gemini',
      name: 'Gemini Pool',
      groupName: 'Gemini Pro',
      protocol: 'gemini-native',
      baseUrl: 'https://gemini.example.test/v1beta',
      apiKey: switchKey,
      model: 'gemini-3-pro',
      availableModels: ['gemini-3-pro', 'gemini-3-flash'],
      notes: 'google native',
    },
  ]);

  await withServer(async (base, db) => {
    const putRes = await fetch(`${base}/swarm`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defaultProfileId: 'primary',
        defaultRuntime: 'native',
        defaultWorkspaceMode: 'share',
        allowedRuntimes: ['native', 'codex', 'deepseek-harness'],
        openaiWebSocket: true,
        modelNotes: { 'gpt-6.2-astra': `Lead model ${manualKey}` },
        modelRuntimes: { 'gpt-6.2-astra': 'native', 'gpt-6.2-sol': 'codex' },
        profiles: [
          {
            id: 'primary',
            name: 'Primary Pool',
            enabled: true,
            keySource: 'manual',
            protocol: 'openai-responses',
            baseUrl: 'https://openai.example.test/v1',
            apiKey: manualKey,
            model: 'gpt-6.2-astra',
            models: ['gpt-6.2-astra', 'gpt-6.2-sol'],
            reasoningEffort: 'max',
            maxContextTokens: 1_000_000,
            notes: `uses ${manualKey}`,
          },
          {
            id: 'gem',
            name: 'Gemini Switch',
            enabled: true,
            keySource: 'phuket-switch',
            switchProviderId: 'sw-gemini',
            model: 'gemini-3-flash',
          },
        ],
      }),
    });
    assert.equal(putRes.status, 200);
    const bodyText = await putRes.text();
    assert.ok(!bodyText.includes(manualKey), 'manual key must never appear in response');
    assert.ok(!bodyText.includes(switchKey), 'switch key must never appear in response');

    const status = JSON.parse(bodyText) as SwarmStatus;
    assert.equal(status.version, SWARM_VERSION);
    assert.equal(status.config.defaultProfileId, 'primary');
    assert.equal(status.config.profiles.length, 2);
    assert.equal(status.config.profiles[0].maskedKey, '****7766');
    assert.equal(status.config.profiles[0].hasKey, true);
    assert.equal(status.config.profiles[1].protocol, 'gemini-native');
    assert.equal(status.config.profiles[1].model, 'gemini-3-flash');
    assert.equal(status.config.profiles[1].hasKey, true);

    // Switch credentials must NEVER be stored in phuket-agent.db.
    const stored = db.get('swarm');
    const storedGem = stored.profiles.find(p => p.id === 'gem');
    assert.equal(storedGem?.apiKey, '');
    assert.equal(storedGem?.baseUrl, '');

    // Reject retaining old manual key across origin change.
    const badOrigin = await fetch(`${base}/swarm`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        profiles: [
          {
            id: 'primary',
            name: 'Primary Pool',
            keySource: 'manual',
            baseUrl: 'https://evil.example.test/v1',
            model: 'gpt-6.2-astra',
          },
        ],
      }),
    });
    assert.equal(badOrigin.status, 400);

    // Reject disallowed runtime reference.
    const badRt = await fetch(`${base}/swarm`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allowedRuntimes: ['native'],
        modelRuntimes: { 'gpt-6.2-sol': 'codex' },
      }),
    });
    assert.equal(badRt.status, 400);
  });
});

test('9-client Swarm deploy, preview-diff, DeepSeek Harness YAML preservation, remove, and legacy cleanup', async t => {
  isolate(t);
  const f = swarmPaths();
  const lp = legacyPaths();
  const apiKey = 'sk-deploy-test-key-4242';

  // Seed existing DeepSeek Harness cordis.patch.yml with comments, !!js expression, legacy plugins, and user AGENTS.md.
  fs.mkdirSync(path.dirname(f.dshMcp), { recursive: true });
  const initialDshYaml = `# user comment preserved\n- insert:\n    - id: custom-tool\n      name: '@example/custom'\n      config:\n        expr: !!js '1 + 1'\n    - id: phuket-harness\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: phuket-harness\n    - id: gpt-astra-subagent\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: gpt-astra-subagent\n`;
  fs.writeFileSync(f.dshMcp, initialDshYaml, 'utf8');
  fs.writeFileSync(
    f.dshRules,
    'User DSH note\n<!-- PHUKET_SWITCH_HARNESS_START -->\nold harness\n<!-- PHUKET_SWITCH_HARNESS_END -->\n<!-- PHUKET_SWITCH_SUBAGENT_START -->\nold subagent\n<!-- PHUKET_SWITCH_SUBAGENT_END -->\nFooter note\n',
    'utf8',
  );

  // Seed existing Codex TOML with user section and legacy entries.
  fs.mkdirSync(path.dirname(f.codexMcp), { recursive: true });
  fs.writeFileSync(
    f.codexMcp,
    '# Codex config\nmodel = "gpt-5"\n\n[mcp_servers.foreign]\ncommand = "node"\n\n[mcp_servers.phuket-harness]\ncommand = "python"\n\n[mcp_servers.gpt-astra-subagent]\ncommand = "python"\n',
    'utf8',
  );

  // Seed legacy Antigravity plugins (including __pycache__) and GEMINI.md legacy blocks.
  for (const file of [lp.harnessPluginManifest, lp.harnessPluginMcp, lp.harnessPluginServer, lp.subagentPluginManifest, lp.subagentPluginMcp, lp.subagentPluginServer]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, file.endsWith('.json') ? '{"name":"legacy"}\n' : '# py\n', 'utf8');
  }
  const pycacheDir = path.join(path.dirname(lp.harnessPluginServer), '__pycache__');
  fs.mkdirSync(pycacheDir, { recursive: true });
  fs.writeFileSync(path.join(pycacheDir, 'cached.pyc'), 'pyc');
  // Seed older v1 helper scripts (direct_net.py / README.md) to verify full plugin folder purge.
  fs.writeFileSync(path.join(path.dirname(lp.harnessPluginServer), 'direct_net.py'), '# old v1 helper\n');
  fs.writeFileSync(path.join(path.dirname(lp.subagentPluginManifest), 'README.md'), '# old readme\n');

  fs.mkdirSync(path.dirname(f.geminiRules), { recursive: true });
  fs.writeFileSync(
    f.geminiRules,
    'My Gemini instructions\n<!-- PHUKET_SWITCH_HARNESS_START -->\nlegacy\n<!-- PHUKET_SWITCH_HARNESS_END -->\n',
    'utf8',
  );

  // Seed legacy Cline rules and legacy shared runtimes.
  for (const file of [lp.clineLegacyHarnessRules, lp.clineLegacySubagentRules, lp.harnessRuntimeServer, lp.subagentRuntimeServer]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'legacy', 'utf8');
  }

  await withServer(async base => {
    const initial = (await (await fetch(`${base}/swarm`)).json()) as SwarmStatus;
    assert.equal(initial.hasLegacyInstalled, true);
    const ag = initial.clients.find(c => c.id === 'antigravity')!;
    const dsh = initial.clients.find(c => c.id === 'deepseek-harness')!;
    const codex = initial.clients.find(c => c.id === 'codex')!;
    assert.equal(ag.legacyHarnessInstalled, true);
    assert.equal(ag.legacySubagentInstalled, true);
    assert.equal(dsh.legacyHarnessInstalled, true);
    assert.equal(dsh.legacySubagentInstalled, true);
    assert.equal(codex.legacyHarnessInstalled, true);

    const payload = {
      targets: [...swarmClientIds],
      defaultProfileId: 'default',
      openaiWebSocket: true,
      profiles: [
        {
          id: 'default',
          name: 'Default',
          enabled: true,
          keySource: 'manual',
          protocol: 'openai-responses',
          baseUrl: 'https://api.example.test/v1',
          apiKey,
          model: 'gpt-6.2-astra',
          models: ['gpt-6.2-astra'],
          reasoningEffort: 'max',
          maxContextTokens: 1_000_000,
        },
      ],
    };

    assert.equal(hasBundledSwarm(), true, 'bundled swarm Python files must exist');
    // Preview diff must redact secrets and never mutate disk.
      const prevRes = await fetch(`${base}/swarm/preview-diff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(prevRes.status, 200);
      const prevText = await prevRes.text();
      assert.ok(!prevText.includes(apiKey));
      assert.equal(fs.existsSync(f.pluginManifest), false);

      // Apply to all 9 clients.
      const applyRes = await fetch(`${base}/swarm/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(applyRes.status, 200);
      const applyText = await applyRes.text();
      assert.ok(!applyText.includes(apiKey));
      const applied = JSON.parse(applyText) as ApplySwarmResult;
      assert.equal(applied.system.applied, true);
      assert.ok(applied.system.backupId);
      assert.equal(applied.status.clients.every(c => c.installed), true);

      // Verify Antigravity plugin files & swarm.json schema.
      assert.ok(fs.existsSync(f.pluginManifest));
      assert.ok(fs.existsSync(f.pluginMcp));
      assert.ok(fs.existsSync(f.pluginRules));
      assert.ok(fs.existsSync(f.pluginSkill));
      assert.ok(fs.existsSync(f.pluginServer));
      assert.ok(fs.existsSync(f.pluginEngine));
      const writtenCfg = JSON.parse(fs.readFileSync(f.pluginConfig, 'utf8'));
      assert.equal(writtenCfg.version, SWARM_VERSION);
      assert.equal(writtenCfg.default_profile, 'default');
      assert.equal(writtenCfg.openai_websocket, true);
      assert.equal(writtenCfg.profiles[0].api_key, apiKey);

      // Verify DSH YAML preserved !!js expression and added phuket-swarm.
      const dshAfter = fs.readFileSync(f.dshMcp, 'utf8');
      const dshParsed = dshPatch(dshAfter);
      const allInserts = dshParsed.flatMap((x: any) => x.insert ?? []);
      assert.ok(allInserts.some((p: any) => p.id === SWARM_SERVER_NAME));
      const custom = allInserts.find((p: any) => p.id === 'custom-tool');
      assert.ok(custom.config.expr instanceof DshJsExpr);
      assert.equal(custom.config.expr.source, '1 + 1');
      assert.match(fs.readFileSync(f.dshRules, 'utf8'), /PHUKET_SWARM_START/);

    // Run legacy cleanup across all 9 clients.
    const cleanRes = await fetch(`${base}/swarm/cleanup-legacy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(cleanRes.status, 200);
    const cleaned = (await cleanRes.json()) as CleanupLegacyResult;
    assert.equal(cleaned.status.hasLegacyInstalled, false);
    assert.ok(cleaned.removedPlugins.includes('phuket-harness'));
    assert.ok(cleaned.removedPlugins.includes('gpt-astra-subagent'));

    // Legacy Antigravity plugin folders completely gone, user GEMINI.md text preserved.
    assert.equal(fs.existsSync(path.dirname(lp.harnessPluginManifest)), false);
    assert.equal(fs.existsSync(path.dirname(lp.subagentPluginManifest)), false);
    assert.match(fs.readFileSync(f.geminiRules, 'utf8'), /My Gemini instructions/);
    assert.doesNotMatch(fs.readFileSync(f.geminiRules, 'utf8'), /PHUKET_SWITCH_HARNESS_START/);

    // DSH YAML preserved custom !!js and phuket-swarm (if deployed), removed legacy plugins.
    const dshCleaned = fs.readFileSync(f.dshMcp, 'utf8');
    const insertsAfterClean = dshPatch(dshCleaned).flatMap((x: any) => x.insert ?? []);
    assert.ok(insertsAfterClean.some((p: any) => p.id === 'custom-tool' && p.config.expr instanceof DshJsExpr));
    assert.ok(!insertsAfterClean.some((p: any) => p.id === 'phuket-harness' || p.id === 'gpt-astra-subagent'));
    const dshRulesAfterClean = fs.readFileSync(f.dshRules, 'utf8');
    assert.match(dshRulesAfterClean, /User DSH note/);
    assert.match(dshRulesAfterClean, /Footer note/);
    assert.doesNotMatch(dshRulesAfterClean, /PHUKET_SWITCH_HARNESS_START|PHUKET_SWITCH_SUBAGENT_START/);

    // Codex preserved foreign MCP server, removed legacy entries.
    const codexCleaned = fs.readFileSync(f.codexMcp, 'utf8');
    assert.match(codexCleaned, /\[mcp_servers\.foreign\]/);
    assert.doesNotMatch(codexCleaned, /phuket-harness|gpt-astra-subagent/);

    // phuket-swarm remained installed after legacy cleanup!
    assert.equal(cleaned.status.clients.every(c => c.installed), true);
    assert.match(dshRulesAfterClean, /PHUKET_SWARM_START/);

    // Remove phuket-swarm from all 9 clients cleanly.
    const remRes = await fetch(`${base}/swarm/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targets: [...swarmClientIds], removeRules: true }),
    });
    assert.equal(remRes.status, 200);
    const removed = (await remRes.json()) as ApplySwarmResult;
    assert.equal(removed.status.clients.every(c => !c.installed), true);
    assert.equal(fs.existsSync(f.pluginManifest), false);
    assert.equal(fs.existsSync(f.runtimeServer), false);
  });
});

test('Live Swarm Board API: list, snapshot, validated screenshots, post, kill + workspace cleanup, delete', async t => {
  const root = isolate(t);
  const swarmId = 'demo-swarm';
  const dir = path.join(swarmStateDir(), 'swarms', swarmId);
  const wsDir = path.join(dir, 'workspaces', 'backend');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'temp.txt'), 'worktree');

  const pngFile = path.join(root, 'proof.png');
  fs.writeFileSync(pngFile, PNG_1X1);
  const fakePng = path.join(root, 'not-a-png.png');
  fs.writeFileSync(fakePng, 'plain text pretending to be png');

  const ts = Math.floor(Date.now() / 1000) - 60;
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({ swarm_id: swarmId, title: 'v2 Rewrite', workspace: root, created_at: ts, updated_at: ts, archived: false }),
  );
  fs.writeFileSync(
    path.join(dir, 'plan.json'),
    JSON.stringify({
      goal: { title: 'Ship Swarm v2', line: 'Unify backend and frontend' },
      tasks: { backend: 'Build API', frontend: 'Build Hub' },
      threads: [{ id: 'core', title: 'Core', goal: 'Contracts & Engine', tasks: ['backend'] }],
      updated_at: ts,
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'roster.json'),
    JSON.stringify({
      backend: {
        name: 'backend',
        model: 'gpt-6.2-astra',
        profile: 'default',
        runtime: 'native',
        state: 'working',
        workspace_mode: 'share',
        workspace_path: wsDir,
        channels: ['main', 'api'],
        parent: 'coordinator',
        forked_from: null,
        parked_on: null,
        parked_since: null,
        last_read_seq: 1,
        last_post_seq: 1,
        last_post_at: ts,
        error: null,
        created_at: ts,
        updated_at: ts,
        usage: { input_tokens: 1000, cached_tokens: 750, output_tokens: 200, reasoning_tokens: 50 },
      },
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'channels.json'),
    JSON.stringify({
      main: { name: 'main', topic: 'General', creator: 'coordinator', archived: false, subscribers: ['backend'], created_at: ts },
      api: { name: 'api', topic: 'API work', creator: 'coordinator', archived: false, subscribers: ['backend'], created_at: ts },
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'board.jsonl'),
    [
      JSON.stringify({
        seq: 1,
        ts,
        sender: 'backend',
        channel: 'main',
        text: `@coordinator [done] Ready with token sk-secret-abc123\nScreenshot: ${pngFile} | Valid PNG\nScreenshot: ${fakePng} | Invalid PNG`,
        mentions: ['coordinator'],
        screenshots: [
          { path: pngFile, caption: 'Valid PNG' },
          { path: fakePng, caption: 'Invalid PNG' },
        ],
        kind: 'done',
      }),
      JSON.stringify({
        seq: 2,
        ts: ts + 5,
        sender: 'backend',
        channel: 'api',
        text: 'Contract posted on #api',
        mentions: [],
        screenshots: [],
        kind: 'message',
      }),
    ].join('\n') + '\n',
  );

  await withServer(async base => {
    const list = (await (await fetch(`${base}/swarm/boards`)).json()) as SwarmBoardsResponse;
    assert.equal(list.swarms.length, 1);
    assert.equal(list.swarms[0].swarmId, swarmId);
    assert.equal(list.swarms[0].workingCount, 1);
    assert.equal(list.swarms[0].messageCount, 2);
    assert.equal(list.swarms[0].screenshotCount, 2);

    const board = (await (await fetch(`${base}/swarm/board?swarmId=${swarmId}&channel=main`)).json()) as SwarmBoardSnapshot;
    assert.equal(board.messages.length, 1);
    assert.ok(!board.messages[0].text.includes('sk-secret-abc123'));
    assert.equal(board.screenshots.length, 2);
    assert.equal(board.screenshots[0].available, true);
    assert.ok(board.screenshots[0].url);
    assert.equal(board.screenshots[1].available, false);
    assert.equal(board.screenshots[1].url, null);

    // Valid screenshot serves image/png; invalid magic bytes returns 404.
    const shotRes = await fetch(`http://127.0.0.1:${new URL(base).port}${board.screenshots[0].url}`);
    assert.equal(shotRes.status, 200);
    assert.equal(shotRes.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await shotRes.arrayBuffer()), PNG_1X1);

    const badShotRes = await fetch(`${base}/swarm/board/screenshot?swarmId=${swarmId}&seq=1&index=1`);
    assert.equal(badShotRes.status, 404);

    // Post message from Desktop UI.
    const postRes = await fetch(`${base}/swarm/board/post`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ swarmId, channel: 'api', text: '@backend please check sk-leak-999' }),
    });
    assert.equal(postRes.status, 200);
    const posted = (await postRes.json()) as PostSwarmBoardResponse;
    assert.equal(posted.headSeq, 3);
    assert.deepEqual(posted.message.mentions, ['backend']);
    assert.ok(!posted.message.text.includes('sk-leak-999'));

    // Kill member & verify managed share workspace cleaned up.
    const killRes = await fetch(`${base}/swarm/board/kill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ swarmId, name: 'backend' }),
    });
    assert.equal(killRes.status, 200);
    assert.equal(((await killRes.json()) as KillSwarmMemberResponse).state, 'killed');
    assert.equal(fs.existsSync(wsDir), false);

    // Delete board cleanly.
    const delRes = await fetch(`${base}/swarm/board?swarmId=${swarmId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 204);
    assert.equal(fs.existsSync(dir), false);
    assert.deepEqual(((await (await fetch(`${base}/swarm/boards`)).json()) as SwarmBoardsResponse).swarms, []);
  });
});

test('Swarm Usage merges live Swarm sessions with read-only legacy archive', async t => {
  isolate(t);
  const swarmSessionsDir = path.join(swarmStateDir(), 'swarms', 's1', 'sessions');
  fs.mkdirSync(swarmSessionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(swarmStateDir(), 'swarms', 's1', 'meta.json'),
    JSON.stringify({ swarm_id: 's1', title: 'Refactor Auth' }),
  );
  fs.writeFileSync(
    path.join(swarmSessionsDir, 'backend.json'),
    JSON.stringify({
      session_id: 's1:backend',
      swarm_id: 's1',
      member: 'backend',
      runtime: 'native',
      model: 'gpt-6.2-astra',
      protocol: 'openai-responses',
      turns: 4,
      total_input_tokens: 10000,
      total_cached_tokens: 8000,
      total_output_tokens: 2000,
      total_reasoning_tokens: 500,
      max_context_tokens: 1_000_000,
      compactions: 0,
      chunk_compactions: 1,
      updated_at: Date.parse('2026-12-10T10:00:00Z') / 1000,
    }),
  );

  const legacyDir = path.join(process.env.PHUKET_HARNESS_DATA!, 'sessions');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(
    path.join(legacyDir, 'old-sess.json'),
    JSON.stringify({
      session_id: 'old-sess',
      team_id: 'old-team',
      agent_id: 'worker-a',
      harness_type: 'astra-native',
      model: 'claude-opus-5-5',
      protocol: 'anthropic-messages',
      turns: 2,
      total_input_tokens: 5000,
      total_cached_tokens: 2500,
      total_output_tokens: 1000,
      total_reasoning_tokens: 0,
      updated_at: Date.parse('2026-12-09T08:00:00Z') / 1000,
    }),
  );

  await withServer(async base => {
    const usage = (await (await fetch(`${base}/swarm/usage`)).json()) as SwarmUsageResponse;
    assert.equal(usage.totals.sessionCount, 2);
    assert.equal(usage.totals.inputTokens, 15000);
    assert.equal(usage.totals.cachedTokens, 10500);
    assert.equal(usage.totals.outputTokens, 3000);
    assert.equal(usage.totals.totalTokens, 18000);
    assert.equal(usage.bySource.swarm.sessionCount, 1);
    assert.equal(usage.bySource.swarm.swarmCount, 1);
    assert.equal(usage.bySource.legacy.sessionCount, 1);
    assert.equal(usage.byModel.length, 2);
    assert.equal(usage.byDay.length, 2);
    assert.equal(usage.sessions[0].source, 'swarm');
    assert.equal(usage.sessions[1].source, 'legacy');
  });
});

test('testSwarm verifies upstream protocols and MCP handshake', async t => {
  isolate(t);
  const db = new AgentDb();
  try {
    const seenHeaders: Array<{ url: string; auth: string | null; anthropic: string | null; goog: string | null }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenHeaders.push({
        url: String(input),
        auth: headers.get('authorization'),
        anthropic: headers.get('x-api-key'),
        goog: headers.get('x-goog-api-key'),
      });
      return Response.json({ data: [{ id: 'm1' }] });
    }) as typeof fetch;

    const res = await testSwarm(
      db,
      {
        keySource: 'manual',
        protocol: 'gemini-native',
        baseUrl: 'https://gemini.example.test',
        apiKey: 'AIzaTestKey1234567890',
        model: 'gemini-3-pro',
        testUpstream: true,
      },
      mockFetch,
    );
    assert.equal(res.upstreamOk, true);
    assert.equal(seenHeaders[0].url, 'https://gemini.example.test/v1beta/models');
    assert.equal(seenHeaders[0].goog, 'AIzaTestKey1234567890');
    assert.ok(!JSON.stringify(res).includes('AIzaTestKey1234567890'));
    assert.equal(res.ok, true);
    assert.equal(res.serverVersion, SWARM_VERSION);
    assert.ok(res.tools.includes('swarm'));
    assert.ok(res.tools.includes('post_message'));
    assert.ok(res.tools.includes('read_board'));
    assert.ok(res.tools.includes('swarm_wait'));
  } finally {
    db.close();
  }
});
