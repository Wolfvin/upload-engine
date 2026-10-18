// @WHAT: Node transport — node:http with real byte progress (backpressure-paced writes), for scripts, tests and benches
// @PART:  client
// @ENTRY: nodeTransport

import http from 'node:http';
import https from 'node:https';
import { UploadClientError, type Reply, type RequestInit2, type Transport } from './transport';

const SLICE = 64 * 1024;

export const nodeTransport: Transport = {
  reportsProgress: true,
  request({ method, url, headers, body, onBytes, onSent, signal }: RequestInit2): Promise<Reply> {
    return new Promise<Reply>((resolve, reject) => {
      const u = new URL(url);
      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.request(u, { method, headers, agent: false }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => {
          let json: Record<string, unknown> = {};
          try { json = JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown>; } catch { /* non-JSON */ }
          resolve({ status: res.statusCode ?? 0, json });
        });
      });
      req.on('error', () => reject(signal?.aborted ? new UploadClientError(0, 'upload_cancelled') : new UploadClientError(0, 'network_error')));
      signal?.addEventListener('abort', () => req.destroy(), { once: true });
      if (signal?.aborted) return void req.destroy();

      void (async () => {
        try {
          const data = body === undefined ? Buffer.alloc(0) : typeof body === 'string' ? Buffer.from(body) : Buffer.from(await (body as Blob).arrayBuffer());
          req.setHeader('Content-Length', data.length);
          for (let off = 0; off < data.length; off += SLICE) {
            if (req.destroyed) return;
            if (!req.write(data.subarray(off, off + SLICE))) await new Promise<void>((r) => req.once('drain', r));
            onBytes?.(Math.min(data.length, off + SLICE));
          }
          req.end();
          onSent?.();
        } catch {
          req.destroy();
        }
      })();
    });
  },
};
