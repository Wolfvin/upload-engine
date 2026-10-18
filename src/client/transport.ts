// @WHAT: How the client puts bytes on the wire — an interface plus the browser implementations (XHR with real upload
//        progress, fetch without). A Node implementation lives in ./node.
// @PART:  client

export class UploadClientError extends Error {
  constructor(readonly status: number, readonly code: string, readonly extra: Record<string, unknown> = {}) {
    super(code);
  }
}

export interface RequestInit2 {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  headers: Record<string, string>;
  body?: Blob | string | FormData;
  /** Called with the bytes of this request's body sent so far (best effort). */
  onBytes?: (sent: number) => void;
  /** Called once the whole body has left (the request is now waiting for the answer). */
  onSent?: () => void;
  signal?: AbortSignal;
}

export interface Reply {
  status: number;
  json: Record<string, unknown>;
}

export interface Transport {
  /** True when `onBytes` reports bytes as they leave (needed for stall detection; fetch cannot). */
  readonly reportsProgress?: boolean;
  /** Resolves for any HTTP status; rejects with `UploadClientError('network_error')` when nothing came back, `upload_cancelled` on abort. */
  request(init: RequestInit2): Promise<Reply>;
}

const parse = (text: string): Record<string, unknown> => {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {}; // an HTML error page from a proxy
  }
};

export const fetchTransport: Transport = {
  async request({ method, url, headers, body, onBytes, signal }) {
    try {
      const res = await fetch(url, { method, headers, body, signal });
      onBytes?.(typeof body === 'string' ? body.length : typeof Blob !== 'undefined' && body instanceof Blob ? body.size : 0);
      return { status: res.status, json: parse(await res.text()) };
    } catch (e) {
      if (signal?.aborted) throw new UploadClientError(0, 'upload_cancelled');
      throw new UploadClientError(0, 'network_error', { cause: String(e) });
    }
  },
};

export const xhrTransport: Transport = {
  reportsProgress: true,
  request(init) {
    const { method, url, headers, body, onBytes, signal } = init;
    return new Promise<Reply>((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open(method, url);
      for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
      x.upload.onprogress = (e) => onBytes?.(e.loaded);
      x.upload.onload = () => init.onSent?.();
      x.onload = () => resolve({ status: x.status, json: parse(x.responseText) });
      x.onerror = () => reject(new UploadClientError(0, 'network_error'));
      x.onabort = () => reject(new UploadClientError(0, 'upload_cancelled'));
      signal?.addEventListener('abort', () => x.abort(), { once: true });
      if (signal?.aborted) return x.abort();
      x.send(body);
    });
  },
};

export const defaultTransport = (): Transport => (typeof XMLHttpRequest !== 'undefined' ? xhrTransport : fetchTransport);
