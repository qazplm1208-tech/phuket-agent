// Run after `npm run build`. The HTTP app listens on :0 in this process; only the
// hidden Electron window is a child. No desktop tray, outside requests, or real client homes.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import manifest from '../package.json' with { type: 'json' };

const root = path.resolve(import.meta.dirname, '..');
const file = import.meta.filename;
const fixtureGroups = [
  ['alpha','Studio Local',['alpha-small','alpha-long']], ['beta','Atlas Research',['beta-large','claude-sonnet-5-5']],
  ['docs','Documentation',['gpt-6.2-astra']], ['design','Product Design',['design-small']], ['lab','Sandbox',['lab-runner']],
];
const testKeys = fixtureGroups.map(([id],i) => `fixture-only-${id}-${2271+i}`);
const originOf = s => `http://127.0.0.1:${s.address().port}`;
async function listen(s) { s.listen(0, '127.0.0.1'); await once(s, 'listening'); return s; }
async function stop(s) { if (!s?.listening) return; const done = once(s, 'close'); s.close(); s.closeAllConnections(); await done; }
const hash = p => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
function scan() {
  const forbidden = /ai\.(?:pukit|phuket)core\.com/i;
  let count = 0;
  function walk(dir) { for (const ent of fs.readdirSync(dir,{ withFileTypes:true })) { const p = path.join(dir,ent.name); if (ent.isDirectory()) walk(p); else if (ent.isFile()) { count++; const text = fs.readFileSync(p,'utf8'); assert(!forbidden.test(text), `Unexpected vendor host: ${p}`); } } }
  walk(path.join(root,'web')); walk(path.join(root,'scripts')); console.log(`PASS source scan (${count} files)`);
}
function fixtureFiles(home, modelsOrigin) {
  const put = (rel, obj, lines = false) => { const p = path.join(home,rel); fs.mkdirSync(path.dirname(p),{recursive:true}); fs.writeFileSync(p, lines ? obj.map(x => JSON.stringify(x)).join('\n')+'\n' : JSON.stringify(obj)); };
  const at = new Date().toISOString(), yesterday = new Date(Date.now()-86400000).toISOString();
  const team = 'harness/bus/desktop-design', cat = team+'/categories';
  put(team+'/meta.json',{team_id:'desktop-design', title:'桌面工作台', updated_at:at});
  put(team+'/board.json',{watch_categories:['api-contracts'],potential_conflicts:[{resource:'root-build',description:'根级资源',match_keywords:[]}]});
  put('harness/bus/other-work/meta.json',{title:'另一个项目',updated_at:yesterday});
  put(cat+'/frontend/meta.json',{category:'frontend',steward_agent_id:'ui-lead',updated_at:at});
  put(cat+'/frontend/board.json',{watch_categories:['api-contracts'],active_notices:{'build-dist':{notice_id:'building',holder_agent:'ui-lead',holder_role:'前端专家',posted_at:at,command_summary:'test build'}}});
  put(cat+'/api-contracts/meta.json',{category:'api-contracts',updated_at:yesterday});
  put(cat+'/api-contracts/board.json',{potential_conflicts:[{resource:'api-schema',description:'接口检查',match_keywords:[]}]});
  put(cat+'/frontend/steward_feed.jsonl',['dispatch_brief','delivery_report','blocker_escalation','steward_digest'].map((kind,i) => ({kind,id:`feed-${i}`,category:'frontend',role_name:'前端专家',agent_id:'ui-lead',summary:`进度 ${i} · password=sample-hidden-value`,created_at:at})),true);
  put(team+'/worklogs/ui-lead.jsonl',[{id:'round-1',round_number:1,agent_id:'ui-lead',harness_type:'astra-native',role_name:'界面专家',model:'alpha-small',task_summary:'完成界面核对',how_implemented:'逐项对照已确认的接口',files_changed:['view.tsx'],commands_run:[{command:'npm test',exit_code:0}],created_at:at}],true);
  put(team+'/messages.jsonl',[{id:'handoff-1',from_agent:'ui-lead',to_agent:'api-owner',kind:'handoff',subject:'接口确认',body:'交付已核对',created_at:at}],true);
  for (const [dir,id,model,input,cached,output] of [['sub','ui-session','alpha-small',1000,500,100],['harness','team-session','beta-large',4000,1000,400]]) put(`${dir}/sessions/${id}.json`,{session_id:id,model,protocol:'openai-chat',profile:id==='ui-session'?'default':'beta',team_id:id==='team-session'?'desktop-design':null,agent_id:'ui-lead',turns:3,total_input_tokens:input,total_cached_tokens:cached,total_output_tokens:output,updated_at:Date.now()/1000});
  return fixtureGroups.map(([id,groupName,models],i) => ({id,groupName,groupId:`group-${i}`,name:`Provider ${i}`,baseUrl:modelsOrigin+'/v1',protocol:i?'anthropic-messages':'openai-responses',model:models[0],models,apiKey:testKeys[i]}));
}
function existsPid(pid) { try { process.kill(pid,0); return true; } catch (e) { if (e.code==='ESRCH') return false; throw e; } }
function killOwned(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill',['/pid',String(child.pid),'/t','/f'],{windowsHide:true,stdio:'ignore'});
  else { try { process.kill(-child.pid,'SIGKILL'); } catch (e) { if (e.code!=='ESRCH') throw e; } }
}
async function parent() {
  scan(); assert(fs.existsSync(path.join(root,'dist/web/index.html')), 'Build first: npm run build');
  const electron = process.env.PHUKET_AGENT_ELECTRON || createRequire(import.meta.url)('electron');
  const { DatabaseSync } = await import('node:sqlite');
  const temp = fs.mkdtempSync(path.join(root,'.agent-ui-smoke-'));
  let server, mock, db, child, childDone, guard, interrupted = false, hits = 0; const pids = new Set();
  const interrupt = () => { interrupted = true; killOwned(child); };
  process.once('SIGINT',interrupt); process.once('SIGTERM',interrupt);
  try {
    for (const d of ['home','data','switch','browser','tmp','roaming','local','config','cache']) fs.mkdirSync(path.join(temp,d));
    const fixture = path.join(temp,'switch','phuket-switch.db');
    Object.assign(process.env,{PHUKET_AGENT_HOME:path.join(temp,'data'),PHUKET_AGENT_USER_HOME:path.join(temp,'home'),PHUKET_AGENT_SWITCH_DB_PATH:fixture,PHUKET_SWITCH_HOME:path.dirname(fixture),
      PHUKET_HARNESS_DATA:path.join(temp,'harness'),PLUGIN_DATA:path.join(temp,'sub'),TEMP:path.join(temp,'tmp'),TMP:path.join(temp,'tmp'),TMPDIR:path.join(temp,'tmp')});
    delete process.env.ASTRA_API_KEY;
    mock = await listen(createServer((req,res) => { if (req.method==='GET' && req.url==='/v1/models' && req.headers.authorization===`Bearer ${testKeys[0]}`) { hits++; res.writeHead(200,{'Content-Type':'application/json'}); res.end(JSON.stringify({data:[{id:'alpha-small'}]})); } else { res.writeHead(404); res.end(); } }));
    const records = fixtureFiles(temp,originOf(mock));
    const sqlite = new DatabaseSync(fixture);
    try { sqlite.exec('CREATE TABLE providers (id TEXT PRIMARY KEY, data TEXT NOT NULL)'); const insert=sqlite.prepare('INSERT INTO providers VALUES (?,?)'); for (const p of records) insert.run(p.id,JSON.stringify(p)); } finally { sqlite.close(); }
    fs.chmodSync(fixture,0o444); const digest = hash(fixture), mtime = fs.statSync(fixture,{bigint:true}).mtimeNs;
    const { AgentDb } = await import('../dist/server/db.js'), { createApp } = await import('../dist/server/app.js');
    db = new AgentDb(); server = await listen(createServer(createApp(db))); const url = originOf(server);
    for (const route of ['/','/harness','/usage','/settings']) {
      const res = await fetch(url+route); assert(res.ok && res.headers.get('content-type')?.startsWith('text/html')); assert((await res.text()).includes('id="root"'));
    }
    const env = {...process.env, AGENT_SMOKE_ORIGIN:url, AGENT_SMOKE_ROOT:temp, HOME:path.join(temp,'home'),USERPROFILE:path.join(temp,'home'),APPDATA:path.join(temp,'roaming'),LOCALAPPDATA:path.join(temp,'local'),XDG_CONFIG_HOME:path.join(temp,'config'),XDG_CACHE_HOME:path.join(temp,'cache')};
    delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS; delete env.ELECTRON_ENABLE_LOGGING;
    if (interrupted) throw new Error('Smoke cancelled');
    const args=[`--user-data-dir=${path.join(temp,'browser')}`,'--disable-background-networking','--disable-component-update','--disable-gpu',...(process.platform==='linux' ? ['--ozone-platform=headless',...(process.getuid?.()===0?['--no-sandbox']:[])] : []),file,'--agent-ui-window'];
    child=spawn(electron,args,{cwd:root,env,stdio:['ignore','pipe','pipe','ipc'],windowsHide:true,detached:process.platform!=='win32'});
    childDone=once(child,'close'); child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr); child.on('message',m => { for (const pid of m?.ownedPids || []) if (Number.isSafeInteger(pid) && pid>0) pids.add(pid); });
    guard=setTimeout(() => killOwned(child),100000); const [exit,signal]=await childDone;
    if (exit !== 0) { const trace=path.join(temp,'steps.txt'); console.error(fs.existsSync(trace)?fs.readFileSync(trace,'utf8'):'Electron did not evaluate the smoke module'); }
    assert(!interrupted && exit===0,`Electron smoke exited ${exit ?? signal}`);
    assert.equal(hits,1,'Expected exactly one authenticated loopback models test');
    assert.equal(hash(fixture),digest); assert.equal(fs.statSync(fixture,{bigint:true}).mtimeNs,mtime); assert.deepEqual(fs.readdirSync(path.dirname(fixture)),['phuket-switch.db']);
    assert(pids.has(child.pid), 'Missing Electron process inventory');
    for (const pid of pids) { for(let i=0;i<40 && existsPid(pid);i++) await delay(50); assert(!existsPid(pid),`Electron process still alive: ${pid}`); }
    console.log('PASS read-only fixture integrity and Electron process exit');
  } finally {
    clearTimeout(guard); killOwned(child);
    try { if (childDone) await childDone.catch(()=>{}); await Promise.all([stop(server),stop(mock)]); db?.close(); }
    finally { process.removeListener('SIGINT',interrupt); process.removeListener('SIGTERM',interrupt); fs.rmSync(temp,{recursive:true,force:true,maxRetries:20,retryDelay:100}); assert(!fs.existsSync(temp)); console.log('PASS temporary homes, browser profile and backend listeners removed'); }
  }
}

