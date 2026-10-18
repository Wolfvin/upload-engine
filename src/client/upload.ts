// @WHAT: uploadPackage — send a set of content-addressed files plus a commit body, resumably and in parallel
// @PART:  client
// @ENTRY: uploadPackage
//
// @FLOW:     UPLOAD_PROTOCOL
// @CALLS:    POST /begin, PUT /files/:id, PUT /files/:id/chunk?offset&total, PUT / (commit), DELETE /upload
// @MUTATES:  none locally; the server's staging folder
// @BEHAVIOR: begin tells what the server already has, so complete files are skipped and partial files only get their
//            missing byte ranges. Work is cut into tasks (a small file, or one chunk of a big one) that run through a
//            pool whose size is fixed or chosen by AdaptiveController from the measured total rate. A request that makes
//            no progress for `stallMs` is aborted and retried on a fresh connection (measured on a real path: a request
//            would sit at 0 bytes for 15+ s while the next one on a new connection ran at full speed). A failed request
//            is retried with backoff when it was the network or a 5xx; a finished file whose hash does not match is
//            sent again once. Any final failure frees the server lock but keeps what arrived, so calling this again
//            with the same files resumes.

import { DEFAULTS, ERR, missingChunks, sumRanges, type BeginReply, type Range } from '../protocol';
import { AdaptiveController } from './adaptive';
import { defaultTransport, UploadClientError, type Transport } from './transport';

export interface UploadFile {
  /** Content id (16 hex of SHA-256 for hash verification on the server, or any `[a-z0-9]{1,16}`). */
  id: string;
  blob: Blob;
}

export interface Progress {
  done: number;
  total: number;
  /** Bytes that did not need sending (already on the server). Included in `done`. */
  reused: number;
  connections: number;
  /** Total bytes/sec over the last window (0 until the first window ends). */
  bytesPerSec: number;
}

