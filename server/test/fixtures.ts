import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

export function isolate(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-fixture-'));
  const vars = {
    PHUKET_AGENT_USER_HOME: root,
    PHUKET_AGENT_HOME: path.join(root, 'agent'),
    SWARM_STATE_DIR: path.join(root, 'swarm-state'),
    PHUKET_HARNESS_DATA: path.join(root, 'harness-data'),
    ASTRA_API_KEY: undefined,
    PHUKET_SWITCH_HOME: path.join(root, 'switch'),
    PHUKET_AGENT_SWITCH_DB_PATH: undefined,
    PLUGIN_DATA: path.join(root, 'plugin'),
  };
  const previous = Object.entries(vars).map(([key]) => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}
