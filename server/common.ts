import { existsSync, realpathSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseSwarmBase } from '../shared/swarmEndpoint.js';

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
export const bad = (message: string) => new ApiError(400, 'INVALID_REQUEST', message);
export const missing = (resource: string) => new ApiError(404, 'NOT_FOUND', `${resource} not found.`);
export const conflict = (message: string) => new ApiError(409, 'CONFLICT', message);
export const now = () => new Date().toISOString();
export const elapsed = (start: number) => Math.max(0, Math.round(performance.now() - start));
export function getUserHome() {
  const override = process.env.PHUKET_AGENT_USER_HOME;
  if (override !== undefined && !override.trim()) throw conflict('The isolated home directory is empty.');
  return path.resolve(override ?? os.homedir());
}

// Resolve the nearest existing ancestor too: the eventual file may be below a directory junction.
export function storagePath(file: string) {
  const resolved = path.resolve(file);
  let ancestor = resolved;
  while (!existsSync(ancestor) && ancestor !== path.dirname(ancestor)) ancestor = path.dirname(ancestor);
  return path.join(realpathSync.native(ancestor), path.relative(ancestor, resolved));
}
export function assertNotCcSwitch(file: string) {
  const forbidden = /(?:^|[\\/])\.cc-switch(?:[\\/]|$)/i;
  if (forbidden.test(path.resolve(file)) || forbidden.test(storagePath(file))) throw conflict('Protected storage path.');
}
export function getDataDir() {
  const dir = path.resolve(process.env.PHUKET_AGENT_HOME || path.join(getUserHome(), '.phuket-agent'));
  assertNotCcSwitch(dir);
  return dir;
}
export const stripV1 = (url: string) => url.replace(/\/+$/, '').replace(/\/v1$/i, '');
export const normalizeV1Base = (url: string) => `${stripV1(url)}/v1`;
export const httpBase = (value: string) => parseSwarmBase(value) !== null;
export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
export const own = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {};
export function pick<T extends object>(value: unknown, fields: readonly (keyof T)[]): Partial<T> {
  const record = own(value);
  return Object.fromEntries(fields.filter(key => Object.hasOwn(record, key)).map(key => [key, record[key as string]])) as Partial<T>;
}
export const asNumber = (value: unknown): number | null => (typeof value === 'number' || typeof value === 'string' && value.trim() !== '') && Number.isFinite(Number(value)) ? Number(value) : null;
export const cacheHitRatePct = (cached: number, input: number) => input > 0 ? Math.round(1000 * Math.max(0, Math.min(cached, input)) / input) / 10 : 0;
export const secretField = (name: string) => /key|token|authorization|password|passwd|secret|credential|cookie/i.test(name);
export const redactRecognizable = (text: string) => text
  .replace(/rt_[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{12,}|\bsk-[A-Za-z0-9_-]+|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\bBearer\s+[^\s,"'\\]+/gi, '[REDACTED]')
  .replace(/\b(?:gh[pousr]_\w{12,}|github_pat_\w{12,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{8,})/gi, '[REDACTED]');

const localHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
export function loopbackRequest(req: IncomingMessage) {
  if (!localHost.test(req.headers.host ?? '') || req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  const url = URL.parse(origin);
  return !!url && /^https?:$/.test(url.protocol) && localHost.test(url.host) && url.origin === origin;
}
