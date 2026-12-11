import type { SwarmProtocol } from './types.js';

export function parseSwarmBase(value: string) {
  if (/[\s\\?#\x00-\x1f\x7f]/.test(value)) return null;
  const parts = /^(https?):\/\/([^/@]+)(\/.*)?$/i.exec(value);
  if (!parts) return null;
  try {
    const url = new URL(value);
    return { origin: url.origin, authority: `${url.protocol}//${parts[2]}`, path: parts[3] ?? '' };
  } catch {
    return null;
  }
}

export function swarmApiRoot(base: NonNullable<ReturnType<typeof parseSwarmBase>>, protocol: SwarmProtocol) {
  const path = base.path.replace(/\/+$/, '');
  if (protocol === 'gemini-native') {
    const prefix = path.replace(/\/models(?:\/[^/]+)?$/i, '');
    return base.authority + prefix + (/\/v\d+(?:alpha\d*|beta\d*)?$/i.test(prefix) ? '' : '/v1beta');
  }
  const prefix = path.replace(/\/(?:responses|chat\/completions|messages)$/i, '');
  return base.authority + prefix + (/\/v\d+(?:alpha\d*|beta\d*)?$/i.test(prefix) ? '' : '/v1');
}
