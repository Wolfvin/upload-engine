// @WHAT: Public entry of the client side of upload-engine (browser and Node)
export { uploadPackage } from './upload';
export type { Progress, UploadFile, UploadOptions } from './upload';
export { resilientRequest } from './request';
export type { ResilientRequestOptions } from './request';
export { AdaptiveController } from './adaptive';
export type { AdaptiveOptions } from './adaptive';
export { defaultTransport, fetchTransport, UploadClientError, xhrTransport } from './transport';
export type { Reply, RequestInit2, Transport } from './transport';

/** 16-hex content id of some bytes (first 8 bytes of SHA-256) — what the server verifies finished chunked files against. */
export async function contentId(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
