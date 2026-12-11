import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), {
    // The packaged loopback server serves static files, not an SPA fallback.
    name: 'workbench-entry-pages', enforce: 'post',
    generateBundle: { order: 'post', handler(_options, bundle) {
      const entry = bundle['index.html'];
      if (entry?.type !== 'asset') throw new Error('Missing workbench entry page');
      for (const route of ['models', 'deploy', 'usage', 'settings']) {
        this.emitFile({ type: 'asset', fileName: `${route}/index.html`, source: entry.source });
      }
    } },
  }],
  server: { host: '127.0.0.1', port: 5173, strictPort: true, proxy: { '/api': process.env.PHUKET_AGENT_PORT ? `http://127.0.0.1:${Number(process.env.PHUKET_AGENT_PORT)}` : 'http://127.0.0.1:15730' } },
  build: { outDir: 'dist/web', emptyOutDir: true },
});
