import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiContract } from '../../../shared/types';

type Route = keyof ApiContract;
export async function api<K extends Route>(route: K, input: ApiContract[K]['input'], signal?: AbortSignal): Promise<ApiContract[K]['response']> {
  const [method, pathname] = route.split(' ');
  const read = method === 'GET' || method === 'DELETE';
  const params = new URLSearchParams();
  if (read && input) for (const [k, v] of Object.entries(input)) if (v !== undefined) params.set(k, String(v));
  const res = await fetch(pathname + (params.size ? `?${params}` : ''), { method, signal, cache: 'no-store', credentials: 'same-origin',
    ...(!read && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }) });
  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    throw new Error(detail?.error?.message || `本机服务返回 ${res.status}`);
  }
  return res.status === 204 ? undefined : res.json();
}
export const message = (e: unknown) => e instanceof Error ? e.message : '请求未完成，请重试。';

/** Old details must never appear under a new conversation/category heading. */
export function useLoad<T>(key: string | null, load: (s: AbortSignal) => Promise<T>, pollMs = 0) {
  const loader = useRef(load), generation = useRef(0); loader.current = load;
  const [state, set] = useState<{ key: string | null; data?: T; error?: string; loading: boolean }>({ key: null, loading: true });
  const [revision, revise] = useState(0);
  const reload = useCallback(() => revise(n => n + 1), []);
  useEffect(() => {
    if (key === null) return;
    const c = new AbortController(), mine = ++generation.current;
    const current = () => !c.signal.aborted && mine === generation.current;
    set(old => ({ key, data: old.key === key ? old.data : undefined, loading: true }));
    loader.current(c.signal).then(data => { if (current()) set({ key, data, loading: false }); }, e => {
      if (current()) set(old => ({ ...old, error: message(e), loading: false }));
    });
    return () => c.abort();
  }, [key, revision]);
  useEffect(() => {
    if (!key || !pollMs || state.loading) return;
    const timer = window.setInterval(() => { if (!document.hidden) reload(); }, pollMs);
    return () => clearInterval(timer);
  }, [key, pollMs, reload, state.loading]);
  const accept = useCallback((data: T) => { generation.current++; set({ key, data, loading: false }); }, [key]);
  return { ...(state.key === key ? state : { data: undefined, error: undefined, loading: true }), reload, accept };
}

export function useAction() {
  const [busy, setBusy] = useState(''), [error, setError] = useState('');
  const lock = useRef(false);
  async function run(label: string, fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(label); setError('');
    try { await fn(); } catch (e) { setError(message(e)); } finally { lock.current = false; setBusy(''); }
  }
  return { busy, error, run, clearError: () => setError('') };
}
