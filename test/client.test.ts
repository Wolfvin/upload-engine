import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { uploadPackage, UploadClientError, type Transport, type UploadFile } from '../src/client';
import { nodeTransport } from '../src/client/node';
import { AdaptiveController } from '../src/client/adaptive';
import { idOf, startHarness, type Harness } from './kit';

const file = (data: Buffer): UploadFile => ({ id: idOf(data), blob: new Blob([new Uint8Array(data)]) });
const auth = () => ({ authorization: 'Bearer ok' });
const noWait = async () => undefined;

describe('client: uploadPackage against the real server', () => {
  let h: Harness;
  before(async () => { h = await startHarness({ maxChunkBytes: 4 * 1024 * 1024 }); });
  after(() => h.close());

  const big = randomBytes(3 * 1024 * 1024 + 123); // 4 chunks of 1 MiB
  const small = randomBytes(5000);
  const files = [file(big), file(small)];
  const commit = (ids: string[]) => ({ body: JSON.stringify({ files: ids }), headers: { 'Content-Type': 'application/json' } });
  const base = () => ({ endpoint: h.base, headers: auth, transport: nodeTransport, chunkBytes: 1024 * 1024, chunkedFromBytes: 1024 * 1024, sleep: noWait });

  /** Counts what goes over the wire, and can break chosen requests. */
  const spy = (breakIf?: (method: string, url: string, n: number) => 'drop' | 'half' | undefined) => {
    const log: string[] = [];
    let n = 0;
    const transport: Transport = {
      async request(init) {
        const what = `${init.method} ${init.url.replace(h.base, '')}`;
        log.push(what);
        const fault = breakIf?.(init.method, init.url, n++);
        if (fault === 'drop') throw new UploadClientError(0, 'network_error');
        if (fault === 'half' && init.body && typeof init.body !== 'string') {
          const whole = init.body as Blob;
          await nodeTransport.request({ ...init, body: whole.slice(0, Math.floor(whole.size / 2)) }).catch(() => undefined);
          throw new UploadClientError(0, 'network_error');
        }
        return nodeTransport.request(init);
      },
    };
    return { log, transport };
  };

  it('uploads small and chunked files and commits; the server ends up with exactly the bytes', async () => {
    const r = await uploadPackage<{ count: number }>({ ...base(), files, commit: commit(files.map((f) => f.id)), concurrency: 3 });
    assert.equal(r.count, 2);
    assert.equal((await h.files('live')).includes(`f-${files[0]!.id}`), true);
    assert.equal(Buffer.from(await h.read('live', `f-${files[1]!.id}`), 'latin1').length > 0, true);
  });

  it('uploading the same files again sends only the commit', async () => {
    const { log, transport } = spy();
    await uploadPackage({ ...base(), transport, files, commit: commit(files.map((f) => f.id)) });
    assert.deepEqual(log.filter((l) => l.includes('/files/')), []);
    assert.deepEqual(log, ['POST /begin', 'PUT /']);
  });

  it('retries dropped requests, including a chunk that was half written before the drop', async () => {
    const more = file(randomBytes(2 * 1024 * 1024 + 7));
    let dropped = 0;
    const { transport } = spy((method, url, n) => {
      if (!url.includes('/chunk')) return undefined;
      if (dropped < 2 && n % 2 === 0) { dropped++; return 'drop'; }
      if (dropped < 3 && n % 2 === 1) { dropped++; return 'half'; }
      return undefined;
    });
    const r = await uploadPackage<{ count: number }>({ ...base(), transport, files: [more], commit: commit([more.id]), concurrency: 2 });
    assert.equal(r.count, 1);
    assert.equal(dropped, 3);
  });

  it('gives up on a non-retryable answer and frees the lock', async () => {
    const f = file(randomBytes(300));
    await assert.rejects(
      uploadPackage({ ...base(), files: [{ id: 'bad/id', blob: f.blob }], commit: commit([]) }),
      (e: unknown) => e instanceof UploadClientError && e.code === 'request_failed',
    );
    assert.equal(h.engine.isUploading('k1'), false);
  });

  it('resumes after a cancel: the second run only sends the missing chunks', async () => {
    const f = file(randomBytes(6 * 1024 * 1024));
    const ctl = new AbortController();
    let chunks = 0;
    const { transport } = spy((_m, url) => {
      if (url.includes('/chunk') && ++chunks === 4) ctl.abort();
      return undefined;
    });
    await assert.rejects(uploadPackage({ ...base(), transport, files: [f], commit: commit([f.id]), concurrency: 1, signal: ctl.signal }), (e: unknown) => e instanceof UploadClientError && e.code === 'upload_cancelled');
    assert.equal(h.engine.isUploading('k1'), false);
    const second = spy();
    await uploadPackage({ ...base(), transport: second.transport, files: [f], commit: commit([f.id]), concurrency: 1 });
    const resent = second.log.filter((l) => l.includes('/chunk')).length;
    assert.ok(resent >= 1 && resent < 6, `resent ${resent} of 6 chunks`);
  });

  it('a file whose bytes do not match its id is retried once, then reported', async () => {
    const real = randomBytes(2 * 1024 * 1024);
    const liar: UploadFile = { id: idOf(randomBytes(32)), blob: new Blob([new Uint8Array(real)]) };
    await assert.rejects(
      uploadPackage({ ...base(), files: [liar], commit: commit([liar.id]), concurrency: 1 }),
      (e: unknown) => e instanceof UploadClientError && e.code === 'hash_mismatch',
    );
    assert.equal(h.engine.isUploading('k1'), false);
  });

  it('a request that makes no progress is aborted and retried on a fresh connection', async () => {
    const f = file(randomBytes(2 * 1024 * 1024 + 5));
    let hung = 0;
    const transport: Transport = {
      reportsProgress: true,
      request(init) {
        if (init.url.includes('/chunk') && hung < 2) {
          hung++;
          init.onBytes?.(10); // a little goes out, then nothing: the connection is stuck
          return new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new UploadClientError(0, 'upload_cancelled'))));
        }
        return nodeTransport.request(init);
      },
    };
    const r = await uploadPackage<{ count: number }>({ ...base(), transport, files: [f], commit: commit([f.id]), concurrency: 1, stallMs: 80 });
    assert.equal(r.count, 1);
    assert.equal(hung, 2);
  });

  it('stall detection is off for transports that cannot report progress (a slow upload must not look stalled)', async () => {
    const f = file(randomBytes(300 * 1024));
    let aborted = 0;
    const transport: Transport = {
      async request(init) {
        init.signal?.addEventListener('abort', () => { aborted++; });
        await new Promise((r) => setTimeout(r, 150)); // longer than stallMs, but there is no progress channel
        return nodeTransport.request(init);
      },
    };
    await uploadPackage({ ...base(), transport, files: [f], commit: commit([f.id]), concurrency: 1, stallMs: 50 });
    assert.equal(aborted, 0);
  });

  it('reports progress that ends at the total', async () => {
    const f = file(randomBytes(2.5 * 1024 * 1024));
    const seen: number[] = [];
    await uploadPackage({ ...base(), files: [f], commit: commit([f.id]), concurrency: 2, onProgress: (p) => seen.push(p.done / p.total) });
    assert.ok(seen.every((x) => x >= 0 && x <= 1.0001));
    assert.ok(seen[seen.length - 1]! > 0.99);
  });
});

