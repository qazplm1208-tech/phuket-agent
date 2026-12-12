// Run after `npm run build`. The HTTP app listens on :0 in this process; only the
// hidden Electron window (or headless Chromium/Edge fallback when Electron's USER32 init
// is blocked in a restricted desktop sandbox) is a child. No outside requests or real homes.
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
  ['alpha', 'Studio Local', ['alpha-small', 'alpha-long']],
  ['beta', 'Atlas Research', ['beta-large', 'claude-sonnet-5-5']],
  ['docs', 'Documentation', ['gpt-6.2-astra']],
  ['design', 'Product Design', ['design-small']],
  ['lab', 'Sandbox', ['deepseek-v4.1-flash']],
];
const testKeys = fixtureGroups.map(([id], i) => `fixture-only-${id}-${2271 + i}`);
const originOf = s => `http://127.0.0.1:${s.address().port}`;
async function listen(s) { s.listen(0, '127.0.0.1'); await once(s, 'listening'); return s; }
async function stop(s) { if (!s?.listening) return; const done = once(s, 'close'); s.close(); s.closeAllConnections(); await done; }
const hash = p => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// Valid 1x1 neutral zinc PNG for screenshot timeline verification.
const samplePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQV9f6DwACaQF4Oo4sbAAAAABJRU5ErkJggg==',
  'base64',
);

function scan() {
  const forbidden = /ai\.(?:pukit|phuket)core\.com/i;
  let count = 0;
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) {
        count++;
        const text = fs.readFileSync(p, 'utf8');
        assert(!forbidden.test(text), `Unexpected vendor host: ${p}`);
      }
    }
  }
  walk(path.join(root, 'web'));
  walk(path.join(root, 'scripts'));
  console.log(`PASS source scan (${count} files)`);
}

