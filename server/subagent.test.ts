import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SUBAGENT_VERSION } from '../shared/constants.js';
import { subagentHarnessIds as ids, type SubagentStatus } from '../shared/types.js';
import { backendTest } from './test/api.js';
import { harnessPaths, subagentPaths } from './configFiles.js';
import { SUBAGENT_START, SUBAGENT_END } from './subagentRules.js';
import { HARNESS_START, HARNESS_END } from './harnessRules.js';
import { testSubagent } from './subagentManager.js';
import { switchDbPath } from './switchBridge.js';

const read = (file: string) => fs.readFileSync(file, 'utf8');
const write = (file: string, value: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file,value); };
const secret = 'opaque-manual-fixture-key', second = 'opaque-second-fixture-key';
const manual = { keySource: 'manual', protocol: 'openai-chat', baseUrl: 'https://models.example/v1', apiKey: secret, model: 'local-model',
  models: ['local-model','review-model','review-model'], notes: `description ${secret}`, targets: [...ids] };
const publicOnly = (v: unknown, ...keys: string[]) => { for (const key of keys) assert.ok(!JSON.stringify(v).includes(key), 'Raw credential in a public response'); };

backendTest('saving Subagent settings persists without a client deployment', async ({api,db}) => {
  const files = subagentPaths(), initial = db.get('subagent');
  const rules = await api('PUT','subagent',{ compactTriggerPct: 82, customInstructions: 'First line\nSecond line' });
  assert.equal(rules.config.baseUrl,''); assert.equal(rules.config.compactTriggerPct,82);
  const { targets, ...connection } = manual;
  const saved = await api('PUT','subagent',connection); publicOnly(saved,secret);
  assert.equal(saved.config.notes,'description [REDACTED]'); assert.equal(saved.config.model,manual.model);
  assert.deepEqual(saved.config.targets,initial.targets); assert.ok(!saved.harnesses.some((h: {installed:boolean}) => h.installed));
  assert.ok(!fs.existsSync(files.runtime)); assert.ok(!fs.existsSync(files.codexMcp));
  const before = db.get('subagent');
  await api('PUT','subagent',{ targets },400); await api('PUT','subagent',{ baseUrl: 'https://different.example' },400);
  assert.deepEqual(db.get('subagent'),before);
  await api('POST','subagent/apply',{ targets:['codex'] }); const installed = read(files.codexMcp);
  const changed = await api('PUT','subagent',{ model: 'next-model' });
  assert.ok(changed.config.targets.codex); assert.equal(read(files.codexMcp),installed);
});

backendTest('manual default and profiles: preview is side-effect free; nine adapters deploy and remove only owned entries/blocks', async ({api,db}) => {
  const f = subagentPaths(), h = harnessPaths();
  const previous = ['# User rules', SUBAGENT_START, 'previous subagent rules', SUBAGENT_END, HARNESS_START, 'previous harness rules', HARNESS_END, 'User suffix', ''].join('\r\n');
  write(f.codexRules, previous); write(f.codexMcp, '# keep comment\r\n[mcp_servers.independent]\r\ncommand = "foreign"\r\n');
  const profiles = [{ id: 'review', name: 'Review', keySource: 'manual', baseUrl: 'https://review.example', protocol: 'anthropic-messages', apiKey: second, model: 'r1', notes: second }];
  const initial: SubagentStatus = await api('GET','subagent'); assert.equal(initial.config.baseUrl,''); assert.equal(initial.config.keySource,'manual');
  const diff = await api('POST','subagent/preview-diff',{ ...manual, profiles }); publicOnly(diff,secret,second);
  assert.equal(read(f.codexRules),previous); assert.equal(db.get('subagent').apiKey,''); assert.ok(!fs.existsSync(f.runtimeProfiles));
  const applied = await api('POST','subagent/apply',{ ...manual, profiles }); publicOnly(applied,secret,second);
  assert.deepEqual(applied.status.config.models,['local-model','review-model']); assert.equal(applied.status.config.notes,'description [REDACTED]');
  assert.ok(!('apiKey' in applied.status.config)); assert.ok(!('apiKey' in applied.status.config.profiles[0]));
  assert.equal(applied.status.harnesses.length,ids.length); assert.ok(applied.status.harnesses.every((row: {installed:boolean})=>row.installed));
  assert.equal(JSON.parse(read(f.runtimeProfiles)).profiles[0].api_key,second); assert.equal(JSON.parse(read(f.pluginManifest)).name,'gpt-astra-subagent');
  const bound = { targets: [...ids], enableCategorySteward: true, modelRuntimes: { review: 'codex' } };
  publicOnly(await api('POST','harness/apply',bound),secret,second);
  const installed = read(f.codexRules); assert.equal(installed.split(SUBAGENT_START).length,2); assert.equal(installed.split(HARNESS_START).length,2);
  assert.ok(!installed.includes('previous harness rules') && !installed.includes('previous subagent rules'));
  assert.ok(installed.startsWith('# User rules\r\n') && installed.endsWith('User suffix\r\n'));
  assert.equal(JSON.parse(read(h.pluginManifest)).displayName,'多代理编排（预览版）');
  const cfg = JSON.parse(read(h.runtimeConfig)); assert.deepEqual(cfg.model_runtimes,{review:'codex'}); assert.equal(cfg.default_profile.api_key,secret);
  assert.deepEqual(cfg.default_profile.models,['local-model','review-model']); assert.equal(cfg.profiles[0].api_key,second);
  await api('POST','harness/apply',bound); assert.equal(read(f.codexRules),installed);
  await api('POST','subagent/apply',{targets:['codex']}); assert.equal(read(f.codexRules),installed);
  await api('POST','subagent/remove',{targets:[...ids]}); assert.ok(read(f.codexMcp).includes('phuket-harness')); assert.ok(!fs.existsSync(f.runtime));
  await api('POST','harness/remove',{targets:[...ids]}); assert.ok(!fs.existsSync(h.runtimeServer));
  assert.equal(read(f.codexRules),'# User rules\r\nUser suffix\r\n'); assert.match(read(f.codexMcp),/mcp_servers\.independent/);
});

