// Experiment: how long does one upload take for different connection strategies on a shaped link?
//   npm run bench            (≈ 2 minutes)
// Scenarios are simulations (see throttle-proxy.ts); results go to experiments/out/results.json and the console.
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import express from 'express';
import { uploadPackage, type Progress, type UploadFile } from '../src/client';
import { nodeTransport } from '../src/client/node';
import { createUploadRouter } from '../src/server';
import { startThrottleProxy } from './throttle-proxy';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

const MB = 1024 * 1024;
const FILE_MB = Number(process.env.FILE_MB ?? 24);
const SCENARIOS = [
  { name: 'per-connection limited (1.5 MB/s each, path 12 MB/s)', perConnection: 1.5 * MB, global: 12 * MB },
  { name: 'uplink-bound (path 3 MB/s, one connection could carry 12)', perConnection: 12 * MB, global: 3 * MB },
  { name: 'punishes parallel flows (2 MB/s, but x10 slower once there is more than one connection) - what the direct VPS path did', perConnection: 2 * MB, global: 2 * MB, collapse: { above: 1, factor: 10 }, fileMB: 8, only: ['1 connection', '4 connections', 'adaptive'] },
  { name: 'intermittent stalls (3 MB/s path, 1 in 3 new connections hangs 20 s) - what the direct VPS path did', perConnection: 3 * MB, global: 6 * MB, blackhole: { probability: 0.33, ms: 20000 }, fileMB: 12, only: ['1 connection', '4 connections', 'adaptive'], stallMs: [0, 4000] },
] as const;
const STRATEGIES: { label: string; concurrency: number | 'adaptive' }[] = [
  { label: '1 connection', concurrency: 1 },
  { label: '2 connections', concurrency: 2 },
  { label: '4 connections', concurrency: 4 },
  { label: '8 connections', concurrency: 8 },
  { label: 'adaptive', concurrency: 'adaptive' },
];

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'upload-bench-'));
  const engine = createUploadRouter({
    resolve: async () => ({ key: 'bench', liveDir: join(root, 'live'), stagingDir: join(root, 'staging') }),
    commit: { fileName: 'commit.json', maxBytes: 1 * MB, validate: async ({ commitPath }) => {
      const { readFile } = await import('node:fs/promises');
      return { keep: new Set((JSON.parse(await readFile(commitPath, 'utf8')) as { files: string[] }).files), result: {} };
    } },
    maxChunkBytes: 8 * MB,
  });
  const app = express();
  app.use('/u', engine.router);
  const server = await new Promise<import('node:http').Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const serverPort = (server.address() as AddressInfo).port;

  const results: unknown[] = [];
  const want = process.env.SCENARIO?.split(',');
  const repeat = Number(process.env.REPEAT ?? 1);
  for (const [i, sc] of SCENARIOS.entries()) {
    if (want && !want.includes('ABCD'[i] ?? '')) continue;
    const mb = 'fileMB' in sc ? sc.fileMB : FILE_MB;
    console.log(`
## ${sc.name}   (file ${mb} MB, ${repeat} run${repeat > 1 ? 's' : ''} each)`);
    for (const s0 of STRATEGIES) {
      if ('only' in sc && !(sc.only as readonly string[]).includes(s0.label)) continue;
      for (const stall of ('stallMs' in sc ? sc.stallMs : [undefined]) as (number | undefined)[]) {
        const label = stall === undefined ? s0.label : `${s0.label} stall=${stall ? stall / 1000 + 's' : 'off'}`;
        const times: number[] = [];
        let peak = 0;
        for (let rep = 1; rep <= repeat; rep++) {
          const proxy = await startThrottleProxy(serverPort, { ...sc, seed: rep }); // same draws for every strategy at the same repeat
          const data = randomBytes(mb * MB); // a fresh file each run, or the server would already have it
          const f: UploadFile = { id: createHash('sha256').update(data).digest('hex').slice(0, 16), blob: new Blob([new Uint8Array(data)]) };
          let last: Progress | undefined;
          const t0 = Date.now();
          await uploadPackage({
            endpoint: `http://127.0.0.1:${proxy.port}/u`,
            files: [f],
            commit: { body: JSON.stringify({ files: [f.id] }) },
            transport: nodeTransport,
            concurrency: s0.concurrency,
            chunkBytes: 2 * MB,
            chunkedFromBytes: 2 * MB,
            windowMs: 1000,
            ...(stall === undefined ? {} : { stallMs: stall }),
            onProgress: (p) => { peak = Math.max(peak, p.connections); last = p; },
          });
          times.push((Date.now() - t0) / 1000);
          void last;
          await proxy.close();
        }
        const mean = times.reduce((a, b) => a + b, 0) / times.length;
        results.push({ scenario: sc.name, strategy: label, runsSeconds: times.map((t) => Number(t.toFixed(1))), meanSeconds: Number(mean.toFixed(1)), meanMBps: Number((mb / mean).toFixed(2)), peakConnections: peak });
        console.log(`${label.padEnd(30)} mean ${mean.toFixed(1).padStart(5)} s  (${times.map((t) => t.toFixed(1)).join(', ')})  ${(mb / mean).toFixed(2)} MB/s  peak conns ${peak}`);
      }
    }
  }
  await mkdir(join(import.meta.dirname ?? '.', 'out'), { recursive: true });
  await writeFile(join(import.meta.dirname ?? '.', 'out', 'results.json'), JSON.stringify({ when: new Date().toISOString(), fileMB: FILE_MB, results }, null, 2));
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(root, { recursive: true, force: true });
}

void main().then(() => process.exit(0));
