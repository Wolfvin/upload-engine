import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { AUTH, call, idOf, startHarness, type Harness } from './kit';

describe('server: protocol', () => {
  let h: Harness;
  before(async () => { h = await startHarness(); });
  after(() => h.close());

  const begin = () => call('POST', `${h.base}/begin`);
  const abort = () => call('DELETE', `${h.base}/upload`);
  const commit = (files: string[]) => call('PUT', `${h.base}/`, JSON.stringify({ files }));
  const chunk = (id: string, offset: number, total: number, data: string) => call('PUT', `${h.base}/files/${id}/chunk?offset=${offset}&total=${total}`, data);

  it('refuses callers the host refuses', async () => {
    assert.equal((await call('POST', `${h.base}/begin`, undefined, {})).status, 401);
  });

  it('needs begin first, allows one upload at a time, and abort frees the lock', async () => {
    await abort();
    assert.deepEqual((await call('PUT', `${h.base}/files/aa`, 'x')).json.error, 'upload_not_started');
    assert.equal((await begin()).status, 200);
    assert.equal(h.engine.isUploading('k1'), true);
    assert.deepEqual((await begin()).json.error, 'upload_in_progress');
    assert.equal((await abort()).status, 200);
    assert.equal(h.engine.isUploading('k1'), false);
    await begin();
    await abort();
  });

  it('stores small files, commits, prunes what the commit does not list, and swaps staging into live', async () => {
    await begin();
    assert.equal((await call('PUT', `${h.base}/files/keep1`, 'KEEP')).status, 200);
    assert.equal((await call('PUT', `${h.base}/files/stray`, 'STRAY')).status, 200);
    assert.equal((await call('PUT', `${h.base}/files/..%2Fx`, 'x')).json.error, 'file_id_invalid');
    const r = await commit(['keep1']);
    assert.deepEqual([r.status, r.json.ok, r.json.count], [200, true, 1]);
    assert.deepEqual(await h.files('live'), ['commit.json', 'f-keep1']);
    assert.equal(await h.read('live', 'f-keep1'), 'KEEP');
    assert.equal(h.engine.isUploading('k1'), false);
  });

  it('the next upload starts with the live files already there (nothing to resend)', async () => {
    const r = await begin();
    assert.deepEqual(r.json.have, { keep1: 4 });
    assert.deepEqual(r.json.partial, {});
    assert.equal((await commit(['keep1'])).status, 200);
  });

  it('chunks arrive out of order, in parallel, and the finished file is verified and renamed', async () => {
    const data = 'ABCDEFGHIJKLMNOPQRST';
    const id = idOf(data);
    await begin();
    const parts: [number, string][] = [[15, 'PQRST'], [5, 'FGHIJ'], [0, 'ABCDE'], [10, 'KLMNO']];
    const replies = await Promise.all(parts.slice(0, 3).map(([o, d]) => chunk(id, o, data.length, d)));
    assert.deepEqual(replies.map((r) => r.status), [200, 200, 200]);
    const mid = await call('DELETE', `${h.base}/upload`); // lock freed, bytes kept
    assert.equal(mid.status, 200);
    const resumed = await begin();
    assert.deepEqual(resumed.json.partial[id], [[0, 10], [15, 20]]);
    assert.equal(resumed.json.partialTotal[id], 20);
    const last = await chunk(id, 10, data.length, 'KLMNO');
    assert.deepEqual([last.json.received, last.json.done], [20, true]);
    assert.equal((await chunk(id, 10, data.length, 'KLMNO')).json.done, true); // duplicate after completion
    assert.equal((await commit([id])).status, 200);
    assert.equal(await h.read('live', `f-${id}`), data);
  });

  it('a repeated chunk is harmless and counted once', async () => {
    const data = '0123456789';
    const id = idOf(data);
    await begin();
    await chunk(id, 0, 10, '01234');
    const again = await chunk(id, 0, 10, '01234');
    assert.deepEqual([again.json.received, again.json.done], [5, false]);
    const last = await chunk(id, 5, 10, '56789');
    assert.equal(last.json.done, true);
    await abort();
  });

  it('a finished file whose bytes do not match its content id is rejected and dropped', async () => {
    const id = idOf('the real bytes');
    await begin();
    const bad = await chunk(id, 0, 14, 'other  bytes!!');
    assert.deepEqual([bad.status, bad.json.error], [422, 'hash_mismatch']);
    assert.deepEqual((await begin().catch(() => ({ json: {} }))).json, { error: 'upload_in_progress', ok: false });
    await abort();
    const again = await begin();
    assert.equal(again.json.partial[id], undefined);
    assert.equal((await chunk(id, 0, 14, 'the real bytes')).json.done, true);
    await abort();
  });

  it('rejects bad chunk requests: past the total, above the max chunk, changed total', async () => {
    await begin();
    assert.equal((await chunk('cc', 0, 4, 'toolong')).json.error, 'chunk_invalid');
    assert.equal((await chunk('cc', 4, 4, 'x')).json.error, 'chunk_invalid'); // offset >= total
    assert.equal((await call('PUT', `${h.base}/files/ee/chunk?offset=0&total=${5 * 1024 * 1024}`, Buffer.alloc(1024 * 1024 + 10))).json.error, 'chunk_invalid');
    assert.equal((await chunk('dd', 0, 10, '01234')).status, 200);
    assert.deepEqual((await chunk('dd', 5, 12, '56789')).json.error, 'total_mismatch');
    await abort();
  });

  it('a failed commit leaves the previous version live and frees the lock', async () => {
    const before = await h.files('live');
    await begin();
    const r = await call('PUT', `${h.base}/`, 'not json');
    assert.equal(r.status, 500); // validate threw a plain error → internal_error
    assert.equal(h.engine.isUploading('k1'), false);
    assert.deepEqual(await h.files('live'), before);
  });
});

describe('server: lock expiry', () => {
  it('a lock with no activity expires', async () => {
    const h = await startHarness({ lockIdleMs: 50 });
    await call('POST', `${h.base}/begin`);
    assert.equal(h.engine.isUploading('k1'), true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(h.engine.isUploading('k1'), false);
    assert.equal((await call('PUT', `${h.base}/files/aa`, 'x')).json.error, 'upload_not_started');
    await h.close();
  });
});

void AUTH;
