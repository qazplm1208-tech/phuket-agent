import { conflict } from './common.js';
import { markedRule } from './markedRule.js';

export const SWARM_START = '<!-- PHUKET_SWARM_START -->';
export const SWARM_END = '<!-- PHUKET_SWARM_END -->';

export const LEGACY_HARNESS_START = '<!-- PHUKET_SWITCH_HARNESS_START -->';
export const LEGACY_HARNESS_END = '<!-- PHUKET_SWITCH_HARNESS_END -->';
export const LEGACY_SUBAGENT_START = '<!-- PHUKET_SWITCH_SUBAGENT_START -->';
export const LEGACY_SUBAGENT_END = '<!-- PHUKET_SWITCH_SUBAGENT_END -->';

const swarmRule = markedRule(SWARM_START, SWARM_END, 'swarm');
const legacyHarnessRule = markedRule(LEGACY_HARNESS_START, LEGACY_HARNESS_END, 'legacy harness');
const legacySubagentRule = markedRule(LEGACY_SUBAGENT_START, LEGACY_SUBAGENT_END, 'legacy subagent');

export const swarmBlock = swarmRule.read;
export const legacyHarnessBlock = legacyHarnessRule.read;
export const legacySubagentBlock = legacySubagentRule.read;

export function editSwarmBlock(src: string, block: string | null): string {
  const beforeHarness = legacyHarnessBlock(src);
  const beforeSubagent = legacySubagentBlock(src);
  const next = swarmRule.edit(src, block);
  if (legacyHarnessBlock(next) !== beforeHarness || legacySubagentBlock(next) !== beforeSubagent) {
    throw conflict('Overlapping rule markers; the file was not changed.');
  }
  return next;
}

export function stripLegacyRuleBlocks(src: string): string {
  const beforeSwarm = swarmBlock(src);
  let next = src;
  if (legacyHarnessBlock(next)) next = legacyHarnessRule.edit(next, null);
  if (legacySubagentBlock(next)) next = legacySubagentRule.edit(next, null);
  if (swarmBlock(next) !== beforeSwarm) {
    throw conflict('Overlapping legacy and swarm rule markers; the file was not changed.');
  }
  return next;
}
