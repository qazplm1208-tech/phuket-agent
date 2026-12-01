import { useEffect, useId, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { AlertCircle, Check, CircleDashed, LoaderCircle, RefreshCw, X, type LucideIcon } from 'lucide-react';

export function Btn({ icon: Icon, tone = '', className = '', children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { icon?: LucideIcon; tone?: '' | 'primary' | 'ghost' | 'danger' }) {
  return <button type="button" className={`btn ${tone} ${className}`} {...props}>{Icon && <Icon size={15} aria-hidden/>}{children}</button>;
}
export function IconBtn({ icon: Icon, label, className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: LucideIcon; label: string }) {
  return <button type="button" className={`iconbtn ${className}`} title={label} aria-label={label} {...props}><Icon size={16} aria-hidden/></button>;
}
export function Badge({ children, tone = '', dot = false, id }: { children: ReactNode; tone?: '' | 'good' | 'amber' | 'bad'; dot?: boolean; id?: string }) {
  return <span id={id} className={`badge ${tone}`}>{dot && <i className="dot"/>}{children}</span>;
}
export function PageHead({ title, detail, icon: Icon, action, preview }: { title: string; detail: string; icon: LucideIcon; action?: ReactNode; preview?: boolean }) {
  return <header className="page-head"><div className="row"><span className="page-symbol"><Icon size={23}/></span><div><div className="row"><h1>{title}</h1>{preview && <Badge tone="amber">预览版</Badge>}</div><div className="page-detail">{detail}</div></div></div>{action}</header>;
}
export function Section({ title, sub, action, children, id }: { title: string; sub?: string; action?: ReactNode; children: ReactNode; id?: string }) {
  return <section className="section" aria-label={title} id={id}><header className="section-head"><div><h2>{title}</h2>{sub && <p>{sub}</p>}</div>{action}</header>{children}</section>;
}
export function Field({ label, hint, children, wide }: { label: string; hint?: string; children: ReactNode; wide?: boolean }) {
  return <label className={'field' + (wide ? ' wide' : '')}><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}
export function Toggle({ label, checked, change, hint, disabled, name }: { label: string; checked: boolean; change: (b: boolean) => void; hint?: string; disabled?: boolean; name?: string }) {
  return <label className="toggle-row"><span><b>{label}</b>{hint && <small>{hint}</small>}</span><input type="checkbox" role="switch" aria-label={label} name={name} checked={checked} onChange={e => change(e.target.checked)} disabled={disabled}/><span className="track" aria-hidden><i/></span></label>;
}
export function Tabs<K extends string>({ label, items, value, change, segments, panelId }: { label: string; items: readonly (readonly [K, string])[]; value: K; change: (v: K) => void; segments?: boolean; panelId?: string }) {
  return <div role="tablist" aria-label={label} className={segments ? 'segments' : 'tabs'}>{items.map(([k, text], i) => <button type="button" role="tab" key={k} id={panelId && `${panelId}-${k}`} aria-controls={panelId} aria-selected={k === value} tabIndex={k === value ? 0 : -1} onClick={() => change(k)} onKeyDown={e => {
    const n = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : null;
    if (n !== null) { e.preventDefault(); const idx = (n + items.length) % items.length; change(items[idx][0]); (e.currentTarget.parentElement?.children[idx] as HTMLElement)?.focus(); }
  }}>{text}</button>)}</div>;
}
export function Notice({ children, error, retry }: { children: ReactNode; error?: boolean; retry?: () => void }) {
  return <div className={'notice' + (error ? ' error' : '')} role={error ? 'alert' : 'status'}><AlertCircle size={15}/><span>{children}</span>{retry && <IconBtn label="重试" icon={RefreshCw} onClick={retry}/>}</div>;
}
export function Empty({ children, icon: Icon = CircleDashed }: { children: ReactNode; icon?: LucideIcon }) { return <div className="empty"><Icon size={20}/><span>{children}</span></div>; }
export function Loading() { return <div className="empty" role="status"><LoaderCircle className="spin" size={19}/>正在读取本机数据…</div>; }
export function Modal({ title, eyebrow, close, children, footer, className = '', busy = false, focusTitle = false }: { title: string; eyebrow?: string; close: () => void; children: ReactNode; footer?: ReactNode; className?: string; busy?: boolean; focusTitle?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null), titleId = useId();
  useEffect(() => { const el = ref.current!; el.showModal(); return () => el.close(); }, []);
  return <dialog ref={ref} aria-labelledby={titleId} className={`modal ${className}`} onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <header className="modal-head"><div>{eyebrow && <small>{eyebrow}</small>}<h2 id={titleId} tabIndex={focusTitle ? -1 : undefined} autoFocus={focusTitle}>{title}</h2></div><IconBtn icon={X} label="关闭" disabled={busy} onClick={close}/></header>
    <div className="modal-body">{children}</div>{footer && <footer className="modal-foot">{footer}</footer>}</dialog>;
}
export function Toast({ text, clear }: { text: string; clear: () => void }) { return text ? <div className="toast" role="status"><Check size={16}/>{text}<IconBtn icon={X} label="关闭提示" onClick={clear}/></div> : null; }
