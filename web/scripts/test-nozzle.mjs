import assert from 'node:assert/strict';
import { createServer } from 'vite';

const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false } });
try {
  const { ToolpathView } = await server.ssrLoadModule('/src/viewer/toolpath.ts');
  const segments = new Float32Array([0,0,1, 10,0,1, 1, 10,0,1, 20,0,1, 1]);
  const path = new ToolpathView(segments.buffer, [
    { z: 1, line_start: 1, line_end: 3, seg_start: 0, seg_count: 2 },
  ], {});
  path.setLiveProgress(2, 1, 0, null);
  assert.equal(path.nozzle.visible, true);
  assert.equal(path.nozzle.position.x, 10);
  path.setLiveProgress(3, 1, 100, null);
  path.update(1, 1100);
  assert.ok(Math.abs(path.nozzle.position.x - 20) < 0.01);
  path.setLiveProgress(3, 1, 1200, { x: 15, y: 0, z: 1 });
  path.update(1, 2200);
  assert.ok(Math.abs(path.nozzle.position.x - 15) < 0.01);
  path.stopLive();
  assert.equal(path.nozzle.visible, false);
} finally {
  await server.close();
}
