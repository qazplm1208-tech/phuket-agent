import { DEFAULT_SERVER_PORT } from '../shared/constants.js';
import { createApp } from './app.js';
import { AgentDb } from './db.js';

const portText = process.env.PHUKET_AGENT_PORT || String(DEFAULT_SERVER_PORT);
const port = Number(portText);
if (!/^\d+$/.test(portText) || port < 1 || port > 65535) throw new Error('Invalid PHUKET_AGENT_PORT');
const db = new AgentDb();
const server = createApp(db).listen(port, '127.0.0.1', error => {
  if (error) { db.close(); console.error(`Cannot listen on 127.0.0.1:${port}`); process.exitCode = 1; return; }
  console.log(`Phuket Agent is listening on http://127.0.0.1:${port}`);
});
let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  server.close(() => db.close());
  server.closeAllConnections();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
