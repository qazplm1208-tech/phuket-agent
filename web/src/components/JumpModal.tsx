import { useState } from 'react';
import { CornerDownLeft, Search } from 'lucide-react';
import { navigate, pages } from '../lib/display';
import { Empty, Modal } from './ui';
export function JumpModal({ close }: { close: () => void }) {
  const [query, setQuery] = useState(''), [idx, setIdx] = useState(0);
  const results = pages.filter(p => `${p.name} ${p.path} ${p.detail}`.toLowerCase().includes(query.trim().toLowerCase()));
  const go = (i: number) => { if (results[i]) { navigate(results[i].path); close(); } };
  return <Modal title="快速跳转" close={close} className="palette"><label className="searchbox"><Search size={17}/><input autoFocus aria-label="搜索页面" placeholder="搜索页面或模块…" value={query} onChange={e => { setQuery(e.target.value); setIdx(0); }} onKeyDown={e => {
    if (e.nativeEvent.isComposing || !results.length) return;
    if (e.key === 'Enter') { e.preventDefault(); go(idx); } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setIdx((idx + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length); }
  }}/></label><div className="jump-list">{results.map((p, i) => <button key={p.path} className={idx === i ? 'active' : ''} onFocus={() => setIdx(i)} onClick={() => go(i)}><p.icon size={17}/><b>{p.name}</b><small>{p.detail}</small><CornerDownLeft size={13}/></button>)}{!results.length && <Empty>没有匹配的页面</Empty>}</div></Modal>;
}
