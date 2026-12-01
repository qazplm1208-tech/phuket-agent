import { useState, type ReactNode } from 'react';
import { FileDiff, FileText, PackageMinus, PackagePlus } from 'lucide-react';
import type { ConfigDiffFile, HarnessClientState, SubagentHarnessId, SubagentHarnessState } from '../../../shared/types';
import { clients, safe } from '../lib/display';
import { Badge, Btn, Empty, Field, Modal, Notice, Section } from './ui';

export type Client = SubagentHarnessState | HarnessClientState;
export interface ClientPanelProps { items: Client[]; targets: SubagentHarnessId[]; select: (ids: SubagentHarnessId[]) => void; busy: boolean; diff: () => void; deploy: () => void; remove: (rules: boolean) => void; children?: ReactNode }
export function ClientPanel({ items, targets, select, busy, diff, deploy, remove, children }: ClientPanelProps) {
  const [snippet, setSnippet] = useState<Client | null>(null), [confirm, setConfirm] = useState(false), [rules, setRules] = useState(true);
  return <Section title="客户端部署" sub="只修改勾选的目标。部署前可逐文件核对差异。" action={<Badge>{targets.length} / {items.length}</Badge>}>
    <div className="client-list">{items.map(c => <div className="client-row" key={c.id}><label><input type="checkbox" checked={targets.includes(c.id)} disabled={busy} onChange={e => select(e.target.checked ? [...targets, c.id] : targets.filter(id => id !== c.id))}/><span><b>{clients[c.id]}</b><small className="path">{c.mcpPath}</small></span></label><div className="row"><Badge tone={c.installed ? 'good' : ''}>{c.installed ? '已部署' : c.detected ? '已检测' : '未检测'}</Badge><button className="iconbtn" title="配置与规则预览" aria-label={`${clients[c.id]} 配置与规则预览`} onClick={() => setSnippet(c)}><FileText size={16}/></button></div></div>)}</div>
    {children}<div className="actions"><Btn icon={PackageMinus} tone="ghost" disabled={busy || !items.some(c => targets.includes(c.id) && (c.installed || c.rulesInstalled))} onClick={() => { setRules(true); setConfirm(true); }}>卸载</Btn><span className="spacer"/><Btn icon={FileDiff} disabled={busy || !targets.length} onClick={diff}>预览差异</Btn><Btn icon={PackagePlus} tone="primary" disabled={busy || !targets.length} onClick={deploy}>部署到客户端</Btn></div>
    {snippet && <Modal title={`${clients[snippet.id]} · 配置与规则预览`} close={() => setSnippet(null)}><div className="stack"><h3>MCP 配置</h3><code className="path">{snippet.mcpPath}</code><pre>{safe(snippet.snippet)}</pre><h3>规则 / Skill</h3><code className="path">{snippet.rulesPath}</code><pre>{safe(snippet.rulesSnippet) || '此目标未提供规则预览。'}</pre>{snippet.notes.map((n,i) => <small key={i}>{safe(n)}</small>)}</div></Modal>}
    {confirm && <Modal title="卸载所选目标？" close={() => setConfirm(false)} footer={<><Btn onClick={() => setConfirm(false)}>取消</Btn><Btn tone="danger" onClick={() => { setConfirm(false); remove(rules); }}>确认卸载</Btn></>}><p>{targets.map(t => clients[t]).join('、')}</p><label className="check"><input type="checkbox" checked={rules} onChange={e => setRules(e.target.checked)}/>同时移除托管规则</label></Modal>}
  </Section>;
}
export function DiffModal({ files, warnings, close, apply, busy, error }: { files: ConfigDiffFile[]; warnings: string[]; close: () => void; apply?: () => void; busy: boolean; error: string }) {
  const [idx, setIdx] = useState(0); const f = files[idx];
  return <Modal title="部署差异" eyebrow={`${files.filter(f => f.before !== f.after).length} 个文件变更 · 脱敏预览`} close={close} busy={busy} className="diff-modal" footer={<><Btn onClick={close} disabled={busy}>关闭预览</Btn>{apply && <Btn tone="primary" icon={PackagePlus} disabled={busy} onClick={apply}>{busy ? '部署中…' : '确认部署'}</Btn>}</>}>
    {error && <Notice error>{error}</Notice>}{warnings.map(w => <div className="diff-warning" key={w}>{safe(w)}</div>)}{f ? <><Field label="文件"><select value={idx} onChange={e => setIdx(+e.target.value)}>{files.map((f, i) => <option key={f.path} value={i}>{f.before === f.after ? '=' : f.before === null ? '+' : '~'} {f.path}</option>)}</select></Field><div className="comparison">{(['before','after'] as const).map(side => <section key={side}><h3>{side === 'before' ? '当前内容' : '部署后'}</h3><pre>{f[side] == null ? '（无文件）' : safe(f[side])}</pre></section>)}</div></> : <Empty>没有文件变更</Empty>}
  </Modal>;
}
