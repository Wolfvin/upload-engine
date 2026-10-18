// How fast can the Node server ingest when the network is free (localhost, no shaping)? A lower bound for the server
// itself: the Node client in this script also costs CPU, so the real ceiling is higher.
//   npx tsx experiments/ceiling.ts
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { uploadPackage } from '../src/client';
import { nodeTransport } from '../src/client/node';
import { createUploadRouter } from '../src/server';

const MB = 1024 * 1024;
const root = mkdtempSync(join(tmpdir(), 'upload-ceiling-'));
const engine = createUploadRouter({
  resolve: async () => ({ key: 'c', liveDir: join(root, 'live'), stagingDir: join(root, 'staging') }),
  commit: { fileName: 'commit.json', maxBytes: MB, validate: async () => ({ keep: new Set<string>(), result: {} }) },
  maxChunkBytes: 16 * MB,
});
const app = express();
app.use('/u', engine.router);
const server = await new Promise<import('node:http').Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const port = (server.address() as AddressInfo).port;

for (const conns of [1, 4]) {
  const size = 256 * MB;
  const data = randomBytes(size);
  const id = createHash('sha256').update(data).digest('hex').slice(0, 16);
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  await uploadPackage({
    endpoint: `http://127.0.0.1:${port}/u`,
    files: [{ id, blob: new Blob([new Uint8Array(data)]) }],
    commit: { body: '{}' },
    transport: nodeTransport,
    concurrency: conns,
    chunkBytes: 8 * MB,
    chunkedFromBytes: 8 * MB,
  });
  const s = (performance.now() - t0) / 1000;
  const cpu = process.cpuUsage(cpu0);
  console.log(`${conns} connection(s): ${size / MB} MB in ${s.toFixed(2)} s = ${(size / MB / s).toFixed(0)} MB/s (client+server in one process, cpu ${((cpu.user + cpu.system) / 1e6).toFixed(1)} s)`);
}
await new Promise<void>((r) => server.close(() => r()));
rmSync(root, { recursive: true, force: true });
process.exit(0);
