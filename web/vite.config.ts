import { defineConfig, type Plugin } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Dev: `npm run mock` (fake backend on :8485) + `npm run dev`. Point at a real Forge with FORGE_API=http://host:8484.
const backend = process.env.FORGE_API || 'http://localhost:8485';
const proxy = {
  '/api': { target: backend, ws: true, changeOrigin: true },
  '/mock': { target: backend, changeOrigin: true },
};

/** Bundle MediaPipe's wasm + the hand model under /vendor/mediapipe/ (offline; lazy-loaded by gestures.ts). */
function mediapipeAssets(): Plugin {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const files = (): [string, string][] => {
    const out: [string, string][] = [];
    const wasm = path.join(root, 'node_modules/@mediapipe/tasks-vision/wasm');
    if (fs.existsSync(wasm)) for (const f of fs.readdirSync(wasm)) out.push([`vendor/mediapipe/wasm/${f}`, path.join(wasm, f)]);
    const model = path.join(root, '.cache/hand_landmarker.task');
    if (fs.existsSync(model)) out.push(['vendor/mediapipe/hand_landmarker.task', model]);
    return out;
  };
  return {
    name: 'forge-mediapipe-assets',
    configureServer(server) {
      const map = new Map(files().map(([url, file]) => [`/${url}`, file]));
      server.middlewares.use((req, res, next) => {
        const file = req.url && map.get(req.url.split('?')[0]);
        if (!file) return next();
        res.setHeader('Content-Type', file.endsWith('.wasm') ? 'application/wasm' : file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
        fs.createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      for (const [fileName, file] of files()) this.emitFile({ type: 'asset', fileName, source: fs.readFileSync(file) });
    },
  };
}

export default defineConfig({
  base: '/',
  plugins: [mediapipeAssets()],
  build: {
    outDir: '../src/forge/static',
    emptyOutDir: true,
    // chrome83: the projector's WebView (see src/polyfills.ts); es2022 left it a black page.
    target: ['es2022', 'chrome83'],
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 1200,
  },
  server: { host: true, port: 5173, proxy },
  preview: { host: true, port: 4173, proxy },
});
