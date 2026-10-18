import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resilientRequest, UploadClientError, type RequestInit2, type Transport } from '../src/client';

const ok = (json: Record<string, unknown> = { ok: true }) => ({ status: 200, json });
const noWait = async () => undefined;

/** A transport whose attempt n behaves as `script[n]`; the last entry repeats. */
function scripted(script: Array<(init: RequestInit2) => Promise<{ status: number; json: Record<string, unknown> }>>) {
  let n = 0;
  const transport: Transport = {
    reportsProgress: true,
    request: (init) => script[Math.min(n++, script.length - 1)]!(init),
  };
  return { transport, attempts: () => n };
}

const untilAborted = (init: RequestInit2) => new Promise<never>((_r, reject) => {
  const cancelled = () => reject(new UploadClientError(0, 'upload_cancelled'));
  if (init.signal?.aborted) return cancelled();
  init.signal?.addEventListener('abort', cancelled, { once: true });
});
const hangWhileSending = (init: RequestInit2) => {
  init.onBytes?.(2); // 2 of 5 bytes went out, then nothing
  return untilAborted(init);
};
const hangWhileWaiting = (init: RequestInit2) => {
  init.onSent?.(); // the whole body is out, the answer never comes
  return untilAborted(init);
};
const dropped = async () => { throw new UploadClientError(0, 'network_error'); };
const good = async () => ok({ ok: true, id: 7 });

const base = { url: 'http://x/y', body: 'hello', stallMs: 60, sleep: noWait };

describe('resilientRequest', () => {
  it('returns the JSON of a 2xx answer', async () => {
    const { transport } = scripted([good]);
    assert.deepEqual(await resilientRequest({ ...base, transport, method: 'PUT' }), { ok: true, id: 7 });
  });

  it('PUT: a stall while sending and a stall while waiting are both retried on a fresh connection', async () => {
    const { transport, attempts } = scripted([hangWhileSending, hangWhileWaiting, good]);
    const r = await resilientRequest({ ...base, transport, method: 'PUT' });
    assert.equal(r.id, 7);
    assert.equal(attempts(), 3);
  });

  it('POST: retried when it stalled while still sending (the server cannot have the whole body)', async () => {
    const { transport, attempts } = scripted([hangWhileSending, good]);
    await resilientRequest({ ...base, transport, method: 'POST' });
    assert.equal(attempts(), 2);
  });

  it('POST: NOT retried once the whole body was sent — that could create the thing twice', async () => {
    const { transport, attempts } = scripted([hangWhileWaiting, good]);
    await assert.rejects(
      resilientRequest({ ...base, transport, method: 'POST' }),
      (e: unknown) => e instanceof UploadClientError && e.code === 'stalled' && e.extra.phase === 'waiting',
    );
    assert.equal(attempts(), 1);
  });

  it('POST with idempotent:true is retried even after the body was sent', async () => {
    const { transport, attempts } = scripted([hangWhileWaiting, good]);
    await resilientRequest({ ...base, transport, method: 'POST', idempotent: true });
    assert.equal(attempts(), 2);
  });

  it('network errors: PUT retried, POST not', async () => {
    const put = scripted([dropped, dropped, good]);
    await resilientRequest({ ...base, transport: put.transport, method: 'PUT' });
    assert.equal(put.attempts(), 3);
    const post = scripted([dropped, good]);
    await assert.rejects(resilientRequest({ ...base, transport: post.transport, method: 'POST' }), (e: unknown) => e instanceof UploadClientError && e.code === 'network_error');
    assert.equal(post.attempts(), 1);
  });

  it('5xx is retried for PUT, a 4xx never, and the error carries the server code', async () => {
    const flaky = scripted([async () => ({ status: 502, json: {} }), good]);
    await resilientRequest({ ...base, transport: flaky.transport, method: 'PUT' });
    assert.equal(flaky.attempts(), 2);
    const refused = scripted([async () => ({ status: 409, json: { error: 'upload_in_progress' } }), good]);
    await assert.rejects(resilientRequest({ ...base, transport: refused.transport, method: 'PUT' }), (e: unknown) => e instanceof UploadClientError && e.status === 409 && e.code === 'upload_in_progress');
    assert.equal(refused.attempts(), 1);
  });

  it('gives up after `retries` and reports the last error', async () => {
    const { transport, attempts } = scripted([dropped]);
    await assert.rejects(resilientRequest({ ...base, transport, method: 'PUT', retries: 2 }), (e: unknown) => e instanceof UploadClientError && e.code === 'network_error');
    assert.equal(attempts(), 3);
  });

  it('a user abort is reported as upload_cancelled and not retried', async () => {
    const ctl = new AbortController();
    const { transport, attempts } = scripted([async (init) => { ctl.abort(); return hangWhileSending(init); }]);
    await assert.rejects(resilientRequest({ ...base, transport, method: 'PUT', signal: ctl.signal }), (e: unknown) => e instanceof UploadClientError && e.code === 'upload_cancelled');
    assert.equal(attempts(), 1);
  });

  it('without a progress channel (fetch) a slow request is left alone', async () => {
    let aborted = 0;
    const transport: Transport = {
      async request(init) {
        init.signal?.addEventListener('abort', () => { aborted++; });
        await new Promise((r) => setTimeout(r, 150));
        return ok();
      },
    };
    await resilientRequest({ ...base, transport, method: 'PUT', stallMs: 50 });
    assert.equal(aborted, 0);
  });
});
