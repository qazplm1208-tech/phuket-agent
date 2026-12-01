import { isRecord, bad } from './common.js';

// Strict, dependency-free DTO readers. Never include input values (which may be keys) in errors.
export type Read<T = unknown> = (v: unknown) => T;
export const invalid = (message = 'Invalid request field.'): never => { throw bad(message); };
export function schema<T>(parse: Read<T>) {
  return { parse, safeParse(v: unknown) { try { return { success: true as const, data: parse(v) }; } catch { return { success: false as const }; } } };
}
export function fields<T>(v: unknown, rules: Record<string, Read>, required: readonly string[] = []): T {
  if (!isRecord(v) || required.some(k => !Object.hasOwn(v, k))) return invalid('Missing required fields.');
  return Object.fromEntries(Object.entries(v).filter(([, value]) => value !== undefined).map(([k, value]) => {
    if (!Object.hasOwn(rules, k)) return invalid('Unexpected request field.');
    return [k, rules[k](value)];
  })) as T;
}
export const boolean: Read<boolean> = v => typeof v === 'boolean' ? v : invalid();
export const integer = (min: number, max: number): Read<number> => v => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max ? v : invalid();
export const choice = <const T extends readonly string[]>(values: T): Read<T[number]> => v => typeof v === 'string' && values.includes(v) ? v : invalid();
export const string = (max: number, min = 0, check?: (s: string) => boolean): Read<string> => v => typeof v === 'string' && v.length <= max && v.trim().length >= min && (!check || check(v)) ? v : invalid();
export const list = <T>(read: Read<T>, max: number, min = 0): Read<T[]> => v => Array.isArray(v) && v.length <= max && v.length >= min ? v.map(read) : invalid();
export function unique<T>(items: T[], key: (v: T) => string) {
  if (new Set(items.map(key)).size !== items.length) invalid('Duplicate identifier.');
  return items;
}