// Small DOM driver scoped to visible controls (no CDP port, injected API data or sleeps for navigation).
function dom() {
  const all = (selector, base=document) => [...base.querySelectorAll(selector)].filter(e => e.getClientRects().length && !e.closest('[hidden]'));
  const one = (s,b) => all(s,b)[0];
  const text = e => e?.textContent.trim() ?? '';
  const exact = (s,v,b) => all(s,b).find(e => text(e)===v);
  const field = label => { const el=all('label.field').find(e=>text(e.querySelector('span'))===label); return el?.querySelector('input,select,textarea'); };
  const fill = (el,value) => { const proto=el instanceof HTMLSelectElement?HTMLSelectElement.prototype:el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto,'value').set.call(el,value); el.dispatchEvent(new Event(el instanceof HTMLSelectElement?'change':'input',{bubbles:true})); };
  const inView = el => { const r = el?.getBoundingClientRect(); return !!r && r.height > 0 && r.top >= one('main').getBoundingClientRect().top && r.bottom <= innerHeight; };
  return {all,one,text,exact,field,fill,inView};
}
async function exerciseModelBindings({ evaluate, wait, setField, btn, click }) {
  const model = '模型标识', runtime = '专属运行器（Harness）', note = '模型短说明（选填）';
  const add = () => btn('添加 / 更新');
  const rows = () => evaluate(h => h.all('.model-binding-row').map(row => [h.text(h.one('code',row)), h.one('select',row).value, h.one('input',row).value]));
  const editRow = (id, control, value) => evaluate((h,id,s,v) => {
    const row = h.all('.model-binding-row').find(r => h.text(h.one('code',r))===id); h.fill(h.one(s,row),v);
  }, id, control, value);
  assert(await evaluate((h,groups) => {
    const bar = h.one('.model-quick'), list = h.field('模型标识').list;
    const choices = [...list.options].map(o => o.value);
    return h.inView(bar) && !bar.querySelector(':disabled') && !!h.one('.binding-empty') &&
      groups.every(([,name,models]) => {
        const row = h.all('.model-source.detected').find(r => h.text(h.one('b',r))===name);
        return row && !row.querySelector('select') && h.text(h.one('.badge',row))==='本机 Phuket Switch · 只读' && models.every(m => h.exact('button',m,row) && choices.includes(m));
      });
  }, fixtureGroups));
  await setField('Profile 运行器','opencode'); await setField('Profile 短说明','默认回退');
  await setField(runtime,'claude-code'); await setField(note,'临时说明'); // Both work before a slug is entered.
  for (const invalid of ['bad slug','constructor','DEFAULT']) {
    await setField(model,invalid); await add();
    assert(await evaluate(h => !!h.one('.model-quick [role=alert]') && !h.one('.model-binding-row') && !h.one('.model-quick :disabled')));
  }
  await setField(model,'custom/review'); await add();
  assert.deepEqual(await rows(),[['custom/review','claude-code','临时说明']]);
  await setField(model,'CUSTOM/Review'); await setField(runtime,''); await add();
  assert.deepEqual(await rows(),[['custom/review','','临时说明']]); // Note-only, not a second case variant.
  await editRow('custom/review','select','astra-native');
  await evaluate(h => h.one('button[aria-label="移除 custom/review 的绑定"]').click());
  assert.deepEqual(await rows(),[]);

  const claude = 'claude-sonnet-5-5', astra = 'gpt-6.2-astra';
  await click('.model-source.configured button',claude);
  assert.deepEqual(await evaluate(h => [h.field('模型标识').value,h.field('专属运行器（Harness）').value]),[claude,'astra-native']);
  await setField(runtime,'opencode'); await setField(note,'架构审查'); await add();
  await editRow(claude,'select','claude-code');
  await click('.model-source.detected button',astra); await setField(runtime,'codex'); await add();
  assert.deepEqual(await evaluate((h,...labels) => labels.map(l => h.field(l).value),model,runtime,note),['','','']);
  await editRow(claude,'input',''); await editRow(astra,'input','编码验证');
  const expected = [[claude,'claude-code',''],[astra,'codex','编码验证']];
  const check = async () => {
    assert.deepEqual(await rows(),expected);
    assert(await evaluate((h,bindings) => bindings.every(([id,rt]) => h.exact('.model-chips button.model-bound',id+' · '+rt)),expected));
  };
  await check(); await click('.configured .model-chips button',claude+' · claude-code');
  assert.equal(await evaluate(h => h.field('专属运行器（Harness）').value),'claude-code');
  // Edit while the real PUT is outstanding (before the renderer can receive its network response).
  assert(await evaluate(async (h,id) => {
    h.exact('button','保存配置').click(); await Promise.resolve();
    const field = h.one(`input[aria-label="${id} 的短说明"]`);
    if (field.matches(':disabled') || h.one('.model-quick :disabled')) return false;
    h.fill(field,'编码与测试'); return true;
  },astra));
  await wait('edits made during save remain dirty',h => !h.exact('button','保存配置').disabled && !!h.exact('.overview-strip .badge','未保存'));
  expected[1][2]='编码与测试'; await check();
  return check;
}

