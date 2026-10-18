// @WHAT: One resilient HTTP request — stall watchdog + retry with backoff — usable on its own for ordinary single-request
//        uploads (a form post, one photo) and as the building block of uploadPackage
// @PART:  client
// @ENTRY: attempt, retrying, resilientRequest
//
// @BEHAVIOR: A request that makes no progress for `stallMs` is aborted and retried on a fresh connection (measured on a real
//            path: a request sat at 0 bytes for 15+ s while the next one on a new connection ran at full speed). Progress means
//            bytes leaving the socket, so a slow-but-moving upload is never touched; once the whole body is sent the
//            server gets twice the grace to answer. Stall detection needs a transport that reports progress (XHR, Node);
//            with `fetch` it is off, because a slow upload would look stalled.
//
//            Retrying is only as safe as the request: PUT/DELETE/GET are retried on network errors, stalls and 5xx. A POST that
//            may already have been processed is NOT retried after its body was fully sent (that would duplicate it), only when it
//            stalled while still sending (the server cannot have the whole body). Pass `idempotent: true` to override.

import { UploadClientError, type Reply, type RequestInit2, type Transport } from './transport';

export interface AttemptOptions {
  stallMs: number;
  signal?: AbortSignal;
}

/** One request with the watchdog. Throws `UploadClientError('stalled', { phase })`; `phase` says whether it hung while sending or waiting for the answer. */
export async function attempt(transport: Transport, init: RequestInit2, o: AttemptOptions): Promise<Reply> {
  const body = init.body;
  const size = body === undefined ? 0 : typeof body === 'string' ? body.length : typeof Blob !== 'undefined' && body instanceof Blob ? body.size : -1; // -1: unknown (FormData)
  const ctl = new AbortController();
  const forward = () => ctl.abort();
  o.signal?.addEventListener('abort', forward, { once: true });
  if (o.signal?.aborted) ctl.abort();
  let stalled = false;
  let sent = size === 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watch = o.stallMs > 0 && transport.reportsProgress === true;
  const arm = () => {
    if (!watch) return;
    clearTimeout(timer);
    timer = setTimeout(() => { stalled = true; ctl.abort(); }, sent ? o.stallMs * 2 : o.stallMs);
  };
  arm();
  try {
    return await transport.request({
      ...init,
      signal: ctl.signal,
      onBytes: (n) => {
        if (size >= 0 && n >= size) sent = true;
        arm();
        init.onBytes?.(n);
      },
      onSent: () => { sent = true; arm(); init.onSent?.(); },
    });
  } catch (e) {
    if (stalled && !o.signal?.aborted) throw new UploadClientError(0, 'stalled', { phase: sent ? 'waiting' : 'sending' });
    throw e;
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener('abort', forward);
  }
}

export interface RetryOptions {
  retries: number;
  signal?: AbortSignal;
  /** Replaces the real backoff wait (tests). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The request is safe to repeat even if the first try reached the server. */
  idempotent: boolean;
}

const realSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

export function isRetryable(e: unknown, idempotent: boolean): boolean {
  if (!(e instanceof UploadClientError)) return false;
  if (e.code === 'stalled') return idempotent || e.extra.phase === 'sending';
  if (e.code === 'network_error') return idempotent;
  return e.status >= 500 || e.status === 408 ? idempotent : false;
}

/** Runs `fn` again after retryable failures, with backoff 1 s → 8 s; a stalled request is retried at once (the first 3 times). */
export async function retrying<T>(fn: () => Promise<T>, o: RetryOptions): Promise<T> {
  const sleep = o.sleep ?? realSleep;
  for (let n = 0; ; n++) {
    try {
      return await fn();
    } catch (e) {
      if (o.signal?.aborted) throw new UploadClientError(0, 'upload_cancelled');
      if (n >= o.retries || !isRetryable(e, o.idempotent)) throw e;
      if (!(e instanceof UploadClientError && e.code === 'stalled' && n < 3)) await sleep(Math.min(8000, 1000 * 2 ** n), o.signal);
    }
  }
}

export interface ResilientRequestOptions {
  transport: Transport;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  headers?: Record<string, string> | (() => Record<string, string>);
  body?: Blob | string | FormData;
  onBytes?: (sent: number) => void;
  signal?: AbortSignal;
  /** Default 8000; 0 disables the watchdog. */
  stallMs?: number;
  /** Default 5. */
  retries?: number;
  /** Default: true for GET/PUT/DELETE, false for POST. */
  idempotent?: boolean;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** An ordinary single request (a form post, one photo) with the watchdog and safe retries. Resolves with the JSON body of a 2xx answer. */
export async function resilientRequest(o: ResilientRequestOptions): Promise<Record<string, unknown>> {
  const idempotent = o.idempotent ?? o.method !== 'POST';
  return retrying(async () => {
    const headers = typeof o.headers === 'function' ? o.headers() : (o.headers ?? {});
    const r = await attempt(o.transport, { method: o.method, url: o.url, headers, body: o.body as RequestInit2['body'], onBytes: o.onBytes, signal: o.signal }, { stallMs: o.stallMs ?? 8000, signal: o.signal });
    if (r.status < 200 || r.status >= 300) throw new UploadClientError(r.status, typeof r.json.error === 'string' ? r.json.error : 'request_failed', r.json);
    return r.json;
  }, { retries: o.retries ?? 5, signal: o.signal, sleep: o.sleep, idempotent });
}
