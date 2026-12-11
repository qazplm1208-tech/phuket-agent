import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { detectLocalSwitch, resolveSwitchProviderSecret, switchDbPath } from './switchBridge.js';
import { isolate } from './test/fixtures.js';

const key = 'fixture-private-value-12345';
const record = { id: 'planner', name: 'Planner', groupId: 'ops', groupName: '', appType: 'desktop', protocol: 'openai-responses',
  baseUrl: 'https://provider.example/v1', apiKey: key, model: 'm-1', availableModels: ['m-2', 'm-1', '', 'm-2'], isCurrent: true,
  notes: `rotation ${key}`, extraPrivateField: 'not-for-renderers' };
function make(file: string, initialize: (db: DatabaseSync) => void) {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try { initialize(db); } finally { db.close(); }
}
function snapshot(file: string) {
  return { bytes: readFileSync(file), mtime: statSync(file, { bigint: true }).mtimeNs, files: readdirSync(path.dirname(file)).sort() };
}

test('Switch schema maps phuketGroupId and phuketGroupName into safe discovery metadata', t => {
  isolate(t);
  const file = switchDbPath();
  make(file, db => {
    db.exec('CREATE TABLE providers(id TEXT, name TEXT, phuketGroupId INTEGER, phuketGroupName TEXT, apiKey TEXT)');
    db.prepare('INSERT INTO providers VALUES (?, ?, ?, ?, ?)').run('row-id','Provider',42,'Release',key);
  });
  const before = snapshot(file), status = detectLocalSwitch();
  assert.equal(status.dbPath,file); assert.equal(status.groups[0].groupName,'Release'); assert.equal(status.groups[0].groupId,'42');
  assert.ok(!JSON.stringify(status).includes(key)); assert.deepEqual(snapshot(file),before);
});

test('missing default installation: both reads leave the discovery directory absent', t => {
  const home = isolate(t);
  delete process.env.PHUKET_SWITCH_HOME;
  const dir = path.join(home, '.phuket-switch');
  assert.equal(switchDbPath(), path.join(dir, 'phuket-switch.db'));
  assert.deepEqual(detectLocalSwitch(), { installed: false, dbPath: null, groups: [] });
  assert.equal(resolveSwitchProviderSecret('planner'), null);
  assert.equal(existsSync(dir), false);
});

test('explicit file wins even when missing; never fall back to a populated home', t => {
  const home = isolate(t);
  make(switchDbPath(), db => db.exec('CREATE TABLE providers(id TEXT)'));
  assert.deepEqual(detectLocalSwitch(), { installed: true, dbPath: switchDbPath(), groups: [] });
  process.env.PHUKET_AGENT_SWITCH_DB_PATH = path.join(home, 'absent.db');
  assert.deepEqual(detectLocalSwitch(), { installed: false, dbPath: null, groups: [] });
  assert.equal(existsSync(process.env.PHUKET_AGENT_SWITCH_DB_PATH), false);
});

test('document rows: allowlisted public groups, fresh private lookup, unchanged DB and no lingering reader', t => {
  const home = isolate(t);
  const file = process.env.PHUKET_AGENT_SWITCH_DB_PATH = path.join(home, 'explicit.db');
  make(file, db => {
    db.exec('CREATE TABLE providers(id TEXT PRIMARY KEY, data TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO providers VALUES (?, ?)');
    insert.run(record.id, JSON.stringify(record));
    insert.run('other', JSON.stringify({ name: 'Other', groupName: 'Named group', protocol: 'custom', model: 'm-3', notes: `see ${key}` }));
  });
  const original = snapshot(file);
  const status = detectLocalSwitch();
  assert.equal(status.installed, true);
  const [first, other] = status.groups;
  assert.deepEqual(first, { id: 'planner', providerId: 'planner', name: 'Planner', groupId: 'ops', groupName: 'Planner', appType: 'desktop',
    protocol: 'openai-responses', baseUrl: record.baseUrl, maskedKey: '****2345', hasKey: true, model: 'm-1', models: ['m-1', 'm-2'],
    isCurrent: true, notes: 'rotation [REDACTED]', supported: true });
  assert.equal(other.groupName, 'Named group');
  assert.equal(other.supported, false);
  assert.equal(other.hasKey, false);
  assert.equal(other.maskedKey, '');
  for (const forbidden of [key, 'apiKey', 'extraPrivateField', 'not-for-renderers']) assert.ok(!JSON.stringify(status).includes(forbidden));
  assert.deepEqual(resolveSwitchProviderSecret('planner'), { providerId: 'planner', name: 'Planner', groupId: 'ops', groupName: 'Planner',
    protocol: 'openai-responses', baseUrl: record.baseUrl, apiKey: key, model: 'm-1', models: ['m-1', 'm-2'] });
  assert.equal(resolveSwitchProviderSecret('absent'), null);
  assert.deepEqual(snapshot(file), original);
  make(file, db => {
    db.exec('BEGIN EXCLUSIVE; ROLLBACK');
    db.prepare('UPDATE providers SET data = ? WHERE id = ?').run(JSON.stringify({ ...record, apiKey: 'new-private-value' }), record.id);
  });
  assert.equal(resolveSwitchProviderSecret('planner')?.apiKey, 'new-private-value');
  assert.doesNotThrow(() => renameSync(file, `${file}.moved`));
});