function findHeadlessBrowser() {
  const candidates = process.platform === 'win32'
    ? [
        process.env.PHUKET_AGENT_BROWSER,
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
    : process.platform === 'darwin'
      ? [
          process.env.PHUKET_AGENT_BROWSER,
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        ]
      : [
          process.env.PHUKET_AGENT_BROWSER,
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/microsoft-edge',
        ];
  return candidates.find(p => p && fs.existsSync(p)) || null;
}

function fixtureFiles(temp, modelsOrigin) {
  const put = (abs, obj, lines = false) => {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, lines ? obj.map(x => JSON.stringify(x)).join('\n') + '\n' : JSON.stringify(obj, null, 2));
  };
  const nowSec = Date.now() / 1000;
  const yesterdaySec = nowSec - 86400;

  const shotPath = path.join(temp, 'fixture-shot.png');
  fs.writeFileSync(shotPath, samplePng);

  const swarmsRoot = path.join(temp, 'swarm-data', 'swarms');

  const s1 = path.join(swarmsRoot, 'phuket-v2-launch');
  put(path.join(s1, 'meta.json'), {
    swarm_id: 'phuket-v2-launch',
    title: 'Phuket Swarm v2.0 架构重构',
    workspace: path.join(temp, 'workspace-demo'),
    created_at: nowSec - 1800,
    updated_at: nowSec,
    archived: false,
  });
  put(path.join(s1, 'plan.json'), {
    goal: {
      title: '交付跨客户端 Phuket Swarm v2.0 工作台',
      line: '统一 Python MCP 蜂群引擎、9 客户端（含 DSH）部署器与全新亮暗双主题桌面工作台。',
    },
    tasks: {
      'swarm-core': 'Python 3.10+ 零依赖 MCP 与 WebSocket 引擎',
      'server-backend': 'Swarm 后端 API、9 客户端部署与旧版清理',
      frontend: '5 路由蜂群工作台与实时留言板重构',
      'dsh-auditor': 'DeepSeek Harness YAML 完整性与回归审计',
    },
    threads: [
      {
        id: 'engine',
        title: '核心引擎与协议层',
        goal: '实现原生 WebSocket 连接池与跨 CLI MCP 注入',
        tasks: ['swarm-core', 'dsh-auditor'],
      },
      {
        id: 'workbench',
        title: '后端服务与桌面工作台',
        goal: '打通实时留言板、模型路由、9 客户端部署与用量统计',
        tasks: ['server-backend', 'frontend'],
      },
    ],
    updated_at: nowSec,
  });
  put(path.join(s1, 'roster.json'), {
    'swarm-core': {
      name: 'swarm-core',
      model: 'gpt-6.2-astra',
      profile: 'default',
      runtime: 'native',
      state: 'working',
      workspace_mode: 'share',
      workspace_path: path.join(s1, 'workspaces', 'swarm-core'),
      channels: ['main', 'engine'],
      parent: 'coordinator',
      forked_from: null,
      parked_on: null,
      last_read_seq: 3,
      last_post_seq: 2,
      last_post_at: nowSec - 90,
      error: null,
      created_at: nowSec - 1700,
      updated_at: nowSec - 15,
      usage: { input_tokens: 48200, cached_tokens: 34100, output_tokens: 6400, reasoning_tokens: 1800 },
    },
    'server-backend': {
      name: 'server-backend',
      model: 'gpt-6.2-sol',
      profile: 'default',
      runtime: 'codex',
      state: 'working',
      workspace_mode: 'share',
      workspace_path: path.join(s1, 'workspaces', 'server-backend'),
      channels: ['main', 'api'],
      parent: 'coordinator',
      forked_from: null,
      parked_on: null,
      last_read_seq: 3,
      last_post_seq: 2,
      last_post_at: nowSec - 60,
      error: null,
      created_at: nowSec - 1650,
      updated_at: nowSec - 10,
      usage: { input_tokens: 31500, cached_tokens: 21000, output_tokens: 4900, reasoning_tokens: 900 },
    },
    frontend: {
      name: 'frontend',
      model: 'claude-sonnet-5-5',
      profile: 'beta',
      runtime: 'claude-code',
      state: 'waiting',
      workspace_mode: 'inherit',
      workspace_path: path.join(temp, 'workspace-demo'),
      channels: ['main', 'ui'],
      parent: 'coordinator',
      forked_from: 'coordinator',
      parked_on: '等待 @verifier 验收',
      parked_since: nowSec - 45,
      last_read_seq: 3,
      last_post_seq: 3,
      last_post_at: nowSec - 30,
      error: null,
      created_at: nowSec - 1600,
      updated_at: nowSec - 30,
      usage: { input_tokens: 26800, cached_tokens: 19400, output_tokens: 5200, reasoning_tokens: 0 },
    },
    'dsh-auditor': {
      name: 'dsh-auditor',
      model: 'deepseek-v4.1-flash',
      profile: 'lab',
      runtime: 'deepseek-harness',
      state: 'stopped',
      workspace_mode: 'branch',
      workspace_path: path.join(s1, 'workspaces', 'dsh-auditor'),
      channels: ['main'],
      parent: 'coordinator',
      forked_from: null,
      parked_on: null,
      last_read_seq: 2,
      last_post_seq: 0,
      last_post_at: null,
      error: null,
      created_at: nowSec - 1500,
      updated_at: nowSec - 300,
      usage: { input_tokens: 12400, cached_tokens: 8200, output_tokens: 1900, reasoning_tokens: 300 },
    },
  });
  put(path.join(s1, 'channels.json'), {
    main: { name: 'main', topic: '全局任务调度与交付汇总', creator: 'coordinator', archived: false, subscribers: ['swarm-core', 'server-backend', 'frontend', 'dsh-auditor'], created_at: nowSec - 1800 },
    ui: { name: 'ui', topic: '工作台视觉设计与交互验收', creator: 'frontend', archived: false, subscribers: ['frontend'], created_at: nowSec - 1200 },
    api: { name: 'api', topic: '前后端契约与接口对齐', creator: 'server-backend', archived: false, subscribers: ['server-backend', 'frontend'], created_at: nowSec - 1400 },
  });
  put(
    path.join(s1, 'board.jsonl'),
    [
      {
        seq: 1,
        ts: nowSec - 1500,
        sender: 'coordinator',
        channel: 'main',
        text: '@all [brief] 启动 Phuket Swarm v2.0 重构，请各成员按线程并行推进，完成后在 #main 汇报。',
        mentions: ['all'],
        screenshots: [],
        kind: 'brief',
      },
      {
        seq: 2,
        ts: nowSec - 600,
        sender: 'server-backend',
        channel: 'api',
        text: '@frontend [contract] `shared/types.ts` 与全部 `/api/swarm/*` 契约已就绪（含 password=sample-hidden-value 脱敏校验）。',
        mentions: ['frontend'],
        screenshots: [],
        kind: 'message',
      },
      {
        seq: 3,
        ts: nowSec - 30,
        sender: 'frontend',
        channel: 'ui',
        text: `@coordinator [done] 5 路由 Swarm Workbench 视觉与暗亮双主题已构建完成，请查收 #ui 截图。\nScreenshot: ${shotPath} | Swarm Hub 亮暗主题首屏验收`,
        mentions: ['coordinator'],
        screenshots: [{ path: shotPath, caption: 'Swarm Hub 亮暗主题首屏验收' }],
        kind: 'done',
      },
    ],
    true,
  );
  put(path.join(s1, 'sessions', 'swarm-core.json'), {
    session_id: 'phuket-v2-launch:swarm-core',
    swarm_id: 'phuket-v2-launch',
    member: 'swarm-core',
    runtime: 'native',
    model: 'gpt-6.2-astra',
    profile: 'default',
    protocol: 'openai-responses',
    cwd: path.join(temp, 'workspace-demo'),
    turns: 6,
    total_input_tokens: 48200,
    total_cached_tokens: 34100,
    total_output_tokens: 6400,
    total_reasoning_tokens: 1800,
    updated_at: nowSec - 15,
  });
  put(path.join(s1, 'sessions', 'frontend.json'), {
    session_id: 'phuket-v2-launch:frontend',
    swarm_id: 'phuket-v2-launch',
    member: 'frontend',
    runtime: 'claude-code',
    model: 'claude-sonnet-5-5',
    profile: 'beta',
    protocol: 'anthropic-messages',
    cwd: path.join(temp, 'workspace-demo'),
    turns: 4,
    total_input_tokens: 26800,
    total_cached_tokens: 19400,
    total_output_tokens: 5200,
    total_reasoning_tokens: 0,
    updated_at: nowSec - 30,
  });

  const s2 = path.join(swarmsRoot, 'docs-audit');
  put(path.join(s2, 'meta.json'), {
    swarm_id: 'docs-audit',
    title: '文档与回归检查',
    workspace: path.join(temp, 'docs-repo'),
    created_at: yesterdaySec,
    updated_at: yesterdaySec,
    archived: false,
  });
  put(path.join(s2, 'plan.json'), { goal: { title: '核对安装与迁移文档', line: '确保说明清晰无遗留术语。' }, tasks: {}, threads: [], updated_at: yesterdaySec });
  put(path.join(s2, 'roster.json'), {});
  put(path.join(s2, 'channels.json'), { main: { name: 'main', topic: '主频道', creator: 'coordinator', archived: false, subscribers: [], created_at: yesterdaySec } });
  put(path.join(s2, 'board.jsonl'), [{ seq: 1, ts: yesterdaySec, sender: 'coordinator', channel: 'main', text: '初始化文档核对任务', mentions: [], screenshots: [], kind: 'message' }], true);

  put(path.join(temp, 'legacy-sub', 'sessions', 'legacy-ui-session.json'), {
    session_id: 'legacy-ui-session',
    model: 'alpha-small',
    protocol: 'openai-chat',
    profile: 'default',
    agent_id: 'ui-lead',
    turns: 3,
    total_input_tokens: 10000,
    total_cached_tokens: 4000,
    total_output_tokens: 2000,
    updated_at: yesterdaySec,
  });

  const home = path.join(temp, 'home');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.codex', 'config.toml'),
    '[mcp_servers.phuket-harness]\ncommand = "python"\nargs = ["harness_mcp_server.py"]\n',
  );
  fs.mkdirSync(path.join(home, '.dsh'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.dsh', 'cordis.patch.yml'),
    [
      '- insert:',
      '    - id: keep-me',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: keep-me',
      '        transport: stdio',
      '        command: node',
      '        args:',
      '          - demo.js',
      '- insert:',
      '    - id: phuket-harness',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: phuket-harness',
      '        transport: stdio',
      '        command: python',
      '        args:',
      '          - old.py',
      '',
    ].join('\n'),
  );
  fs.mkdirSync(path.join(home, '.gemini', 'config', 'plugins', 'gpt-astra-subagent'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.gemini', 'config', 'plugins', 'gpt-astra-subagent', 'plugin.json'),
    JSON.stringify({ name: 'gpt-astra-subagent', version: '1.8.2' }),
  );

  return fixtureGroups.map(([id, groupName, models], i) => ({
    id,
    groupName,
    groupId: `group-${i}`,
    name: `Provider ${i}`,
    baseUrl: modelsOrigin + '/v1',
    protocol: i === 1 ? 'anthropic-messages' : 'openai-responses',
    model: models[0],
    models,
    apiKey: testKeys[i],
  }));
}

function existsPid(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e.code === 'ESRCH') return false;
    throw e;
  }
}

