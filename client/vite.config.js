import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

function injectServiceWorkerManifest() {
  return {
    name: 'inject-sw-manifest',
    apply: 'build',
    closeBundle() {
      const distDir = path.resolve('dist');
      const swPath = path.join(distDir, 'sw.js');
      if (!fs.existsSync(swPath)) return;

      const precache = [
        '/',
        '/index.html',
        '/manifest.webmanifest',
        '/icons/icon-192.png',
        '/icons/icon-512.png',
      ];

      const assetsDir = path.join(distDir, 'assets');
      if (fs.existsSync(assetsDir)) {
        for (const file of fs.readdirSync(assetsDir)) {
          if (/\.(js|css)$/i.test(file)) {
            precache.push(`/assets/${file}`);
          }
        }
      }

      const version = `v${Date.now()}`;
      const raw = fs.readFileSync(swPath, 'utf8');
      const updated = raw
        .replace('__SW_CACHE_VERSION__', version)
        .replace('__PRECACHE_ASSETS__', JSON.stringify(precache, null, 2));
      fs.writeFileSync(swPath, updated, 'utf8');
    },
  };
}

export default defineConfig({
  plugins: [react(), injectServiceWorkerManifest()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:5000',
      '/ws': {
        target: 'ws://localhost:5000',
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