test('column rows: SQL booleans, short key masking, supported allowlist and model deduplication', t => {
  isolate(t);
  const file = switchDbPath();
  make(file, db => {
    db.exec('CREATE TABLE providers(id TEXT, name TEXT, group_id TEXT, group_name TEXT, app_type TEXT, protocol TEXT, base_url TEXT, api_key TEXT, model TEXT, available_models TEXT, is_current INTEGER, notes TEXT)');
    const insert = db.prepare('INSERT INTO providers VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const [index, protocol] of ['openai-chat', 'anthropic-messages', 'gemini-native', 'custom-proto'].entries()) {
      insert.run(`p${index}`, 'Label', 'group', 'Group', 'workbench', protocol, record.baseUrl, 'tiny', 'b', '["a","b","a"]', index === 0 ? 1 : 0, 'local');
    }
  });
  const original = snapshot(file);
  const { groups } = detectLocalSwitch();
  assert.deepEqual(groups.map(p => [p.supported, p.isCurrent]), [[true, true], [true, false], [true, false], [false, false]]);
  assert.equal(groups[0].maskedKey, '****');
  assert.ok(!JSON.stringify(groups).includes('tiny'));
  assert.deepEqual(groups[0].models, ['b', 'a']);
  assert.equal(groups[0].appType, 'workbench');
  assert.equal(groups[0].baseUrl, record.baseUrl);
  assert.deepEqual(snapshot(file), original);
});

test('closed WAL-mode database: neither call creates WAL/SHM sidecars', t => {
  isolate(t);
  const file = switchDbPath();
  make(file, db => db.exec("PRAGMA journal_mode=WAL; CREATE TABLE providers(id TEXT, apiKey TEXT); INSERT INTO providers VALUES ('saved', 'offline-key')"));
  const original = snapshot(file);
  assert.deepEqual(original.files, ['phuket-switch.db']);
  assert.equal(detectLocalSwitch().groups[0]?.providerId, 'saved');
  assert.equal(resolveSwitchProviderSecret('saved')?.apiKey, 'offline-key');
  assert.deepEqual(snapshot(file), original);
});

test('live WAL: sees committed uncheckpointed changes from the writer and releases its snapshot', t => {
  isolate(t);
  const file = switchDbPath();
  make(file, db => {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE providers(id TEXT, apiKey TEXT); INSERT INTO providers VALUES ('active', 'live-key')");
    const original = snapshot(file);
    assert.equal(detectLocalSwitch().groups[0]?.providerId, 'active');
    assert.equal(resolveSwitchProviderSecret('active')?.apiKey, 'live-key');
    assert.deepEqual(snapshot(file), original);
    assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy, 0);
  });
});

test('unusable or corrupt DB: safe error, no credentials, no retained handle or repair writes', t => {
  const home = isolate(t);
  const file = process.env.PHUKET_AGENT_SWITCH_DB_PATH = path.join(home, 'unusable.db');
  make(file, db => db.exec('CREATE TABLE unrelated(id INTEGER)'));
  for (const corrupt of [false, true]) {
    if (corrupt) writeFileSync(file, key);
    const original = snapshot(file);
    const status = detectLocalSwitch();
    assert.equal(status.installed, true);
    assert.deepEqual(status.groups, []);
    assert.ok(status.error && !JSON.stringify(status).includes(key));
    assert.equal(resolveSwitchProviderSecret('planner'), null);
    assert.deepEqual(snapshot(file), original);
  }
  renameSync(file, `${file}.closed`);
});
