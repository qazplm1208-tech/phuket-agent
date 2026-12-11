import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { APP_VERSION } from '../shared/constants.js';
import { createApp } from './app.js';
import { AgentDb } from './db.js';
import { isolate } from './test/fixtures.js';

test('Agent documents persist independently of optional Switch discovery', t => {
  const root = isolate(t);
  delete process.env.PHUKET_AGENT_HOME;
  let db = new AgentDb();
  try {
    assert.deepEqual(db.get('settings'), {
      theme: 'system',
      language: 'zh-CN',
      autoCheckUpdates: true,
      autoSilentUpdate: true,
      seenTutorialVersion: '',
    });
    const swarm = db.get('swarm');
    assert.equal(swarm.defaultRuntime, 'native');
    assert.equal(swarm.defaultWorkspaceMode, 'inherit');
    assert.equal(swarm.openaiWebSocket, true);
    assert.deepEqual(swarm.profiles, []);
    db.set('swarm', {
      ...swarm,
      defaultProfileId: 'sample',
      profiles: [
        {
          id: 'sample',
          name: 'Sample',
          enabled: true,
          keySource: 'manual',
          switchProviderId: null,
          groupName: '',
          maskedKey: '****1234',
          hasKey: true,
          apiKey: 'sk-sample-1234',
          protocol: 'openai-responses',
          baseUrl: 'https://api.example.test/v1',
          model: 'gpt-6.2-astra',
          models: ['gpt-6.2-astra'],
          notes: '',
          reasoningEffort: 'max',
          maxContextTokens: 1_000_000,
        },
      ],
    });
    db.set('settings', {
      ...db.get('settings'),
      autoCheckUpdates: false,
      autoSilentUpdate: false,
      seenTutorialVersion: APP_VERSION,
    });
  } finally {
    db.close();
  }
  db = new AgentDb();
  try {
    assert.equal(db.get('settings').autoSilentUpdate, false);
    assert.equal(db.get('settings').seenTutorialVersion, APP_VERSION);
    assert.equal(db.get('swarm').defaultProfileId, 'sample');
    assert.equal(db.get('swarm').profiles[0]?.model, 'gpt-6.2-astra');
  } finally {
    db.close();
  }
  assert.ok(existsSync(path.join(root, '.phuket-agent', 'phuket-agent.db')));
  assert.ok(!existsSync(process.env.PHUKET_SWITCH_HOME!));
});

test('existing v1.x subagent + harness DB migrates losslessly to v2.0 swarm on first boot', t => {
  isolate(t);
  const file = path.join(process.env.PHUKET_AGENT_HOME!, 'phuket-agent.db');
  const first = new AgentDb();
  first.close();

  const sql = new DatabaseSync(file);
  try {
    sql.prepare("DELETE FROM documents WHERE name = 'swarm'").run();
    const insert = sql.prepare('INSERT OR REPLACE INTO documents(name, value) VALUES (?, ?)');
    insert.run(
      'subagent',
      JSON.stringify({
        keySource: 'manual',
        switchProviderId: null,
        groupName: 'Pro 500',
        apiKey: 'sk-legacy-default-key',
        maskedKey: '****-key',
        protocol: 'openai-responses',
        baseUrl: 'https://pro.example.test/v1',
        model: 'gpt-6.2-astra',
        models: ['gpt-6.2-astra', 'gpt-6.2-sol'],
        notes: 'main pool',
        reasoningEffort: 'max',
        maxContextTokens: 1_000_000,
        enableChunkCompaction: true,
        compactTriggerPct: 85,
        compactKeepRecentGroups: 3,
        defaultMode: 'edit',
        writeRules: true,
        pythonPath: 'C:\\Python313\\python.exe',
        customInstructions: 'Always verify tests.',
        targets: { antigravity: true, 'deepseek-harness': true, codex: false },
        profiles: [
          {
            id: 'deepseek-1017',
            name: 'DeepSeek',
            enabled: true,
            keySource: 'phuket-switch',
            switchProviderId: 'prov-ds-1',
            groupName: 'Deepseek-1017',
            apiKey: '',
            maskedKey: '',
            protocol: 'openai-responses',
            baseUrl: '',
            model: 'deepseek-v4.1-flash',
            models: ['deepseek-v4.1-flash'],
            notes: 'backup',
            reasoningEffort: 'high',
            maxContextTokens: 256000,
          },
        ],
        updatedAt: '2026-10-01T00:00:00.000Z',
      }),
    );
    insert.run(
      'harness',
      JSON.stringify({
        allowedRuntimes: ['astra-native', 'codex', 'opencode', 'deepseek-harness'],
        defaultRuntime: 'astra-native',
        defaultWorkspaceMode: 'worktree',
        defaultMode: 'edit',
        modelNotes: { 'gpt-6.2-astra': 'backend lead' },
        modelRuntimes: { 'gpt-6.2-astra': 'astra-native', 'gpt-6.2-sol': 'codex', 'old-model': 'opencode' },
        teamInstructions: 'Stay lean.',
        writeRules: true,
        targets: { antigravity: true, codex: true },
        updatedAt: '2026-10-02T00:00:00.000Z',
      }),
    );
  } finally {
    sql.close();
  }

  const migrated = new AgentDb();
  try {
    const swarm = migrated.get('swarm');
    assert.equal(swarm.defaultProfileId, 'default');
    assert.equal(swarm.profiles.length, 2);
    assert.equal(swarm.profiles[0].id, 'default');
    assert.equal(swarm.profiles[0].apiKey, 'sk-legacy-default-key');
    assert.equal(swarm.profiles[0].model, 'gpt-6.2-astra');
    assert.equal(swarm.profiles[1].id, 'deepseek-1017');
    assert.equal(swarm.profiles[1].keySource, 'phuket-switch');
    assert.equal(swarm.profiles[1].switchProviderId, 'prov-ds-1');
    assert.equal(swarm.defaultRuntime, 'native');
    assert.equal(swarm.defaultWorkspaceMode, 'share');
    assert.deepEqual(swarm.allowedRuntimes, ['native', 'codex', 'deepseek-harness']);
    assert.deepEqual(swarm.modelRuntimes, { 'gpt-6.2-astra': 'native', 'gpt-6.2-sol': 'codex' });
    assert.deepEqual(swarm.modelNotes, { 'gpt-6.2-astra': 'backend lead' });
    assert.equal(swarm.pythonPath, 'C:\\Python313\\python.exe');
    assert.equal(swarm.targets.antigravity, true);
    assert.equal(swarm.targets['deepseek-harness'], true);
    assert.equal(swarm.targets.codex, true);
    assert.equal(swarm.targets.cursor, false);
    assert.equal(swarm.openaiWebSocket, true);
    assert.match(swarm.customInstructions ?? '', /Always verify tests/);
    assert.match(swarm.customInstructions ?? '', /Stay lean/);
  } finally {
    migrated.close();
  }
});

