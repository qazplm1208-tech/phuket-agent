import path from 'node:path';
import cors from 'cors';
import express from 'express';
import type { ErrorRequestHandler } from 'express';
import { APP_VERSION } from '../shared/constants.js';
import type { HealthStatus } from '../shared/types.js';
import type { RequestHandler } from 'express';
import { settings, harnessBusQuery, harnessWorklogQuery } from './validation.js';
import { applySubagent, getSubagentStatus, previewSubagent, removeSubagent, saveSubagentConfig, testSubagent } from './subagentManager.js';
import { getSubagentUsage } from './subagentUsage.js';
import { applyHarness, clearHarnessBus, getHarnessBus, getHarnessStatus, getHarnessWorklogs, previewHarness, removeHarness, saveHarnessConfig, testHarness } from './harnessManager.js';
import { ApiError, bad, loopbackRequest, missing } from './common.js';
import type { AgentDb } from './db.js';
import { detectLocalSwitch } from './switchBridge.js';

export function createApp(db: AgentDb) {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (!loopbackRequest(req)) return next(new ApiError(403, 'LOOPBACK_ONLY', 'Only local requests are accepted.'));
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
    next();
  });
  app.use('/api', (req, _res, next) => {
    if (!['GET','HEAD','OPTIONS'].includes(req.method) && (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']) && !req.is('application/json')) return next(new ApiError(415, 'JSON_REQUIRED', 'Expected application/json.'));
    if (Object.keys(req.query).length && !['/harness/bus','/harness/worklogs'].includes(req.path)) return next(bad('This route does not accept query parameters.'));
    next();
  });
  app.use('/api', cors({ origin: true, methods: ['GET', 'PUT', 'PATCH', 'POST', 'DELETE'], allowedHeaders: ['Content-Type'] }), express.json({ limit: '2mb' }), (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.get('/api/health', (_req, res) => res.json({ ok: true, app: 'phuket-agent', apiVersion: 1, version: APP_VERSION } satisfies HealthStatus));
  app.get('/api/switch/status', (_req, res) => res.json(detectLocalSwitch()));
  app.get('/api/settings', (_req, res) => res.json(db.get('settings')));
  const updateSettings: RequestHandler = (req, res) => {
    const next = { ...db.get('settings'), ...settings.parse(req.body) };
    db.set('settings', next); res.json(next);
  };
  app.put('/api/settings', updateSettings);
  app.patch('/api/settings', updateSettings);
  app.get('/api/subagent', (_req,res) => res.json(getSubagentStatus(db)));
  app.put('/api/subagent', (req,res) => res.json(saveSubagentConfig(db, req.body)));
  app.get('/api/subagent/usage', async (_req,res) => res.json(await getSubagentUsage(db)));
  app.post('/api/subagent/preview-diff', (req,res) => res.json(previewSubagent(db, req.body)));
  app.post('/api/subagent/apply', (req,res) => res.json(applySubagent(db, req.body)));
  app.post('/api/subagent/remove', (req,res) => res.json(removeSubagent(db, req.body)));
  app.post('/api/subagent/test', async (req,res) => res.json(await testSubagent(db, req.body)));
  app.get('/api/harness', (_req,res) => res.json(getHarnessStatus(db)));
  app.put('/api/harness', (req,res) => res.json(saveHarnessConfig(db, req.body)));
  app.post('/api/harness/preview-diff', (req,res) => res.json(previewHarness(db, req.body)));
  app.post('/api/harness/apply', (req,res) => res.json(applyHarness(db, req.body)));
  app.post('/api/harness/remove', (req,res) => res.json(removeHarness(db, req.body)));
  app.post('/api/harness/test', async (req,res) => res.json(await testHarness(db, req.body)));
  app.get('/api/harness/worklogs', (req,res) => res.json(getHarnessWorklogs(db, harnessWorklogQuery.parse(req.query))));
  app.get('/api/harness/bus', (req,res) => {
    const {teamId, category} = harnessBusQuery.parse(req.query); res.json(getHarnessBus(db, teamId, category));
  });
  app.delete('/api/harness/bus', async (req,res) => {
    const {teamId, category} = harnessBusQuery.parse(req.query);
    const body = req.body === undefined ? {} : harnessBusQuery.parse(req.body);
    if (Object.keys(req.query).length && Object.keys(body).length) throw bad('Specify the bus scope in either the query or the body.');
    await clearHarnessBus(db, teamId ?? body.teamId, category ?? body.category); res.sendStatus(204);
  });
  app.use('/api', (_req, _res, next) => next(missing('Route')));
  // A desktop launch can reuse the dev backend; both serve the built UI, never the source tree.
  const webRoot = path.resolve(import.meta.dirname, import.meta.filename.endsWith('.ts') ? '../dist/web' : '../web');
  app.use(express.static(webRoot, { dotfiles: 'deny' }));
  app.use((_req, _res, next) => next(missing('Resource')));
  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    const error = err instanceof ApiError ? err : err.type === 'entity.parse.failed' ? bad('Invalid JSON.')
      : err.type === 'entity.too.large' ? new ApiError(413, 'TOO_LARGE', 'Request too large.') : new ApiError(500, 'INTERNAL_ERROR', 'Request failed.');
    res.status(error.status).json({ error: { code: error.code, message: error.message } });
  };
  app.use(onError);
  return app;
}