backendTest('Switch default and profile resolve current keys at deploy and test time without changing the source DB or saving its keys', async ({api,db}) => {
  const file = switchDbPath(), oldKey='opaque-switch-first-1234', newKey='opaque-switch-second-5678';
  fs.mkdirSync(path.dirname(file),{recursive:true});
  function withFixture(fn: (sql: DatabaseSync) => void) { const sql = new DatabaseSync(file); try { fn(sql); } finally { sql.close(); } }
  withFixture(sql=>{ sql.exec('CREATE TABLE providers (id TEXT PRIMARY KEY, name TEXT, phuketGroupId INTEGER, phuketGroupName TEXT, protocol TEXT, baseUrl TEXT, apiKey TEXT, model TEXT, availableModels TEXT)');
    sql.prepare('INSERT INTO providers VALUES (?,?,?,?,?,?,?,?,?)').run('local','Provider',7,'Test group','anthropic-messages','https://inference.example/v1',oldKey,'m1','["m1","m2"]'); });
  const snapshot=()=>({ bytes: fs.readFileSync(file), mtime: fs.statSync(file,{bigint:true}).mtimeNs });
  const before=snapshot(), ref={ keySource: 'phuket-switch', switchProviderId:'local' }, targets=['codex'];
  const first=await api('POST','subagent/apply',{...ref,targets, profiles:[{...ref,id:'copy',name:'Alternate',model:'m2'}]});
  assert.equal(first.status.config.groupName,'Test group'); assert.equal(first.status.config.maskedKey,'****1234'); publicOnly(first,oldKey);
  assert.deepEqual(snapshot(),before); publicOnly(db.get('subagent'),oldKey); assert.equal(db.get('subagent').profiles[0].switchProviderId,'local');
  withFixture(sql=>sql.prepare('UPDATE providers SET apiKey=? WHERE id=?').run(newKey,'local'));
  const after=snapshot();
  for (const route of ['harness/preview-diff','harness/apply','subagent/preview-diff','subagent/apply']) publicOnly(await api('POST',route,{ targets }),oldKey,newKey);
  const deployed=JSON.parse(read(harnessPaths().runtimeConfig)); assert.equal(deployed.default_profile.api_key,newKey); assert.equal(deployed.profiles[0].api_key,newKey);
  assert.equal(JSON.parse(read(subagentPaths().runtimeProfiles)).profiles[0].api_key,newKey);
  let count=0;
  const result=await testSubagent(db,{profileId:'copy',testUpstream:true},async (url,init)=>{
    count++; assert.equal(String(url),'https://inference.example/v1/models'); assert.equal(new Headers(init?.headers).get('x-api-key'),newKey); assert.equal(init?.redirect,'error');
    return Response.json({data:[{id:'m2'}]});
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.serverVersion, SUBAGENT_VERSION); assert.equal(result.toolsCount, 7);
  assert.equal(count,1); assert.equal(result.upstreamOk,true); publicOnly(result,oldKey,newKey);
  await api('POST','subagent/apply',{targets,...ref,baseUrl:'https://different.example'},400);
  await api('POST','subagent/apply',{targets,...ref,apiKey:secret},400);
  assert.deepEqual(snapshot(),after); publicOnly(db.get('subagent'),newKey,oldKey);
  fs.renameSync(file,file+'.closed'); await api('POST','harness/apply',{targets},400); await api('POST','subagent/apply',{targets},400);
  assert.ok(!fs.existsSync(file)); assert.equal((await api('GET','subagent')).config.maskedKey,'');
});

backendTest('manual key reuse cannot change origin; invalid config never writes or returns a key', async ({api,db}) => {
  const listOnly = await api('POST','subagent/apply',{ ...manual, model: undefined, models: ['first-model','next-model'], targets: ['codex'] });
  assert.equal(listOnly.status.config.model, 'first-model');
  await api('POST','subagent/apply',{...manual,targets:['codex']}); const before = db.get('subagent');
  for(const patch of [{baseUrl:'https://different.example'}, {protocol:'unsupported'}, {keySource:'unknown'}, {switchProviderId:'',keySource:'phuket-switch'},
    {targets:[]}, {maxContextTokens:1}, {profiles:[{id:'default',name:'Invalid'}]}, {customInstructions:HARNESS_START}]) {
    publicOnly(await api('POST','subagent/apply',{targets:['codex'],...patch},400),secret);
  }
  publicOnly(await api('POST','subagent/test',{baseUrl:'https://different.example',testUpstream:true},400),secret);
  assert.deepEqual(db.get('subagent'),before);
});