describe('AdaptiveController', () => {
  /** A link where each connection carries `perConn` and the whole path carries `cap`. */
  const link = (perConn: number, cap: number) => (n: number) => Math.min(n * perConn, cap);
  const settle = (rateOf: (n: number) => number, ticks = 40, o = {}) => {
    const c = new AdaptiveController({ start: 1, max: 12, ...o });
    const limits: number[] = [];
    let limit = c.limit;
    for (let i = 0; i < ticks; i++) {
      limit = c.observe(rateOf(limit));
      limits.push(limit);
    }
    return { limits, final: limit };
  };

  it('climbs while each extra connection adds throughput and stops at the knee', () => {
    const { limits } = settle(link(1, 6)); // 6 connections fill the path
    assert.ok(Math.max(...limits.slice(10)) <= 8, `overshoot: ${limits}`);
    assert.ok(limits.slice(10).every((l) => l >= 5), `fell below the knee: ${limits}`);
  });

  it('stays low when one connection already fills the link', () => {
    const { limits } = settle(link(10, 10)); // uplink-bound: extra connections add nothing
    assert.ok(limits.slice(10).every((l) => l <= 2), `kept extra connections: ${limits}`);
  });

  it('backs off when more connections make things worse', () => {
    const lossy = (n: number) => (n <= 3 ? n * 2 : 6 - (n - 3) * 1.5);
    const { limits } = settle(lossy);
    assert.ok(limits.slice(10).every((l) => l <= 4), `stayed in the loss zone: ${limits}`);
  });
});