function killOwned(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
  else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  }
}

function dom() {
  const all = (selector, base = document) => [...base.querySelectorAll(selector)].filter(e => e.getClientRects().length && !e.closest('[hidden]'));
  const one = (s, b) => all(s, b)[0];
  const text = e => e?.textContent.trim() ?? '';
  const exact = (s, v, b) => all(s, b).find(e => text(e) === v);
  const field = label => {
    const el = all('label.field').find(e => text(e.querySelector('span')) === label);
    return el?.querySelector('input,select,textarea');
  };
  const fill = (el, value) => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  };
  return { all, one, text, exact, field, fill };
}

/** Shared full 5-route + Light/Dark + updater + deploy + usage workbench test suite. */
async function runWorkbenchSuite(driver) {
  const {
    url, tmp, shotDir, errors, native, getInstalled, getAppliedTheme, getSyncedPrefs,
    evaluate, loadURL, reload, setViewport, capturePng,
  } = driver;

  const wait = async (label, fn, ...args) => {
    const until = Date.now() + 15000;
    while (Date.now() < until) {
      assert.deepEqual(errors, []);
      if (await evaluate(fn, ...args)) return;
      await delay(60);
    }
    const alerts = await evaluate(h => h.all('[role=alert]').map(e => h.text(e)));
    throw new Error(`Timed out: ${label}. ${alerts.join(' | ')}`);
  };
  const click = async (selector, label) => {
    await wait(`click ${label}`, (h, s, v) => {
      const el = h.exact(s, v);
      if (!el || el.disabled) return false;
      el.click();
      return true;
    }, selector, label);
  };
  const btn = label => click('button', label);
  const tab = label => click('[role=tab]', label);
  const setField = (label, value) => wait(`edit ${label}`, (h, k, v) => {
    const el = h.field(k);
    if (!el || el.disabled) return false;
    h.fill(el, v);
    return true;
  }, label, value);
  const checked = (name, v) => wait(`${name} = ${v}`, (h, k, v) => h.one(`[name="${k}"]`)?.checked === v, name, v);
  const toggle = name => wait('toggle ' + name, (h, k) => {
    const el = h.one(`[name="${k}"]`);
    if (!el || el.disabled) return false;
    el.click();
    return true;
  }, name);
  const nav = p => wait('navigate ' + p, (h, p) => {
    const a = h.one(`nav a[href="${p}"]`);
    if (!a) return false;
    a.click();
    return true;
  }, p);
  const api = async (p, method = 'GET', body) => {
    const r = await fetch(url + '/api' + p, { method, ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    assert(r.ok, `${method} ${p} ${r.status}`);
    return r.status === 204 ? undefined : r.json();
  };
  const title = t => wait('dialog ' + t, (h, t) => h.one('dialog[open] h2')?.textContent.includes(t), t);
  const dismissed = () => wait('dialog dismissed', h => !h.one('dialog[open]'));
  const noSecret = async () => {
    const text = await evaluate(() => document.body.textContent);
    for (const secret of [...testKeys, 'sample-hidden-value']) assert(!text.includes(secret), 'Credential present in rendered content');
  };
  const heading = name => wait('single heading: ' + name, (h, n) => document.querySelectorAll('h1').length === 1 && h.text(h.one('h1')).includes(n), name);
  const snap = async name => {
    if (!shotDir) return;
    fs.mkdirSync(shotDir, { recursive: true });
    await delay(250);
    const png = await capturePng();
    fs.writeFileSync(path.join(shotDir, name), png);
    console.log('SHOT', path.join(shotDir, name));
  };
  const setTheme = async mode => {
    await api('/settings', 'PUT', { theme: mode });
    await reload();
    await wait('theme ' + mode, (_h, m) => document.documentElement.dataset.theme === m, mode);
  };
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

  await setViewport(1360, 860);
  await loadURL(url + '/');
  const health = await api('/health');
  assert.equal(health.version, manifest.version);
  assert.equal(health.apiVersion, 2);

  // 1. Tutorial welcome, dismissal, reload, manual open, update highlight
  await title('欢迎使用 Phuket Agent v2');
  assert(await evaluate(h => document.activeElement === h.one('dialog h2')));
  await btn('开始使用');
  await dismissed();
  assert.equal((await api('/settings')).seenTutorialVersion, health.version);
  await reload();
  await wait('swarm hub loaded', h => !!h.one('[data-testid="swarm-hub"]') && h.all('.swarm-item').length === 2);
  assert.equal(await evaluate(h => !!h.one('dialog[open]')), false);
  await click('aside footer button', '使用教程');
  await title('Phuket Agent · 使用教程');
  await evaluate(h => h.all('.chapter-tab')[2].click());
  await btn('前往此页');
  await dismissed();
  await wait('tutorial jump to deploy', () => location.pathname === '/deploy');
  await api('/settings', 'PUT', { seenTutorialVersion: '1.0.4' });
  await reload();
  await title(`已更新至 v${health.version}`);
  assert(await evaluate(h => h.text(h.one('.highlight')).includes('v2.0 新版亮点')));
  await btn('我知道了');
  await dismissed();
  console.log('PASS tutorial welcome, reload, manual jump and v2.0 update notice');

  // 2. Capture clean Light & Dark visual proof screenshots BEFORE mutating fixtures!
  if (shotDir) {
    await setTheme('dark');
    await nav('/');
    await wait('hub overview ready', h => h.all('.member-card').length === 4 && h.all('.thread-card').length === 2 && h.all('.shot-card').length === 1);
    await snap('01-swarm-hub-overview-dark.png');
    await evaluate(h => h.all('[role=tab]').find(e => h.text(e).startsWith('留言板'))?.click());
    await wait('board stream ready', h => h.all('.msg-card').length >= 3);
    await snap('02-swarm-hub-board-dark.png');
    await nav('/models');
    await wait('models ready', h => h.all('.group-card').length === 5 && h.all('.runtime-card').length === 4);
    await snap('03-models-runtimes-dark.png');
    await nav('/deploy');
    await wait('deploy ready', h => !!h.one('[data-testid="legacy-banner"]') && h.all('.client-card').length === 9);
    await snap('04-deploy-dsh-legacy-dark.png');
    await nav('/usage');
    await wait('usage ready', h => !!h.one('[data-testid="kpi-input"]') && h.all('.model-bar-row').length >= 2);
    await snap('05-usage-ledger-dark.png');

    await setTheme('light');
    await nav('/');
    await wait('hub overview light ready', h => h.all('.member-card').length === 4);
    await snap('06-swarm-hub-overview-light.png');
    await evaluate(h => h.all('[role=tab]').find(e => h.text(e).startsWith('留言板'))?.click());
    await wait('board stream light ready', h => h.all('.msg-card').length >= 3);
    await snap('07-swarm-hub-board-light.png');
    await nav('/models');
    await wait('models light ready', h => h.all('.group-card').length === 5);
    await snap('08-models-runtimes-light.png');
    await nav('/deploy');
    await wait('deploy light ready', h => !!h.one('[data-testid="legacy-banner"]') && h.all('.client-card').length === 9);
    await snap('09-deploy-dsh-legacy-light.png');
    await nav('/usage');
    await wait('usage light ready', h => !!h.one('[data-testid="kpi-input"]') && h.all('.model-bar-row').length >= 2);
    await snap('10-usage-ledger-light.png');
    await setTheme('dark');
  }

  // 3. Exercise Route 1: Swarm Hub (/)
  await nav('/');
  await heading('Phuket Swarm v2.0 架构重构');
  assert.equal(await evaluate(h => h.text(h.one('[data-testid="switch-status"]'))), '已识别 Phuket Switch · 5 个分组');
  await wait('goal hero + threads + roster + screenshots', h =>
    h.text(h.one('.goal-hero')).includes('交付跨客户端 Phuket Swarm v2.0 工作台') &&
    h.all('.thread-card').length === 2 &&
    h.all('.member-card').length === 4 &&
    h.all('.shot-card').length === 1,
  );
  await evaluate(h => h.one('.shot-card').click());
  await title('Swarm Hub 亮暗主题首屏验收');
  await wait('lightbox image loaded', h => {
    const img = h.one('.lightbox-img');
    return !!img && img.complete && img.naturalWidth > 0;
  });
  await btn('关闭');
  await dismissed();

  await evaluate(h => h.all('[role=tab]').find(e => h.text(e).startsWith('留言板'))?.click());
  await wait('board messages', h => h.all('.msg-card').length === 3);
  await noSecret();
  await evaluate(h => h.fill(h.one('textarea[aria-label="向留言板发送消息"]'), '@swarm-core 请继续推进 WebSocket 单测'));
  await btn('发送');
  await wait('posted message visible', h => h.all('.msg-card').length === 4 && h.text(h.all('.msg-card').at(-1)).includes('请继续推进 WebSocket 单测'));

  await evaluate(h => h.all('[role=tab]').find(e => h.text(e).startsWith('总览'))?.click());
  await wait('roster visible', h => h.all('.member-card').length === 4);
  await evaluate(h => {
    const card = h.all('.member-card').find(c => h.text(c).includes('@dsh-auditor'));
    h.exact('button', 'Kill', card)?.click();
  });
  await title('终止成员 @dsh-auditor');
  await btn('确认终止');
  await dismissed();
  await wait('member killed state', h => h.all('.member-card.state-killed').some(c => h.text(c).includes('@dsh-auditor')));

  await evaluate(h => {
    const item = h.all('.swarm-item').find(c => h.text(c).includes('文档与回归检查'));
    item?.querySelector('button[aria-label^="删除蜂群"]')?.click();
  });
  await title('删除此蜂群记录');
  await btn('确认删除');
  await dismissed();
  await wait('secondary swarm deleted', h => h.all('.swarm-item').length === 1);
  console.log('PASS Swarm Hub: overview, threads, roster, lightbox, live board composer, kill & delete');

  // 4. Exercise Route 2: Models & Runtimes (/models)
  await nav('/models');
  await heading('模型与引擎');
  await wait('5 switch groups & 4 runtimes', h => h.all('.group-card').length === 5 && h.all('.runtime-card').length === 4);
  await checked('openaiWebSocket', true);
  await selectChevrons();
  assert(await evaluate(h => h.exact('button', '保存配置').disabled));
  await evaluate(h => {
    const card = h.all('.group-card').find(c => h.text(c).includes('Studio Local'));
    h.exact('button', '设为默认', card)?.click();
  });
  await evaluate(h => {
    const card = h.all('.group-card').find(c => h.text(c).includes('Atlas Research'));
    h.exact('button', '导入 Profile', card)?.click();
  });
  await setField('压缩触发阈值（%）', '84');

  await setField('模型标识', 'bad slug');
  await btn('添加 / 更新');
  await wait('invalid model rejected', h => !!h.one('.model-quick [role=alert]'));
  await setField('模型标识', 'gpt-6.2-astra');
  await setField('专属运行器', 'native');
  await setField('模型短说明（选填）', '主力核心引擎');
  await btn('添加 / 更新');
  await wait('binding row created', h => h.all('.model-binding-row').length === 1);

  await btn('保存配置');
  await wait('models config saved', h => h.exact('button', '保存配置').disabled && !h.exact('.page-head .badge', '未保存'));
  const savedSwarm = await api('/swarm');
  assert.equal(savedSwarm.config.compactTriggerPct, 84);
  assert.equal(savedSwarm.config.openaiWebSocket, true);
  assert.equal(savedSwarm.config.modelRuntimes['gpt-6.2-astra'], 'native');
  assert.equal(savedSwarm.config.profiles.length, 2);

  await evaluate(h => h.exact('button', '测试连接', h.one('.page-head'))?.click());
  await title('连接与握手诊断结果');
  await wait('diagnostic ok', h => h.text(h.one('dialog')).includes('连接就绪') && h.text(h.one('dialog')).includes('上游端点可用'));
  await btn('关闭');
  await dismissed();
  console.log('PASS Models & Runtimes: Switch sync, profiles, WS toggle, bindings, save & live loopback test');

  // 5. Exercise Route 3: Deploy & Migration (/deploy)
  await nav('/deploy');
  await heading('客户端部署');
  await wait('9 clients + DSH + legacy banner', h =>
    h.all('.client-card').length === 9 &&
    !!h.one('[data-client-id="deepseek-harness"]') &&
    !!h.one('[data-testid="legacy-banner"]'),
  );
  await btn('清理旧版插件');
  await title('一键清理旧版插件');
  await btn('确认清理');
  await dismissed();
  await wait('legacy banner cleared', h => !!h.one('[data-testid="legacy-clean"]') && !h.one('[data-testid="legacy-banner"]'));

  for (const id of ['codex', 'deepseek-harness']) {
    await evaluate((h, cid) => {
      const box = h.one(`[data-client-id="${cid}"] input[type=checkbox]`);
      if (box && !box.checked) box.click();
    }, id);
  }
  await evaluate(h => h.exact('button', '预览差异', h.one('.page-head'))?.click());
  await title('部署差异预览');
  await noSecret();
  await btn('关闭预览');
  await dismissed();

  await evaluate(h => h.exact('button', '部署到客户端')?.click());
  await title('部署差异预览');
  await btn('确认部署');
  await dismissed();
  const deployed = await api('/swarm');
  assert(deployed.clients.find(c => c.id === 'codex')?.installed, 'Codex should be installed');
  assert(deployed.clients.find(c => c.id === 'deepseek-harness')?.installed, 'DSH should be installed');
  const dshYaml = fs.readFileSync(path.join(tmp, 'home', '.dsh', 'cordis.patch.yml'), 'utf8');
  assert(dshYaml.includes('keep-me'), 'DSH YAML must preserve existing user entries');
  assert(!dshYaml.includes('phuket-harness'), 'Legacy phuket-harness must be cleaned from DSH YAML');

  await btn('卸载所选');
  await title('卸载所选目标的 Swarm 配置');
  await btn('确认卸载');
  await dismissed();
  const afterRemove = await api('/swarm');
  assert(!afterRemove.clients.find(c => c.id === 'codex')?.installed);
  assert(!afterRemove.clients.find(c => c.id === 'deepseek-harness')?.installed);
  console.log('PASS Deploy & Migration: 9 clients, DSH YAML preservation, legacy cleanup, redacted diff, deploy & remove');

  // 6. Exercise Route 4: Usage Ledger (/usage)
  await nav('/usage');
  await heading('用量统计');
  await wait('usage KPIs & chart & sessions', h =>
    h.text(h.one('[data-testid="kpi-input"]')) === '85,000' &&
    h.all('.model-bar-row').length === 3 &&
    h.all('tbody tr').length === 3,
  );
  await tab('Swarm');
  await wait('swarm-only usage', h => h.text(h.one('[data-testid="kpi-input"]')) === '75,000' && h.all('tbody tr').length === 2);
  await tab('历史归档');
  await wait('legacy-only usage', h => h.text(h.one('[data-testid="kpi-input"]')) === '10,000' && h.all('tbody tr').length === 1);
  await tab('全部');
  console.log('PASS Usage Ledger: KPIs, source filters, 7-day chart, per-model bars & session table');

  // 7. Exercise Route 5: Settings, Light/Dark Themes, IPC & Silent Auto-Update (/settings)
  await evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })));
  await title('快速跳转');
  await evaluate(h => h.fill(h.one('input[aria-label="搜索页面"]'), '设置'));
  await evaluate(h => h.one('input[aria-label="搜索页面"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  await dismissed();
  await wait('settings route', () => location.pathname === '/settings');
  await heading('设置与更新');

  for (const [button, theme] of [['亮色', 'light'], ['暗色', 'dark']]) {
    await btn(button);
    await wait('theme ' + theme, (_h, t) => document.documentElement.dataset.theme === t, theme);
    assert.equal(getAppliedTheme(), theme);
    assert.equal((await api('/settings')).theme, theme);
    await nav('/models');
    await selectChevrons();
    await nav('/settings');
  }
  await btn('跟随系统');

  await checked('autoSilentUpdate', true);
  await toggle('autoSilentUpdate');
  await checked('autoSilentUpdate', false);
  await toggle('autoCheckUpdates');
  await checked('autoCheckUpdates', false);
  await btn('检查更新');
  await wait('release shortcut', h => !!h.one('aside footer button[title="查看可用更新"]'));
  assert.deepEqual(getSyncedPrefs(), { autoCheckUpdates: false, autoSilentUpdate: false });
  await toggle('autoSilentUpdate');
  await wait('silent download progress', h => !!h.exact('#updates b', '正在后台静默下载 v2.1.0（48%）'));
  assert.equal(native.autoInstallOnAppQuit, true);
  native.emit('error', new Error('fixture download failure'));
  await wait('quiet manual fallback', h => !!h.exact('#updates button', '下载更新') && !h.one('#updates [role=alert]'));
  await btn('下载更新');
  await wait('manual retry progress', h => !!h.exact('#updates b', '正在下载 v2.1.0（48%）'));
  native.emit('update-downloaded', { version: '2.1.0' });
  await wait('download ready', h => !!h.exact('#updates b', '新版本 v2.1.0 已在后台准备就绪（退出应用时自动静默安装）'));
  await nav('/usage');
  await click('aside footer button', 'v2.1.0 就绪');
  await heading('设置与更新');
  assert(!getInstalled());
  await btn('立即静默重启安装');
  assert(getInstalled());

  // Compact layout zero-overflow check
  await setViewport(680, 500);
  await wait('compact layout', () => window.innerWidth <= 680);
  assert(await evaluate(h => {
    const main = h.one('main');
    return main.scrollWidth <= main.clientWidth + 1 && document.documentElement.scrollWidth <= window.innerWidth;
  }), 'Compact viewport must not overflow horizontally');

  await noSecret();
  assert.deepEqual(errors, []);
  console.log('PASS Settings, Light/Dark IPC, silent updater, Ctrl+K palette, compact layout; 0 renderer errors');
}

/** CDP Headless Chromium/Edge runner used when Electron cannot init USER32 inside restricted sandboxes. */
async function runWithHeadlessBrowser({ url, temp, shotDir }) {
  const browser = findHeadlessBrowser();
  assert(browser, 'Electron failed to initialize and no Chromium/Edge binary was found for fallback');
  const child = spawn(
    browser,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-component-update',
      `--user-data-dir=${path.join(temp, 'browser-cdp')}`,
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  let wsEndpoint = '';
  let stderrBuf = '';
  const waitWs = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP startup timeout: ' + stderrBuf)), 15000);
    child.stderr.on('data', chunk => {
      stderrBuf += chunk.toString();
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Browser exited ${code}: ${stderrBuf}`)); });
  });

  let ws;
  try {
    wsEndpoint = await waitWs;
    const port = new URL(wsEndpoint).port;
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0];
    assert(pageTarget?.webSocketDebuggerUrl, 'Missing CDP page target');

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await once(ws, 'open');

    let seq = 0;
    const pending = new Map();
    const listeners = new Map();
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method && listeners.has(msg.method)) {
        for (const fn of listeners.get(msg.method)) fn(msg.params);
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const on = (method, fn) => {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    };

    const errors = [];
    let installed = false;
    let appliedTheme = '';
    let syncedPrefs;
    const release = { version: '2.1.0' };
    const native = new EventEmitter();
    native.checkForUpdates = async () => { native.emit('update-available', release); };
    native.downloadUpdate = async () => { native.emit('download-progress', { percent: 48 }); };
    native.quitAndInstall = (silent, relaunch) => { assert(silent && relaunch); installed = true; };

    const { createUpdater } = await import('../electron/updater.mjs');
    const updater = createUpdater({
      app: { isPackaged: true },
      platform: 'win32',
      portable: false,
      nativeUpdater: native,
      currentVersion: manifest.version,
      owner: 'fixture',
      repo: 'agent',
      notify: (channel, value) => {
        void send('Runtime.evaluate', {
          expression: `window.__phuketEmit && window.__phuketEmit(${JSON.stringify(channel)}, ${JSON.stringify(value)})`,
        }).catch(() => {});
      },
      prepareQuit: async () => {},
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Network.enable');
    await send('Runtime.addBinding', { name: '__phuketRpc' });

    on('Runtime.exceptionThrown', p => errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text));
    on('Runtime.consoleAPICalled', p => {
      if (['error', 'assert'].includes(p.type)) errors.push(p.args.map(x => x.value ?? x.description).join(' '));
    });
    on('Log.entryAdded', p => { if (p.entry.level === 'error') errors.push(p.entry.text); });
    on('Network.requestWillBeSent', p => {
      const u = p.request.url;
      if (/^https?:\/\//i.test(u) && new URL(u).origin !== url) errors.push('Unexpected non-fixture request: ' + u);
    });
    on('Runtime.bindingCalled', async p => {
      if (p.name !== '__phuketRpc') return;
      const { id, method, arg } = JSON.parse(p.payload);
      try {
        let res;
        if (method === 'getVersion') res = manifest.version;
        else if (method === 'setTheme') { appliedTheme = arg; }
        else if (method === 'isMaximized') res = false;
        else if (method === 'updater:getState') res = updater.getState();
        else if (method === 'updater:check') res = await updater.check();
        else if (method === 'updater:download') res = await updater.download();
        else if (method === 'updater:install') res = await updater.install();
        else if (method === 'updater:syncPreferences') { syncedPrefs = arg; updater.syncPreferences(arg); }
        await send('Runtime.evaluate', { expression: `window.__phuketResolve(${id}, ${JSON.stringify(res ?? null)})` });
      } catch (e) {
        await send('Runtime.evaluate', { expression: `window.__phuketReject(${id}, ${JSON.stringify(String(e))})` });
      }
    });

    // Inject faithful window.phuketDesktop bridge backed by real electron/updater.mjs
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        let nextId = 1;
        const wait = new Map();
        const subs = { 'updater:state': new Set(), 'tray:change': new Set(), 'window:maximize': new Set() };
        window.__phuketResolve = (id, v) => { const p = wait.get(id); if (p) { wait.delete(id); p.resolve(v); } };
        window.__phuketReject = (id, e) => { const p = wait.get(id); if (p) { wait.delete(id); p.reject(new Error(e)); } };
        window.__phuketEmit = (ch, v) => { for (const fn of (subs[ch] || [])) fn(v); };
        const rpc = (method, arg) => new Promise((resolve, reject) => {
          const id = nextId++;
          wait.set(id, { resolve, reject });
          window.__phuketRpc(JSON.stringify({ id, method, arg }));
        });
        const sub = (ch, fn) => { subs[ch].add(fn); return () => subs[ch].delete(fn); };
        window.phuketDesktop = {
          isElectron: true,
          platform: 'win32',
          getVersion: () => rpc('getVersion'),
          openExternal: async () => {},
          quit: async () => {},
          minimize: async () => {},
          toggleMaximize: async () => {},
          close: async () => {},
          isMaximized: () => rpc('isMaximized'),
          setTheme: t => rpc('setTheme', t),
          onMaximizeChange: fn => sub('window:maximize', fn),
          onTrayChange: fn => sub('tray:change', fn),
          updater: {
            getState: () => rpc('updater:getState'),
            check: () => rpc('updater:check'),
            download: () => rpc('updater:download'),
            install: () => rpc('updater:install'),
            syncPreferences: prefs => rpc('updater:syncPreferences', prefs),
            onStateChange: fn => sub('updater:state', fn),
          },
        };
      })();`,
    });

    let loadWait = null;
    on('Page.loadEventFired', () => { if (loadWait) { const r = loadWait; loadWait = null; r(); } });
    const waitLoad = () => new Promise(resolve => { loadWait = resolve; });

    await runWorkbenchSuite({
      url,
      tmp: temp,
      shotDir,
      errors,
      native,
      getInstalled: () => installed,
      getAppliedTheme: () => appliedTheme,
      getSyncedPrefs: () => syncedPrefs,
      evaluate: async (fn, ...args) => {
        const res = await send('Runtime.evaluate', {
          expression: `(${fn.toString()})((${dom.toString()})(),...${JSON.stringify(args)})`,
          returnByValue: true,
          awaitPromise: true,
        });
        if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
        return res.result?.value;
      },
      loadURL: async u => {
        const p = waitLoad();
        await send('Page.navigate', { url: u });
        await p;
      },
      reload: async () => {
        const p = waitLoad();
        await send('Page.reload', { ignoreCache: true });
        await p;
      },
      setViewport: async (width, height) => {
        await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      },
      capturePng: async () => {
        const { data } = await send('Page.captureScreenshot', { format: 'png' });
        return Buffer.from(data, 'base64');
      },
    });
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    killOwned(child);
    await once(child, 'close').catch(() => {});
  }
}

async function parent() {
  scan();
  assert(fs.existsSync(path.join(root, 'dist/web/index.html')), 'Build first: npm run build');
  const electron = process.env.PHUKET_AGENT_ELECTRON || createRequire(import.meta.url)('electron');
  const { DatabaseSync } = await import('node:sqlite');
  const temp = fs.mkdtempSync(path.join(root, '.agent-ui-smoke-'));
  let server, mock, db, child, childDone, guard, interrupted = false, hits = 0;
  const pids = new Set();
  const interrupt = () => { interrupted = true; killOwned(child); };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    for (const d of ['home', 'data', 'switch', 'browser', 'tmp', 'roaming', 'local', 'config', 'cache', 'swarm-data', 'legacy-sub']) {
      fs.mkdirSync(path.join(temp, d));
    }
    const fixture = path.join(temp, 'switch', 'phuket-switch.db');
    Object.assign(process.env, {
      PHUKET_AGENT_HOME: path.join(temp, 'data'),
      PHUKET_AGENT_USER_HOME: path.join(temp, 'home'),
      PHUKET_AGENT_SWITCH_DB_PATH: fixture,
      PHUKET_SWITCH_HOME: path.dirname(fixture),
      SWARM_STATE_DIR: path.join(temp, 'swarm-data'),
      PLUGIN_DATA: path.join(temp, 'legacy-sub'),
      PHUKET_HARNESS_DATA: path.join(temp, 'legacy-harness-empty'),
      TEMP: path.join(temp, 'tmp'),
      TMP: path.join(temp, 'tmp'),
      TMPDIR: path.join(temp, 'tmp'),
    });
    delete process.env.ASTRA_API_KEY;
    mock = await listen(createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models' && req.headers.authorization === `Bearer ${testKeys[0]}`) {
        hits++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'alpha-small' }] }));
      } else {
        res.writeHead(404);
        res.end();
      }
    }));
    const records = fixtureFiles(temp, originOf(mock));
    const sqlite = new DatabaseSync(fixture);
    try {
      sqlite.exec('CREATE TABLE providers (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
      const insert = sqlite.prepare('INSERT INTO providers VALUES (?,?)');
      for (const p of records) insert.run(p.id, JSON.stringify(p));
    } finally {
      sqlite.close();
    }
    fs.chmodSync(fixture, 0o444);
    const digest = hash(fixture);
    const mtime = fs.statSync(fixture, { bigint: true }).mtimeNs;

    const { AgentDb } = await import('../dist/server/db.js');
    const { createApp } = await import('../dist/server/app.js');
    db = new AgentDb();
    server = await listen(createServer(createApp(db)));
    const url = originOf(server);

    for (const route of ['/', '/models', '/deploy', '/usage', '/settings']) {
      const res = await fetch(url + route);
      assert(res.ok && res.headers.get('content-type')?.startsWith('text/html'), `Static route failed: ${route}`);
      assert((await res.text()).includes('id="root"'));
    }

    const useBrowserOnly = process.env.PHUKET_AGENT_SMOKE_BROWSER === '1';
    let ranElectron = false;

    if (!useBrowserOnly) {
      const env = {
        ...process.env,
        AGENT_SMOKE_ORIGIN: url,
        AGENT_SMOKE_ROOT: temp,
        HOME: path.join(temp, 'home'),
        USERPROFILE: path.join(temp, 'home'),
        APPDATA: path.join(temp, 'roaming'),
        LOCALAPPDATA: path.join(temp, 'local'),
        XDG_CONFIG_HOME: path.join(temp, 'config'),
        XDG_CACHE_HOME: path.join(temp, 'cache'),
      };
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.NODE_OPTIONS;
      delete env.ELECTRON_ENABLE_LOGGING;
      if (interrupted) throw new Error('Smoke cancelled');
      const args = [
        `--user-data-dir=${path.join(temp, 'browser')}`,
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-gpu',
        ...(process.platform === 'linux' ? ['--ozone-platform=headless', ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])] : []),
        file,
        '--agent-ui-window',
      ];
      child = spawn(electron, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true, detached: process.platform !== 'win32' });
      childDone = once(child, 'close');
      child.stdout.pipe(process.stdout);
      child.stderr.pipe(process.stderr);
      child.on('message', m => {
        for (const pid of m?.ownedPids || []) if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
      });
      guard = setTimeout(() => killOwned(child), 120000);
      const [exit, signal] = await childDone;
      clearTimeout(guard);
      const trace = path.join(temp, 'steps.txt');
      if (exit === 0 && !interrupted) {
        ranElectron = true;
        assert(pids.has(child.pid), 'Missing Electron process inventory');
        for (const pid of pids) {
          for (let i = 0; i < 40 && existsPid(pid); i++) await delay(50);
          assert(!existsPid(pid), `Electron process still alive: ${pid}`);
        }
      } else if (!fs.existsSync(trace) && (exit === 2147483651 || exit === -2147483645) && findHeadlessBrowser()) {
        console.log('INFO Electron USER32 init blocked in restricted desktop sandbox (0x80000003); falling back to headless Chromium CDP runner');
        await runWithHeadlessBrowser({ url, temp, shotDir: process.env.PHUKET_SCREENSHOT_DIR || '' });
      } else {
        console.error(fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8') : 'Electron did not evaluate the smoke module');
        assert(!interrupted && exit === 0, `Electron smoke exited ${exit ?? signal}`);
      }
    } else {
      await runWithHeadlessBrowser({ url, temp, shotDir: process.env.PHUKET_SCREENSHOT_DIR || '' });
    }

    assert.equal(hits, 1, 'Expected exactly one authenticated loopback models test');
    assert.equal(hash(fixture), digest);
    assert.equal(fs.statSync(fixture, { bigint: true }).mtimeNs, mtime);
    assert.deepEqual(fs.readdirSync(path.dirname(fixture)), ['phuket-switch.db']);
    console.log(`PASS read-only fixture integrity and ${ranElectron ? 'Electron' : 'Chromium CDP'} process exit`);
  } finally {
    clearTimeout(guard);
    killOwned(child);
    try {
      if (childDone) await childDone.catch(() => {});
      await Promise.all([stop(server), stop(mock)]);
      db?.close();
    } finally {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      assert(!fs.existsSync(temp));
      console.log('PASS temporary homes, browser profile and backend listeners removed');
    }
  }
}

