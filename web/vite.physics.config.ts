import { defineConfig } from 'vite';

// Physics for the computer Forge runs on: one file for Node, with everything it needs (src/physics/bench-node.ts).
export default defineConfig({
  publicDir: false,
  ssr: { noExternal: true },
  build: { ssr: 'src/physics/bench-node.ts', outDir: '../src/forge/static/physics', emptyOutDir: true, target: 'node20',
    rollupOptions: { output: { entryFileNames: 'bench-node.mjs' } } },
});