export interface UploadOptions {
  /** URL prefix of the engine's router, e.g. `/api/panggung/sessions/abc/deck`. */
  endpoint: string;
  files: UploadFile[];
  commit: { body: string | Blob; headers?: Record<string, string> };
  /** Per-request headers (auth). Called for every request so tokens can refresh. */
  headers?: () => Record<string, string>;
  /** A number fixes the pool size; 'adaptive' (default) lets AdaptiveController choose. */
  concurrency?: number | 'adaptive';
  maxConcurrency?: number;
  chunkBytes?: number;
  chunkedFromBytes?: number;
  retries?: number;
  windowMs?: number;
  /** Abort and retry a request whose body makes no progress for this long (ms). Default 8000; 0 disables. */
  stallMs?: number;
  signal?: AbortSignal;
  onProgress?: (p: Progress) => void;
  transport?: Transport;
  /** Test hook: replaces the real backoff wait. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

type Task = { file: UploadFile; range?: Range };

const realSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

const retryable = (e: unknown) => e instanceof UploadClientError && (e.code === 'network_error' || e.code === 'stalled' || e.status >= 500 || e.status === 408);

export async function uploadPackage<R extends Record<string, unknown> = Record<string, unknown>>(o: UploadOptions): Promise<R> {
  const transport = o.transport ?? defaultTransport();
  const chunkBytes = o.chunkBytes ?? DEFAULTS.chunkBytes;
  const chunkedFrom = o.chunkedFromBytes ?? DEFAULTS.chunkedFromBytes;
  const retries = o.retries ?? 5;
  const windowMs = o.windowMs ?? 1500;
  const stallMs = transport.reportsProgress ? (o.stallMs ?? 8000) : 0; // without progress events a slow upload would look stalled
  const sleep = o.sleep ?? realSleep;
  const maxConnections = o.maxConcurrency ?? 8;

  const inner = new AbortController();
  const abort = () => inner.abort();
  o.signal?.addEventListener('abort', abort, { once: true });
  if (o.signal?.aborted) abort();
  const signal = inner.signal;

  const send = async (method: 'POST' | 'PUT' | 'DELETE', path: string, body?: Blob | string, extra: Record<string, string> = {}, onBytes?: (n: number) => void) => {
    const size = body === undefined ? 0 : typeof body === 'string' ? body.length : body.size;
    const attempt = new AbortController();
    const forward = () => attempt.abort();
    signal.addEventListener('abort', forward, { once: true });
    let stalled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Progress resets the clock; once the whole body is sent we wait for the answer, which gets twice the grace.
    const arm = (sent: number) => {
      if (!stallMs) return;
      clearTimeout(timer);
      timer = setTimeout(() => { stalled = true; attempt.abort(); }, sent >= size ? stallMs * 2 : stallMs);
    };
    arm(0);
    let r;
    try {
      r = await transport.request({ method, url: o.endpoint + path, headers: { ...o.headers?.(), ...extra }, body, onBytes: (n) => { arm(n); onBytes?.(n); }, signal: attempt.signal });
    } catch (e) {
      if (stalled && !signal.aborted) throw new UploadClientError(0, 'stalled');
      throw e;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', forward);
    }
    if (r.status < 200 || r.status >= 300) throw new UploadClientError(r.status, typeof r.json.error === 'string' ? r.json.error : 'request_failed', r.json);
    return r.json;
  };
  const withRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (signal.aborted) throw new UploadClientError(0, 'upload_cancelled');
        if (attempt >= retries || !retryable(e)) throw e;
        // A stalled request says nothing about the server: the next try goes out at once on a fresh connection.
        if (!(e instanceof UploadClientError && e.code === 'stalled' && attempt < 3)) await sleep(Math.min(8000, 1000 * 2 ** attempt), signal);
      }
    }
  };

  try {
    const begin = (await withRetry(() => send('POST', '/begin'))) as unknown as BeginReply;

    // ---- plan: skip what the server has, cut the rest into tasks
    const total = o.files.reduce((n, f) => n + f.blob.size, 0) + (typeof o.commit.body === 'string' ? o.commit.body.length : o.commit.body.size);
    let reused = 0;
    const big: Task[] = [];
    const small: Task[] = [];
    const chunksOf = (file: UploadFile): Task[] => {
      const size = file.blob.size;
      const have = begin.partialTotal[file.id] === size ? (begin.partial[file.id] ?? []) : [];
      return missingChunks(size, have, chunkBytes).map((range) => ({ file, range }));
    };
    for (const f of o.files) {
      const size = f.blob.size;
      if (begin.have[f.id] === size) reused += size;
      else if (size < chunkedFrom) small.push({ file: f });
      else {
        const have = begin.partialTotal[f.id] === size ? (begin.partial[f.id] ?? []) : [];
        reused += sumRanges(have);
        big.push(...chunksOf(f));
      }
    }
    const tasks = [...big, ...small];

    // ---- progress and throughput
    let finished = reused;
    const inFlight = new Map<Task, number>();
    let lastWindowBytes = 0;
    let bytesPerSec = 0;
    const doneBytes = () => finished + [...inFlight.values()].reduce((n, v) => n + v, 0);
    const controller = new AdaptiveController({ max: maxConnections, start: 1 });
    const fixed = typeof o.concurrency === 'number' ? Math.max(1, Math.floor(o.concurrency)) : null;
    let limit = fixed ?? controller.limit;
    let running = 0;
    const report = () => o.onProgress?.({ done: doneBytes(), total, reused, connections: running, bytesPerSec });
    report();

    const resets = new Set<string>(); // files whose hash check failed once already
    const runTask = async (task: Task) => {
      const { file, range } = task;
      const onBytes = (n: number) => { inFlight.set(task, n); };
      try {
        if (!range) {
          await withRetry(() => send('PUT', `/files/${file.id}`, file.blob, { 'Content-Type': 'application/octet-stream' }, onBytes));
        } else {
          const [start, end] = range;
          await withRetry(() => send('PUT', `/files/${file.id}/chunk?offset=${start}&total=${file.blob.size}`, file.blob.slice(start, end), { 'Content-Type': 'application/octet-stream' }, onBytes));
        }
        finished += range ? range[1] - range[0] : file.blob.size;
      } catch (e) {
        if (e instanceof UploadClientError && e.code === ERR.hashMismatch && !resets.has(file.id)) {
          resets.add(file.id); // the server dropped the bad copy: send the whole file again, once
          tasks.push(...missingChunks(file.blob.size, [], chunkBytes).map((r) => ({ file, range: r })));
          return;
        }
        throw e;
      } finally {
        inFlight.delete(task);
      }
    };

    // ---- pool
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        let failed = false;
        const pump = () => {
          if (failed) return;
          while (running < limit && tasks.length > 0) {
            const task = tasks.shift()!;
            running++;
            runTask(task).then(
              () => { running--; report(); pump(); },
              (e) => { running--; failed = true; inner.abort(); reject(e); },
            );
          }
          if (tasks.length === 0 && running === 0) resolve();
        };
        let lastAt = Date.now();
        lastWindowBytes = doneBytes();
        timer = setInterval(() => {
          const now = Date.now();
          const bytes = doneBytes();
          bytesPerSec = Math.max(0, ((bytes - lastWindowBytes) / Math.max(1, now - lastAt)) * 1000);
          lastWindowBytes = bytes;
          lastAt = now;
          if (fixed === null && tasks.length + running > 1) {
            limit = controller.observe(bytesPerSec);
            pump();
          }
          report();
        }, windowMs);
        pump();
      });
    } finally {
      if (timer) clearInterval(timer);
    }

    // ---- commit
    const reply = await withRetry(() => send('PUT', '/', o.commit.body, o.commit.headers ?? {}));
    report();
    return reply as R;
  } catch (e) {
    // Free the lock but keep the staging folder: the next call with the same files resumes.
    await transport.request({ method: 'DELETE', url: o.endpoint + '/upload', headers: { ...o.headers?.() } }).catch(() => undefined);
    throw o.signal?.aborted ? new UploadClientError(0, 'upload_cancelled') : e;
  } finally {
    o.signal?.removeEventListener('abort', abort);
  }
}