async function windowRunner() {
  const { app, BrowserWindow, ipcMain } = await import('electron');
  const url = process.env.AGENT_SMOKE_ORIGIN;
  const tmp = process.env.AGENT_SMOKE_ROOT;
  const shotDir = process.env.PHUKET_SCREENSHOT_DIR || '';
  assert.equal(new URL(url).hostname, '127.0.0.1');
  assert.equal(path.dirname(tmp), root);
  app.disableHardwareAcceleration();
  app.setPath('userData', path.join(tmp, 'browser'));
  app.setPath('temp', path.join(tmp, 'tmp'));
  app.setPath('logs', path.join(tmp, 'browser', 'logs'));
  app.setPath('crashDumps', path.join(tmp, 'browser', 'crashes'));
  const trace = s => fs.appendFileSync(path.join(tmp, 'steps.txt'), s + '\n');
  trace('native paths set');
  await app.whenReady();
  trace('ready');

  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    useContentSize: true,
    enableLargerThanScreen: true,
    show: false,
    frame: false,
    webPreferences: {
      preload: path.join(root, 'electron/preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  const wc = win.webContents;
  const errors = [];
  const owned = new Set([process.pid]);
  let installed = false;
  let appliedTheme = '';
  const own = () => { for (const p of app.getAppMetrics()) owned.add(p.pid); };
  const capture = setInterval(own, 250);
  const release = { version: '2.1.0' };
  const native = new EventEmitter();
  native.checkForUpdates = async () => { native.emit('update-available', release); };
  native.downloadUpdate = async () => { native.emit('download-progress', { percent: 48 }); };
  native.quitAndInstall = (silent, relaunch) => { assert(silent && relaunch); installed = true; };

  const { createUpdater } = await import('../electron/updater.mjs');
  const updater = createUpdater({
    app: { isPackaged: true },
    platform: 'win32',
    portable: false,
    nativeUpdater: native,
    currentVersion: manifest.version,
    owner: 'fixture',
    repo: 'agent',
    notify: (channel, value) => wc.send(channel, value),
    prepareQuit: async () => {},
  });
  let syncedPrefs;
  ipcMain.handle('app:getVersion', () => manifest.version);
  ipcMain.handle('window:setTheme', (_event, t) => { appliedTheme = t; });
  ipcMain.handle('window:isMaximized', () => false);
  ipcMain.handle('updater:getState', () => updater.getState());
  ipcMain.handle('updater:check', () => updater.check());
  ipcMain.handle('updater:syncPreferences', (_event, prefs) => { syncedPrefs = prefs; updater.syncPreferences(prefs); });
  ipcMain.handle('updater:download', () => updater.download());
  ipcMain.handle('updater:install', () => updater.install());

  wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (d, cb) => {
    const outside = new URL(d.url).origin !== url;
    if (outside) errors.push('Unexpected non-fixture request: ' + d.url);
    cb({ cancel: outside });
  });
  wc.on('render-process-gone', (_e, d) => errors.push('Renderer exited: ' + d.reason));
  wc.on('preload-error', (_e, _p, e) => errors.push(e.message));
  wc.on('did-fail-load', (_e, c, desc) => { if (c !== -3) errors.push('Load failure: ' + desc); });

  await wc.loadURL('about:blank');
  wc.debugger.attach('1.3');
  wc.debugger.on('message', (_e, method, p) => {
    if (method === 'Runtime.exceptionThrown') errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
    if (method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(p.type)) errors.push(p.args.map(x => x.value ?? x.description).join(' '));
    if (method === 'Log.entryAdded' && p.entry.level === 'error') errors.push(p.entry.text);
  });
  await wc.debugger.sendCommand('Runtime.enable');
  await wc.debugger.sendCommand('Log.enable');

  let code = 1;
  try {
    await runWorkbenchSuite({
      url,
      tmp,
      shotDir,
      errors,
      native,
      getInstalled: () => installed,
      getAppliedTheme: () => appliedTheme,
      getSyncedPrefs: () => syncedPrefs,
      evaluate: (fn, ...args) => wc.executeJavaScript(`(${fn.toString()})((${dom.toString()})(),...${JSON.stringify(args)})`, true),
      loadURL: u => wc.loadURL(u),
      reload: async () => { const loaded = once(wc, 'did-finish-load'); wc.reload(); await loaded; },
      setViewport: async (width, height) => {
        if (width <= 700) {
          await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
          win.setSize(width, height);
        } else {
          await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        }
      },
      capturePng: async () => (await wc.capturePage()).toPNG(),
    });
    code = 0;
  } catch (e) {
    console.error(e);
  } finally {
    clearInterval(capture);
    own();
    if (process.send) await new Promise(resolve => process.send({ ownedPids: [...owned] }, resolve));
    wc.debugger.detach();
    win.destroy();
    app.exit(code);
  }
}

if (process.versions.electron) {
  fs.appendFileSync(path.join(process.env.AGENT_SMOKE_ROOT, 'steps.txt'), `Electron ${process.versions.electron} entry\n`);
  void windowRunner().catch(async e => {
    fs.appendFileSync(path.join(process.env.AGENT_SMOKE_ROOT, 'steps.txt'), String(e.stack) + '\n');
    console.error(e);
    (await import('electron')).app.exit(1);
  });
} else {
  await parent();
}
