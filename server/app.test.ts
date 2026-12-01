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
    assert.deepEqual(db.get('settings'), { theme: 'system', language: 'zh-CN', autoCheckUpdates: true, autoSilentUpdate: true, seenTutorialVersion: '' });
    assert.equal(db.get('harness').enableCategorySteward, false);
    assert.equal(db.get('harness').crossCategoryBoardConflict, false);
    assert.equal(db.get('subagent').baseUrl, '');
    db.set('subagent', { ...db.get('subagent'), model: 'sample' });
    db.set('settings', { ...db.get('settings'), autoCheckUpdates: false, autoSilentUpdate: false, seenTutorialVersion: APP_VERSION });
  } finally { db.close(); }
  db = new AgentDb();
  try {
    assert.equal(db.get('settings').autoSilentUpdate, false);
    assert.equal(db.get('settings').seenTutorialVersion, APP_VERSION);
    assert.equal(db.get('subagent').model, 'sample');
  } finally { db.close(); }
  assert.ok(existsSync(path.join(root, '.phuket-agent', 'phuket-agent.db')));
  assert.ok(!existsSync(process.env.PHUKET_SWITCH_HOME!));
});

test('existing settings acquire the silent-update default without re-enabling automatic checks', t => {
  isolate(t);
  const db = new AgentDb(); db.close();
  const old = { theme: 'dark', language: 'zh-CN', autoCheckUpdates: false, seenTutorialVersion: APP_VERSION };
  const sql = new DatabaseSync(path.join(process.env.PHUKET_AGENT_HOME!, 'phuket-agent.db'));
  try { sql.prepare("UPDATE documents SET value = ? WHERE name = 'settings'").run(JSON.stringify(old)); } finally { sql.close(); }
  const migrated = new AgentDb();
  try { assert.deepEqual(migrated.get('settings'), { ...old, autoSilentUpdate: true }); } finally { migrated.close(); }
});

test('Agent storage rejects an alias of the specified discovery database before creating it', t => {
  isolate(t);
  const file = process.env.PHUKET_AGENT_SWITCH_DB_PATH = path.join(process.env.PHUKET_AGENT_HOME!, 'phuket-agent.db');
  assert.throws(() => new AgentDb(), /separate/);
  assert.ok(!existsSync(file));
});

test('loopback API serves only public group data and persists validated settings', async t => {
  const root = isolate(t);
  const file = process.env.PHUKET_AGENT_SWITCH_DB_PATH = path.join(root, 'fixture.db');
  const raw = 'fixture-credential-never-in-response';
  const fixture = new DatabaseSync(file);
  try {
    fixture.exec('CREATE TABLE providers (id TEXT, apiKey TEXT)');
    fixture.prepare('INSERT INTO providers VALUES (?,?)').run('local', raw);
  } finally { fixture.close(); }
  const before = readFileSync(file);
  const db = new AgentDb();
  const server = createApp(db).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const get = (route: string) => fetch(base + route);
    const patch = (body: unknown) => fetch(`${base}/settings`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.deepEqual(await (await get('/health')).json(), { ok: true, app: 'phuket-agent', apiVersion: 1, version: APP_VERSION });
    const response = await get('/switch/status');
    const dto = await response.text();
    assert.ok(JSON.parse(dto).groups[0].hasKey);
    assert.ok(!dto.includes(raw) && !dto.includes('apiKey'));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await get('/switch/secret')).status, 404);
    assert.equal((await patch({ autoCheckUpdates: 'invalid' })).status, 400);
    assert.equal((await patch({ autoSilentUpdate: 'false' })).status, 400);
    const optOut = await fetch(`${base}/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autoSilentUpdate: false }) });
    assert.equal(optOut.status, 200); assert.equal(db.get('settings').autoSilentUpdate, false);
    assert.equal((await patch({ seenTutorialVersion: APP_VERSION })).status, 200);
    const update = await fetch(`${base}/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ theme: 'dark', language: 'zh-CN' }) });
    assert.equal(update.status, 200);
    assert.deepEqual(await (await get('/settings')).json(), { theme: 'dark', language: 'zh-CN', seenTutorialVersion: APP_VERSION, autoCheckUpdates: true, autoSilentUpdate: false });
    assert.equal((await fetch(`${base}/settings`, { headers: { Origin: 'https://frontend.example' } })).status, 403);
    assert.deepEqual(readFileSync(file), before);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    db.close();
  }
});
