import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { createApp } from '../app.js';
import { AgentDb } from '../db.js';
import { isolate } from './fixtures.js';

type Api = (method: string, route: string, body?: unknown, status?: number) => Promise<any>;
export function backendTest(name: string, run: (fixture: { api: Api; db: AgentDb; home: string; root: string }, t: TestContext) => Promise<void>) {
  test(name, async t => {
    const home = isolate(t), db = new AgentDb(), server = createApp(db).listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
      const api: Api = async (method, route, body, status = 200) => {
        const res = await fetch(base + route, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
        const data = res.status === 204 ? await res.text() : await res.json() as any;
        assert.equal(res.status, status, `${method} ${route}: ${data?.error?.message ?? ''}`); return data;
      };
      await run({ home, root: home, db, api }, t);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); db.close(); }
  });
}
