import path from 'node:path';
import cors from 'cors';
import express from 'express';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { APP_VERSION } from '../shared/constants.js';
import type { HealthStatus } from '../shared/types.js';
import { ApiError, bad, loopbackRequest, missing } from './common.js';
import type { AgentDb } from './db.js';
import { deleteBoard, getSwarmBoard, killBoardMember, listSwarmBoards, postBoardMessage, readBoardScreenshot } from './swarmBoard.js';
import { applySwarm, cleanupLegacy, getSwarmStatus, previewSwarm, refreshSwarmModels, removeSwarm, saveSwarmConfig, testSwarm } from './swarmManager.js';
import { getSwarmUsage } from './swarmUsage.js';
import { detectLocalSwitch } from './switchBridge.js';
import { deleteSwarmBoardQuery, settings, swarmBoardQuery } from './validation.js';

export function createApp(db: AgentDb) {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (!loopbackRequest(req)) return next(new ApiError(403, 'LOOPBACK_ONLY', 'Only local requests are accepted.'));
    res.set('X-Content-Type-Options', 'nosniff');
    res.set(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
    );
    next();
  });
  app.use('/api', (req, _res, next) => {
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']) &&
      !req.is('application/json')
    ) {
      return next(new ApiError(415, 'JSON_REQUIRED', 'Expected application/json.'));
    }
    if (Object.keys(req.query).length && !['/swarm/board', '/swarm/board/screenshot'].includes(req.path)) {
      return next(bad('This route does not accept query parameters.'));
    }
    next();
  });
  app.use(
    '/api',
    cors({ origin: true, methods: ['GET', 'PUT', 'PATCH', 'POST', 'DELETE'], allowedHeaders: ['Content-Type'] }),
    express.json({ limit: '2mb' }),
    (_req, res, next) => {
      res.set('Cache-Control', 'no-store');
      next();
    },
  );

  app.get('/api/health', (_req, res) =>
    res.json({ ok: true, app: 'phuket-agent', apiVersion: 2, version: APP_VERSION } satisfies HealthStatus),
  );
  app.get('/api/switch/status', (_req, res) => res.json(detectLocalSwitch()));
  app.get('/api/settings', (_req, res) => res.json(db.get('settings')));
  const updateSettings: RequestHandler = (req, res) => {
    const next = { ...db.get('settings'), ...settings.parse(req.body) };
    db.set('settings', next);
    res.json(next);
  };
  app.put('/api/settings', updateSettings);
  app.patch('/api/settings', updateSettings);

  app.get('/api/swarm', (_req, res) => res.json(getSwarmStatus(db)));
  app.put('/api/swarm', (req, res) => res.json(saveSwarmConfig(db, req.body)));
  app.post('/api/swarm/preview-diff', (req, res) => res.json(previewSwarm(db, req.body)));
  app.post('/api/swarm/apply', (req, res) => res.json(applySwarm(db, req.body)));
  app.post('/api/swarm/remove', (req, res) => res.json(removeSwarm(db, req.body)));
  app.post('/api/swarm/cleanup-legacy', (req, res) => res.json(cleanupLegacy(db, req.body)));
  app.post('/api/swarm/refresh-models', async (req, res) => res.json(await refreshSwarmModels(db, req.body)));
  app.post('/api/swarm/test', async (req, res) => res.json(await testSwarm(db, req.body)));

  app.get('/api/swarm/boards', (_req, res) => res.json(listSwarmBoards(db)));
  app.get('/api/swarm/board', (req, res) => {
    const { swarmId, channel } = swarmBoardQuery.parse(req.query);
    res.json(getSwarmBoard(db, swarmId, channel));
  });
  app.get('/api/swarm/board/screenshot', (req, res) => {
    const { contentType, data } = readBoardScreenshot(req.query);
    res.set('Content-Type', contentType);
    res.send(data);
  });
  app.post('/api/swarm/board/post', async (req, res) => res.json(await postBoardMessage(db, req.body)));
  app.post('/api/swarm/board/kill', async (req, res) => res.json(await killBoardMember(db, req.body)));
  app.delete('/api/swarm/board', async (req, res) => {
    const fromQuery = Object.keys(req.query).length ? deleteSwarmBoardQuery.parse(req.query) : null;
    const fromBody = req.body !== undefined && Object.keys(req.body ?? {}).length ? deleteSwarmBoardQuery.parse(req.body) : null;
    if (fromQuery && fromBody) throw bad('Specify swarmId in either the query or the body.');
    const target = fromQuery ?? fromBody;
    if (!target) throw bad('Missing required swarmId.');
    await deleteBoard(db, target.swarmId);
    res.sendStatus(204);
  });
  app.get('/api/swarm/usage', async (_req, res) => res.json(await getSwarmUsage(db)));

  app.use('/api', (_req, _res, next) => next(missing('Route')));
  // A desktop launch can reuse the dev backend; both serve the built UI, never the source tree.
  const webRoot = path.resolve(import.meta.dirname, import.meta.filename.endsWith('.ts') ? '../dist/web' : '../web');
  app.use(express.static(webRoot, { dotfiles: 'deny' }));
  app.use((_req, _res, next) => next(missing('Resource')));
  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    const error =
      err instanceof ApiError
        ? err
        : err.type === 'entity.parse.failed'
          ? bad('Invalid JSON.')
          : err.type === 'entity.too.large'
            ? new ApiError(413, 'TOO_LARGE', 'Request too large.')
            : new ApiError(500, 'INTERNAL_ERROR', 'Request failed.');
    res.status(error.status).json({ error: { code: error.code, message: error.message } });
  };
  app.use(onError);
  return app;
}