test('existing settings acquire the silent-update default without re-enabling automatic checks', t => {
  isolate(t);
  const db = new AgentDb();
  db.close();
  const old = { theme: 'dark', language: 'zh-CN', autoCheckUpdates: false, seenTutorialVersion: APP_VERSION };
  const sql = new DatabaseSync(path.join(process.env.PHUKET_AGENT_HOME!, 'phuket-agent.db'));
  try {
    sql.prepare("UPDATE documents SET value = ? WHERE name = 'settings'").run(JSON.stringify(old));
  } finally {
    sql.close();
  }
  const migrated = new AgentDb();
  try {
    assert.deepEqual(migrated.get('settings'), { ...old, autoSilentUpdate: true });
  } finally {
    migrated.close();
  }
});

test('Agent storage rejects an alias of the specified discovery database before creating it', t => {
  isolate(t);
  const file = (process.env.PHUKET_AGENT_SWITCH_DB_PATH = path.join(process.env.PHUKET_AGENT_HOME!, 'phuket-agent.db'));
  assert.throws(() => new AgentDb(), /separate/);
  assert.ok(!existsSync(file));
});

test('loopback API serves v2 health, public group data, and validated settings while blocking legacy routes', async t => {
  const root = isolate(t);
  const file = (process.env.PHUKET_AGENT_SWITCH_DB_PATH = path.join(root, 'fixture.db'));
  const raw = 'fixture-credential-never-in-response';
  const fixture = new DatabaseSync(file);
  try {
    fixture.exec('CREATE TABLE providers (id TEXT, apiKey TEXT)');
    fixture.prepare('INSERT INTO providers VALUES (?,?)').run('local', raw);
  } finally {
    fixture.close();
  }
  const before = readFileSync(file);
  const db = new AgentDb();
  const server = createApp(db).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const get = (route: string) => fetch(base + route);
    const patch = (body: unknown) =>
      fetch(`${base}/settings`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.deepEqual(await (await get('/health')).json(), {
      ok: true,
      app: 'phuket-agent',
      apiVersion: 2,
      version: APP_VERSION,
    });
    assert.equal((await get('/subagent')).status, 404);
    assert.equal((await get('/harness')).status, 404);

    const response = await get('/switch/status');
    const dto = await response.text();
    assert.ok(JSON.parse(dto).groups[0].hasKey);
    assert.ok(!dto.includes(raw) && !dto.includes('apiKey'));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await get('/switch/secret')).status, 404);
    assert.equal((await patch({ autoCheckUpdates: 'invalid' })).status, 400);
    assert.equal((await patch({ autoSilentUpdate: 'false' })).status, 400);
    const optOut = await fetch(`${base}/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoSilentUpdate: false }),
    });
    assert.equal(optOut.status, 200);
    assert.equal(db.get('settings').autoSilentUpdate, false);
    assert.equal((await patch({ seenTutorialVersion: APP_VERSION })).status, 200);
    const update = await fetch(`${base}/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: 'dark', language: 'zh-CN' }),
    });
    assert.equal(update.status, 200);
    assert.deepEqual(await (await get('/settings')).json(), {
      theme: 'dark',
      language: 'zh-CN',
      seenTutorialVersion: APP_VERSION,
      autoCheckUpdates: true,
      autoSilentUpdate: false,
    });
    assert.equal((await fetch(`${base}/settings`, { headers: { Origin: 'https://frontend.example' } })).status, 403);
    assert.deepEqual(readFileSync(file), before);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    db.close();
  }
});