async function windowRunner() {
  const { app, BrowserWindow, ipcMain } = await import('electron');
  const url=process.env.AGENT_SMOKE_ORIGIN, tmp=process.env.AGENT_SMOKE_ROOT;
  assert.equal(new URL(url).hostname,'127.0.0.1'); assert.equal(path.dirname(tmp),root);
  app.disableHardwareAcceleration(); app.setPath('userData',path.join(tmp,'browser')); app.setPath('temp',path.join(tmp,'tmp'));
  app.setPath('logs',path.join(tmp,'browser','logs')); app.setPath('crashDumps',path.join(tmp,'browser','crashes'));
  const trace=s=>fs.appendFileSync(path.join(tmp,'steps.txt'),s+'\n'); trace('native paths set');
  await app.whenReady(); trace('ready');
  const win=new BrowserWindow({width:1280,height:800,useContentSize:true,enableLargerThanScreen:true,show:false,frame:false,webPreferences:{preload:path.join(root,'electron/preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  const wc=win.webContents, errors=[], owned=new Set([process.pid]); let installed=false, appliedTheme='';
  const own=()=>{for(const p of app.getAppMetrics()) owned.add(p.pid);};
  const capture=setInterval(own,250), release={version:'1.1.0'};
  const native=new EventEmitter();
  native.checkForUpdates=async()=>{native.emit('update-available',release);};
  native.downloadUpdate=async()=>{native.emit('download-progress',{percent:42});};
  native.quitAndInstall=(silent,relaunch)=>{assert(silent && relaunch);installed=true;};
  const {createUpdater}=await import('../electron/updater.mjs');
  const updater=createUpdater({app:{isPackaged:true},platform:'win32',portable:false,nativeUpdater:native,
    currentVersion:manifest.version,owner:'fixture',repo:'agent',notify:(channel,value)=>wc.send(channel,value),prepareQuit:async()=>{}});
  let syncedPrefs;
  // Real preload and controller; fake native operations never contact a release server or launch an installer.
  ipcMain.handle('app:getVersion',()=> manifest.version);
  ipcMain.handle('window:setTheme',(_event,t)=>{appliedTheme=t;}); ipcMain.handle('window:isMaximized',()=>false);
  ipcMain.handle('updater:getState',()=>updater.getState()); ipcMain.handle('updater:check',()=>updater.check());
  ipcMain.handle('updater:syncPreferences',(_event,prefs)=>{syncedPrefs=prefs;updater.syncPreferences(prefs);});
  ipcMain.handle('updater:download',()=>updater.download()); ipcMain.handle('updater:install',()=>updater.install());
  wc.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(d,cb)=>{const outside=new URL(d.url).origin!==url;if(outside)errors.push('Unexpected non-fixture request'); cb({cancel:outside});});
  wc.on('render-process-gone',(_e,d)=>errors.push('Renderer exited: '+d.reason));
  wc.on('preload-error',(_e,_p,e)=>errors.push(e.message));
  wc.on('did-fail-load',(_e,c,desc)=>{if(c!==-3)errors.push('Load failure: '+desc);});
  await wc.loadURL('about:blank'); trace('initial renderer ready');
  wc.debugger.attach('1.3'); wc.debugger.on('message',(_e,method,p)=>{
    if(method==='Runtime.exceptionThrown') errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
    if(method==='Runtime.consoleAPICalled' && ['error','assert'].includes(p.type)) errors.push(p.args.map(x=>x.value ?? x.description).join(' '));
    if(method==='Log.entryAdded' && p.entry.level==='error') errors.push(p.entry.text);
  });
  trace('created window'); await wc.debugger.sendCommand('Runtime.enable'); await wc.debugger.sendCommand('Log.enable'); trace('debugger ready');
  const evaluate=(fn,...args)=>wc.executeJavaScript(`(${fn.toString()})((${dom.toString()})(),...${JSON.stringify(args)})`,true);
  const wait=async(label,fn,...args)=>{const until=Date.now()+12000;while(Date.now()<until){assert.deepEqual(errors,[]);if(await wc.executeJavaScript(`Boolean((${fn.toString()})((${dom.toString()})(),...${JSON.stringify(args)}))`,true))return;await delay(60);}const alerts=await evaluate(h=>h.all('[role=alert]').map(e=>h.text(e)));throw new Error(`Timed out: ${label}. ${alerts.join(' | ')}`);};
  const click=async(selector,label)=>{await wait(`click ${label}`,(h,s,v)=>{const el=h.exact(s,v);if(!el || el.disabled)return false;el.click();return true;},selector,label);};
  const btn=label=>click('button',label), tab=label=>click('[role=tab]',label);
  const setField=(label,value)=>wait(`edit ${label}`,(h,k,v)=>{const el=h.field(k);if(!el || el.disabled)return false;h.fill(el,v);return true;},label,value);
  const checked=(name,v)=>wait(`${name} = ${v}`,(h,k,v)=>h.one(`[name="${k}"]`)?.checked===v,name,v);
  const toggle=name=>wait('toggle '+name,(h,k)=>{const el=h.one(`[name="${k}"]`);if(!el || el.disabled)return false;el.click();return true;},name);
  const nav=p=>wait('navigate '+p,(h,p)=>{const a=h.one(`nav a[href="${p}"]`);if(!a)return false;a.click();return true;},p);
  const api=async(p,method='GET',body)=>{const r=await fetch(url+'/api'+p,{method,...(body && {headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});assert(r.ok,`${method} ${p} ${r.status}`);return r.status===204?undefined:r.json();};
  const reload=async()=>{const loaded=once(wc,'did-finish-load');wc.reload();await loaded;};
  const title=t=>wait('dialog '+t,(h,t)=>h.one('dialog[open] h2')?.textContent.includes(t),t);
  const dismissed=()=>wait('dialog dismissed',h=>!h.one('dialog[open]'));
  const pickClient=name=>wait('client '+name,(h,k)=>{const row=h.all('.client-row').find(x=>h.text(x.querySelector('b'))===k),box=row?.querySelector('input');if(!box || box.disabled)return false;if(!box.checked)box.click();return true;},name);
  const noSecret=async()=>{const text=await evaluate(()=>document.body.textContent);for(const secret of [...testKeys,'sample-hidden-value'])assert(!text.includes(secret),'Credential present in rendered content');};
  const groupCards=()=>wait('five detected group cards', (h,names)=>names.every(n=>h.exact('.group-card strong',n)), fixtureGroups.map(([,n])=>n));
  const heading=name=>wait('single page heading: '+name,(h,n)=>document.querySelectorAll('h1').length===1 && !!h.exact('h1',n),name);
  const linkedPanel=name=>wait('active panel: '+name,(h,n)=>{const t=h.exact('[role=tab][aria-selected=true]',n), p=t && document.getElementById(t.getAttribute('aria-controls'));return p?.getAttribute('role')==='tabpanel' && p.getAttribute('aria-labelledby')===t.id;},name);
  const selectChevrons = async () => {
    const controls = await evaluate(h => h.all('select').map(select => {
      const style = getComputedStyle(select);
      return {
        label: select.getAttribute('aria-label') || h.text(select.labels[0]?.querySelector('span')),
        appearance: style.appearance,
        svg: style.backgroundImage.startsWith('url("data:image/svg+xml,') && style.backgroundRepeat === 'no-repeat',
        pickerDisplay: CSS.supports('selector(select::picker-icon)') ? getComputedStyle(select, '::picker-icon').display : null,
      };
    }));
    assert(controls.length > 0, 'Expected rendered selects');
    for (const c of controls) {
      assert.equal(c.appearance, 'none', `${c.label}: native select appearance`);
      assert(c.svg, `${c.label}: missing single SVG chevron`);
      if (c.pickerDisplay !== null) assert.equal(c.pickerDisplay, 'none', `${c.label}: native picker icon`);
    }
  };
  const zoneFields=async()=>assert(await evaluate(h=>{
    const controls=['总管 Profile','总管模型','总管运行器'].map(h.field), styles=controls.map(el=>getComputedStyle(el));
    return controls.every(el=>el.getBoundingClientRect().top===controls[0].getBoundingClientRect().top) && styles.every(s=>s.height===styles[0].height && s.font===styles[0].font && s.appearance==='none' && s.backgroundImage.includes('svg') && s.backgroundImage===styles[0].backgroundImage);
  }),'Zone Lead controls should match');
  let code=1;
  try {
    // Window decorations and OS scaling can round the native client area by a few pixels.
    await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false});
    await wc.loadURL(url+'/'); const {version}=await api('/health'); assert.equal(version,manifest.version);
    await title('欢迎使用 Phuket Agent · 新手使用教程');
    assert(await evaluate(h=>document.activeElement===h.one('dialog h2') && !h.text(h.one('.modal-foot')).includes('使用教程')), 'Tutorial should focus its title, not Close');
    await btn('开始使用'); await dismissed();
    assert.equal((await api('/settings')).seenTutorialVersion,version); assert.equal(await evaluate(()=>localStorage.getItem('phuket-agent.seenTutorialVersion')),version);
    await reload(); await groupCards(); await wait('boot complete',h=>h.one('.breadcrumb') && h.one('.page-head')); assert.equal(await evaluate(h=>!!h.one('dialog[open]')),false);
    await click('aside footer button','使用教程'); await title('Phuket Agent · 使用教程'); await evaluate(h=>h.all('.chapter-tab')[2].click()); await btn('前往此页'); await dismissed(); await wait('tutorial jump to harness',()=>location.pathname==='/harness');
    await api('/settings','PUT',{seenTutorialVersion:'0.9.0'}); await reload(); await title(`已更新至 v${version} · 使用教程与新版亮点`); assert(await evaluate(h=>h.text(h.one('.highlight')).includes('新版亮点'))); await btn('我知道了'); await dismissed();
    assert.equal((await api('/settings')).seenTutorialVersion,version); console.log('PASS first launch, dismissal, reload, manual tutorial and update');
    await nav('/'); await heading('子代理'); await groupCards(); await linkedPanel('默认端点'); assert.equal(await evaluate(h=>h.text(h.one('[data-testid="switch-status"]'))),'已识别 Phuket Switch · 5 个分组');
    await selectChevrons();
    assert.deepEqual(await evaluate(()=>[innerWidth,innerHeight]),[1280,800]);
    assert(await evaluate(h=>{
      const side=h.one('.sidebar'), brand=h.one('.brand b'), nav=h.one('nav a[href="/harness"]');
      const singleLine=el=>{const range=document.createRange();range.selectNodeContents(el);return range.getClientRects().length===1;};
      return side.offsetWidth>=216 && side.offsetWidth<=224 && [brand,nav.querySelector('.nav-name'),nav.querySelector('.badge')].every(singleLine) && nav.scrollWidth<=nav.clientWidth;
    }),'Sidebar brand and navigation must fit on one line');
    assert(await evaluate(h=>h.all('.group-card').every(card=>parseFloat(getComputedStyle(card).padding)>=14 && parseFloat(getComputedStyle(card.querySelector('footer')).gap)>=8)));
    assert(await evaluate(h=>h.exact('button','保存配置').disabled));
    await setField('压缩触发阈值（%）','84');
    await wait('use detected default',(h)=>{const c=h.all('.group-card').find(e=>h.text(e).includes('Studio Local'));const b=c&&h.exact('button','设为默认',c);if(!b)return false;b.click();return true;});
    await wait('add detected profile',(h)=>{const c=h.all('.group-card').find(e=>h.text(e).includes('Atlas Research'));const b=c&&h.exact('button','添加为 Profile',c);if(!b)return false;b.click();return true;});
    await wait('read-only profile',h=>h.field('基础地址')?.readOnly && h.field('名称')?.value==='Atlas Research');
    await nav('/harness'); await heading('多代理编排'); await nav('/'); await heading('子代理');
    assert(await evaluate(h=>!!h.exact('.page-head .badge','未保存') && !h.exact('button','保存配置').disabled));
    await btn('保存配置'); await wait('subagent save finished',h=>h.exact('button','保存配置')?.disabled && !h.exact('.page-head .badge','未保存'));
    const savedSub=await api('/subagent'); assert.equal(savedSub.config.compactTriggerPct,84); assert.equal(savedSub.config.profiles[0].switchProviderId,'beta'); assert(!savedSub.harnesses.some(c=>c.installed));
    await reload(); await groupCards(); assert.equal(await evaluate(h=>h.field('凭据来源').value),'alpha');
    await tab('客户端部署'); await pickClient('Codex'); await btn('预览差异'); await title('部署差异'); await noSecret(); await btn('关闭预览');
    await btn('部署到客户端'); await title('部署差异'); await btn('确认部署'); await dismissed();
    const sub=await api('/subagent'); assert(sub.harnesses.find(c=>c.id==='codex').installed); assert.equal(sub.config.switchProviderId,'alpha'); assert.equal(sub.config.profiles[0].switchProviderId,'beta');
    await tab('诊断'); await btn('测试上游连接'); await title('子代理诊断结果'); assert(await evaluate(h=>h.text(h.one('dialog')).includes('连接就绪'))); await click('dialog button',''); await dismissed();
    console.log('PASS detected endpoint, cross-group profile, redacted diff, deployment and live loopback test');
    await nav('/harness'); await heading('多代理编排'); await linkedPanel('运行环境');
    assert(await evaluate(h=>!h.one('.group-grid') && h.inView(h.one('.runtime-grid')) && h.inView(h.exact('h2','编排环境'))));
    const runtimeStatus=(await api('/harness')).runtimes;
    const badges=()=>evaluate(h=>h.all('.runtime').map(el=>({id:el.querySelector('code').textContent, allowed:el.querySelector('input').checked, status:h.text(el.querySelector('.badge')), muted:el.classList.contains('unavailable')})));
    const checkBadges=async()=>{const cards=await badges(); assert.equal(cards.length,runtimeStatus.length); for(const r of runtimeStatus){const c=cards.find(c=>c.id===r.id); assert.equal(c.status,r.available?'已就绪':c.allowed?'未检测到 CLI':'未检测到'); assert.equal(c.muted,!r.available);}};
    await checkBadges();
    const missing=runtimeStatus.find(r=>!r.available); if(missing){const flip=()=>evaluate((h,id)=>h.one(`.runtime input[value="${id}"]`).click(),missing.id);await flip();await checkBadges();await flip();}
    await tab('协作策略'); await checked('enableCategorySteward',false); assert(!await evaluate(h=>h.one('[name=crossCategoryBoardConflict]')!==undefined));
    await toggle('enableCategorySteward'); await checked('crossCategoryBoardConflict',false); await setField('总管 Profile','beta'); await setField('总管模型','beta-large'); await setField('总管运行器','gemini-cli');
    await zoneFields(); assert(await evaluate(h=>h.field('团队补充指令').rows===3)); await setField('团队补充指令','先核对范围\n再检查交付');
    await tab('运行环境'); await wait('remove allowed runtime',h=>{const b=h.one('.runtime input[value=gemini-cli]');if(!b?.checked)return false;b.click();return true;});
    await wait('enable harness',h=>{const b=h.one('input[aria-label="启用多代理编排"]');if(!b)return false;if(!b.checked)b.click();return true;});
    await tab('协作策略'); assert.equal(await evaluate(h=>h.field('总管运行器').value),''); await setField('总管运行器','astra-native');
    await tab('模型绑定'); await linkedPanel('模型绑定');
    const checkBindings = await exerciseModelBindings({evaluate,wait,setField,btn,click});
    await btn('保存配置'); await wait('saved',h=>h.exact('button','保存配置')?.disabled && !h.text(h.one('.overview-strip')).includes('未保存'));
    const harness=await api('/harness'); assert.equal(harness.config.teamInstructions,'先核对范围\n再检查交付'); assert.equal(harness.config.enableCategorySteward,true); assert.equal(harness.config.crossCategoryBoardConflict,false); assert.equal(harness.config.stewardRuntime,'astra-native'); assert(!harness.config.allowedRuntimes.includes('gemini-cli'));
    assert.deepEqual(harness.config.modelRuntimes,{default:'opencode','claude-sonnet-5-5':'claude-code','gpt-6.2-astra':'codex'});
    assert.deepEqual(harness.config.modelNotes,{default:'默认回退','gpt-6.2-astra':'编码与测试'});
    await reload(); await heading('多代理编排'); await tab('模型绑定'); await linkedPanel('模型绑定'); await checkBindings();
    assert.equal(await evaluate(h=>h.field('Profile 运行器').value),'opencode');
    console.log('PASS editable model bindings: Profile and Switch chips, custom and note-only models, inline edits, remove, save and reload');
    await tab('客户端部署'); await pickClient('Codex'); await btn('预览差异'); await title('部署差异');
    await wait('harness.json diff',h=>{const s=h.field('文件');const o=s&&[...s.options].find(o=>o.textContent.endsWith('harness.json'));if(!o)return false;h.fill(s,o.value);return true;});
    await wait('saved policy appears in diff',h=>h.all('.comparison pre').some(p=>p.textContent.includes('"enable_category_steward": true'))); await noSecret(); await btn('关闭预览');
    await btn('部署到客户端'); await title('部署差异'); await btn('确认部署'); await dismissed(); assert((await api('/harness')).clients.find(c=>c.id==='codex').installed);
    console.log('PASS Zone Lead defaults, allowed runtime cleanup, model/Profile bindings, save, diff and deployment');
    await tab('协作监控'); await wait('newest conversation selected',h=>h.text(h.one('.conversation[aria-pressed=true]')).includes('桌面工作台')); assert((await evaluate(h=>h.text(h.one('.conversation')))).includes('桌面工作台'));
    await click('button[aria-label="刷新监控"]','刷新');
    await wait('open empty conversation',h=>{const el=h.all('.conversation').find(c=>h.text(c).includes('另一个项目'));if(!el)return false;el.click();return true;});
    await wait('compact board with controls above the fold',h=>h.all('.board-empty dt').length===4 && h.inView(h.exact('button','清空整个对话')));
    await wait('return to project',h=>{const el=h.all('.conversation').find(c=>h.text(c).includes('桌面工作台'));if(!el)return false;el.click();return true;});
    await wait('category badges',h=>h.all('.category-list button').some(x=>h.text(x).includes('frontend分区总管1 占用 · 1 卡点')) && h.all('.category-list button').some(x=>h.text(x).includes('api-contracts两层')));
    await wait('select category',h=>{const b=h.all('.category-list button').find(x=>h.text(x).startsWith('frontend'));if(!b)return false;b.click();return true;});
    await wait('scoped watch chips',h=>h.text(h.one('.watch')).includes('定向关注跨板:api-contracts') && h.all('.stream').some(x=>h.text(x).includes('build-dist')));
    await tab('分区总管汇报流'); for(const kind of ['派单提示词','交付说明','卡点上报','总控汇总']) assert(await evaluate((h,k)=>!!h.exact('.stream .badge',k),kind)); await noSecret();
    await btn('清空当前分类'); await title('清空当前分类？'); await btn('确认清空'); await dismissed();
    await wait('category cleared',h=>h.all('.stream').some(e=>h.text(e).includes('本分类暂无汇报')));
    const readBoard=(team,cat)=>api('/harness/bus?'+new URLSearchParams({teamId:team,...(cat && {category:cat})}));
    assert.equal((await readBoard('desktop-design','frontend')).stewardFeed.length,0); assert.equal((await readBoard('desktop-design','api-contracts')).board.potentialConflicts[0].resource,'api-schema'); assert.equal((await readBoard('desktop-design')).board.potentialConflicts[0].resource,'root-build');
    await tab('直连总线'); assert(await evaluate(h=>h.text(h.one('.stream:last-child')).includes('接口确认'))); await tab('工作日志'); await setField('查阅代理','ui-lead'); await wait('agent worklog',h=>h.all('.stream').some(e=>h.text(e).includes('完成界面核对')));
    await btn('清空整个对话'); await title('清空整个对话？'); await btn('确认清空'); await dismissed(); assert.equal((await readBoard('desktop-design')).messages.length,0); assert.equal((await readBoard('other-work')).conversationTitle,'另一个项目');
    console.log('PASS conversation order, category isolation, watch chips, redacted feeds and both clear scopes');
    await nav('/usage'); await heading('用量'); await wait('merged usage',h=>h.text(h.one('.kpis strong'))==='5,500');
    assert(await evaluate(h=>{const colors=h.all('.legend i').map(el=>getComputedStyle(el).backgroundColor);return colors[0]!==colors[1] && ['.bar-a','.bar-b'].every((s,i)=>h.all(s).some(el=>Number(el.getAttribute('height'))>0 && getComputedStyle(el).fill===colors[i])) && h.all('.y-axis span').length===3 && !h.one('.plot-empty');}));
    await tab('子代理'); assert.equal(await evaluate(h=>h.text(h.one('.kpis strong'))),'1,100'); await tab('多代理编排（预览版）'); assert.equal(await evaluate(h=>h.text(h.one('.kpis strong'))),'4,400'); await tab('团队'); assert(await evaluate(h=>h.all('td').some(e=>h.text(e)==='desktop-design')));
    // Age only the temporary Harness session; lifetime totals should still be nonzero.
    const sessionFile=path.join(tmp,'harness','sessions','team-session.json'), session=JSON.parse(fs.readFileSync(sessionFile,'utf8'));
    fs.writeFileSync(sessionFile,JSON.stringify({...session,updated_at:Date.now()/1000-8*86400}));
    await btn('刷新'); await wait('zero daily chart',h=>h.text(h.one('.plot-empty'))==='暂无用量记录' && h.text(h.one('.kpis strong'))==='4,400');
    await evaluate(()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true}))); await title('快速跳转'); await evaluate(h=>h.fill(h.one('input[aria-label="搜索页面"]'),'设置')); await evaluate(h=>h.one('input[aria-label="搜索页面"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))); await dismissed(); await wait('settings route',()=>location.pathname==='/settings');
    await heading('设置'); assert.equal(await evaluate(h=>h.all('button').filter(b=>h.text(b)==='重新检测' && b.querySelector('svg')).length),2);
    for (const [button,theme] of [['暗色','dark'],['亮色','light']]) {
      await btn(button); await wait('theme '+theme,(_h,t)=>document.documentElement.dataset.theme===t,theme);
      assert.equal(appliedTheme,theme); assert.equal((await api('/settings')).theme,theme);
      await nav('/'); await tab('默认端点'); await selectChevrons();
      await nav('/harness'); await tab('模型绑定'); await checkBindings(); await selectChevrons();
      await tab('协作策略'); await zoneFields(); await selectChevrons(); await nav('/settings');
    }
    console.log('PASS single custom select chevron on endpoints, model bindings and Zone Lead fields in light and dark themes');
    await btn('跟随系统');
    await checked('autoSilentUpdate',true); await toggle('autoSilentUpdate'); await checked('autoSilentUpdate',false);
    await toggle('autoCheckUpdates'); await checked('autoCheckUpdates',false);
    await btn('检查更新'); await wait('release shortcut',h=>!!h.one('aside footer button[title="查看可用更新"]'));
    assert.deepEqual(syncedPrefs,{autoCheckUpdates:false,autoSilentUpdate:false}); assert.equal((await api('/settings')).autoSilentUpdate,false);
    await toggle('autoSilentUpdate'); await wait('silent download progress',h=>!!h.exact('#updates b','正在后台静默下载 v1.1.0（42%）'));
    assert.deepEqual(syncedPrefs,{autoCheckUpdates:false,autoSilentUpdate:true}); assert.equal(native.autoInstallOnAppQuit,true);
    native.emit('error',new Error('fixture download failure'));
    await wait('quiet manual fallback',h=>!!h.exact('#updates button','下载更新') && !h.one('#updates [role=alert]'));
    await btn('下载更新'); await wait('manual retry progress',h=>!!h.exact('#updates b','正在下载 v1.1.0（42%）'));
    native.emit('update-downloaded',release);
    await wait('download ready',h=>!!h.exact('#updates b','新版本 v1.1.0 已在后台准备就绪（退出应用时自动静默安装）'));
    await toggle('autoSilentUpdate'); await wait('ready without install on quit',h=>!!h.exact('#updates b','新版本 v1.1.0 已在后台准备就绪'));
    assert.equal(native.autoInstallOnAppQuit,false); assert(!installed);
    await toggle('autoSilentUpdate'); await wait('rearm install on quit',h=>h.text(h.one('#updates')).includes('（退出应用时自动静默安装）'));
    await nav('/usage'); await click('aside footer button','v1.1.0 就绪'); await heading('设置');
    assert(!installed); await btn('立即静默重启安装'); assert(installed);
    await btn('打开使用教程'); await title('Phuket Agent · 使用教程'); await btn('我知道了'); await dismissed();
    await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride'); win.setSize(680,480); await wait('compact layout',()=>window.innerWidth<=680); assert(await evaluate(h=>{const main=h.one('main');return main.scrollWidth<=main.clientWidth+1 && document.documentElement.scrollWidth<=window.innerWidth; }));
    await nav('/harness'); await tab('客户端部署'); await btn('卸载'); await title('卸载所选目标？'); await btn('确认卸载'); await dismissed();
    await wait('harness uninstalled',h=>!h.all('.client-row .badge').some(e=>h.text(e)==='已部署'));
    assert(!(await api('/harness')).clients.find(c=>c.id==='codex').installed); assert((await api('/subagent')).harnesses.find(c=>c.id==='codex').installed);
    await nav('/'); await tab('客户端部署'); await btn('卸载'); await title('卸载所选目标？'); await btn('确认卸载'); await dismissed();
    await wait('subagent uninstalled',h=>!h.all('.client-row .badge').some(e=>h.text(e)==='已部署'));
    assert(!(await api('/subagent')).harnesses.find(c=>c.id==='codex').installed);
    // Temporarily take just the test fixture offline, without changing its contents.
    const fixture=path.join(tmp,'switch','phuket-switch.db'), offline=fixture+'.offline';
    fs.renameSync(fixture,offline);
    try {
      await reload(); await wait('standalone mode',h=>h.text(h.one('[data-testid="switch-status"]'))==='独立端点模式' && !!h.field('凭据来源'));
      assert.equal(await evaluate(h=>h.all('.group-card').length),0); await setField('凭据来源','');
      await setField('基础地址',url+'/v1'); await setField('默认模型','local-test'); await setField('API 密钥','manual-fixture-only'); await setField('协议','openai-chat');
      await tab('跨分组 Profile'); await wait('remove offline binding',h=>{const b=h.all('button').find(x=>x.getAttribute('aria-label')==='移除 Profile Atlas Research');if(!b){const summary=h.one('.disclosure summary');summary?.click();return false;}b.click();return true;});
      await tab('客户端部署'); await pickClient('Codex'); await btn('部署到客户端'); await title('部署差异'); assert(!await evaluate(()=>document.body.textContent.includes('manual-fixture-only'))); await btn('确认部署'); await dismissed();
      const independent=await api('/subagent'); assert.equal(independent.config.keySource,'manual'); assert.equal(independent.config.model,'local-test'); assert.equal(independent.config.switchProviderId,null);
      await nav('/harness'); await tab('模型绑定');
      await wait('manual Profile chips and datalist without Switch',h=>h.exact('.model-source.configured button','local-test') && !h.one('.model-source.detected') && [...h.field('模型标识').list.options].some(o=>o.value==='local-test'));
      assert(await evaluate(h=>h.one('main').scrollWidth<=h.one('main').clientWidth+1),'Model editor should fit the compact viewport');
    } finally { fs.renameSync(offline,fixture); }
    console.log('PASS independent uninstalls and manual-only deployment without a discovery database');
    await noSecret(); assert.deepEqual(errors,[]); console.log('PASS source totals, settings, theme IPC, updater, quick jump, compact layout; 0 renderer errors'); code=0;
  } catch(e) { console.error(e); }
  finally { clearInterval(capture);own();if(process.send)await new Promise(resolve=>process.send({ownedPids:[...owned]},resolve));wc.debugger.detach();win.destroy();app.exit(code); }
}
// Do not await app.whenReady() during ESM entry-point evaluation: Electron emits
// ready after its main module finishes loading.
if (process.versions.electron) {
  fs.appendFileSync(path.join(process.env.AGENT_SMOKE_ROOT,'steps.txt'),`Electron ${process.versions.electron} entry\n`);
  void windowRunner().catch(async e => { fs.appendFileSync(path.join(process.env.AGENT_SMOKE_ROOT,'steps.txt'),String(e.stack)+'\n'); console.error(e); (await import('electron')).app.exit(1); });
} else await parent();
