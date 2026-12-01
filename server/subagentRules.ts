import { markedRule } from './markedRule.js';
import { conflict } from './common.js';
import { harnessBlock } from './harnessRules.js';

export const SUBAGENT_START = '<!-- PHUKET_SWITCH_SUBAGENT_START -->';
export const SUBAGENT_END = '<!-- PHUKET_SWITCH_SUBAGENT_END -->';
const rule = markedRule(SUBAGENT_START, SUBAGENT_END, 'subagent');
export const subagentBlock = rule.read;
export function editSubagentBlock(src: string, block: string | null) {
  const next = rule.edit(src, block);
  if (harnessBlock(src) !== harnessBlock(next)) throw conflict('Overlapping plugin rule markers; the file was not changed.');
  return next;
}
