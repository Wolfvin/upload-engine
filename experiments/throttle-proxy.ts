// A TCP proxy that shapes the client→server direction: a cap per connection and a cap shared by all connections.
// Stand-in for "a link where one connection cannot fill the path" (per-connection cap) and "an uplink that is the
// limit" (global cap). It is a simulation: real paths also have loss, bufferbloat and CDN behaviour.
import net from 'node:net';

export interface ThrottleOptions {
  /** Bytes/sec one connection may send. */
  perConnection: number;
  /** Bytes/sec all connections together may send. */
  global: number;
  /** Extra one-way delay in ms on the client→server direction. */
  latencyMs?: number;
  /** Models a path that punishes parallel flows (observed to a real VPS): with more than `above` live connections the shared cap is divided by `factor`. */
  collapse?: { above: number; factor: number };
  /** Each new connection hangs for `ms` with probability `probability` before moving a byte (observed on the real path: 0 bytes for 15+ s, then a fresh connection at full speed). */
  blackhole?: { probability: number; ms: number };
  /** Seed for the random draws (reproducible runs). */
  seed?: number;
}

/** Small seeded PRNG (mulberry32) so a bench repeat can be reproduced. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function startThrottleProxy(targetPort: number, o: ThrottleOptions): Promise<{ port: number; close(): Promise<void> }> {
  let globalFree = 0;
  let live = 0;
  const rand = prng(o.seed ?? 1);
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, '127.0.0.1');
    live++;
    client.on('close', () => { live--; });
    let connFree = 0;
    const stuck = o.blackhole && rand() < o.blackhole.probability ? o.blackhole.ms : 0;
    let stuckDone = stuck === 0;
    let queue = Promise.resolve();
    client.on('data', (chunk: Buffer) => {
      client.pause();
      queue = queue.then(async () => {
        if (!stuckDone) { await sleep(stuck); stuckDone = true; }
        // Cut into 16 KiB pieces so the shaping is smooth rather than bursty.
        for (let off = 0; off < chunk.length; off += 16 * 1024) {
          const piece = chunk.subarray(off, Math.min(chunk.length, off + 16 * 1024));
          const now = Date.now();
          const start = Math.max(now, connFree, globalFree);
          connFree = start + (piece.length / o.perConnection) * 1000;
          const shared = o.collapse && live > o.collapse.above ? o.global / o.collapse.factor : o.global;
          globalFree = Math.max(now, globalFree) + (piece.length / shared) * 1000;
          const wait = start - now + (o.latencyMs ?? 0);
          if (wait > 0) await sleep(wait);
          if (!upstream.destroyed) upstream.write(piece);
        }
        client.resume();
      });
    });
    client.on('end', () => queue.then(() => upstream.end()));
    client.on('error', () => upstream.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('data', (d) => client.write(d)); // responses are tiny and not shaped
    upstream.on('error', () => client.destroy());
    upstream.on('close', () => client.destroy());
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}
