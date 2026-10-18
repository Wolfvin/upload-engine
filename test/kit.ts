// Test kit: a real Express app with the upload router on a temp folder, and helpers to talk to it.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createUploadRouter, UploadError, type UploadEngine, type UploadRouterOptions } from '../src/server';

export const idOf = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex').slice(0, 16);

export interface Harness {
  base: string; // http://127.0.0.1:port/u
  root: string;
  live: string;
  staging: string;
  engine: UploadEngine;
  close(): Promise<void>;
  files(dir: 'live' | 'staging'): Promise<string[]>;
  read(dir: 'live' | 'staging', name: string): Promise<string>;
}

export async function startHarness(over: Partial<UploadRouterOptions> = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'upload-engine-'));
  const live = join(root, 'live');
  const staging = join(root, 'staging');
  const engine = createUploadRouter({
    resolve: async (req) => {
      if (req.headers.authorization !== 'Bearer ok') throw new UploadError(401, 'unauthorized');
      return { key: 'k1', liveDir: live, stagingDir: staging };
    },
    commit: {
      fileName: 'commit.json',
      maxBytes: 1024 * 1024,
      validate: async ({ commitPath }) => {
        const body = JSON.parse(await readFile(commitPath, 'utf8')) as { files?: string[] };
        const keep = new Set(body.files ?? []);
        return { keep, result: { count: keep.size } };
      },
    },
    maxChunkBytes: 1024 * 1024,
    ...over,
  });
  const app = express();
  app.use('/u', engine.router);
  const server = await new Promise<import('node:http').Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const port = (server.address() as AddressInfo).port;
  const dirOf = (d: 'live' | 'staging') => (d === 'live' ? live : staging);
  return {
    base: `http://127.0.0.1:${port}/u`,
    root,
    live,
    staging,
    engine,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    },
    files: async (d) => (await readdir(dirOf(d)).catch(() => [] as string[])).sort(),
    read: (d, name) => readFile(join(dirOf(d), name), 'utf8'),
  };
}

export const AUTH = { authorization: 'Bearer ok' };

export async function call(method: string, url: string, body?: string | Uint8Array, headers: Record<string, string> = AUTH): Promise<{ status: number; json: any }> {
  const res = await fetch(url, { method, headers, body: body as BodyInit | undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
