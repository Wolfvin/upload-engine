// @WHAT: Wire protocol shared by the server core and the client — types, defaults and byte-range arithmetic
// @SPEC: docs/PROTOCOL.md
//
// Everything here is pure (no I/O) so the same code runs in Node and in a browser.

/** Half-open byte range [start, end). */
export type Range = [start: number, end: number];

export const DEFAULTS = {
  /** Files at least this big go up as chunks; smaller ones in a single PUT. */
  chunkedFromBytes: 8 * 1024 * 1024,
  chunkBytes: 4 * 1024 * 1024,
  /** Server refuses a single chunk request above this. */
  maxChunkBytes: 16 * 1024 * 1024,
  /** An upload lock with no activity for this long is considered dead. */
  lockIdleMs: 10 * 60 * 1000,
  /** A staging folder older than this is wiped at the next begin instead of resumed. */
  staleStagingMs: 24 * 60 * 60 * 1000,
} as const;

/** What `POST {base}/begin` answers with, besides `ok`. */
export interface BeginReply {
  /** Files that are complete on the server: id → bytes. */
  have: Record<string, number>;
  /** Chunked files that are partly there: id → byte ranges already received (merged, sorted). */
  partial: Record<string, Range[]>;
  /** Total declared size of each partial file, so the client can detect a changed file under the same id. */
  partialTotal: Record<string, number>;
}

export interface ChunkReply {
  /** Bytes of this file received so far (sum of ranges). */
  received: number;
  done: boolean;
}

/** Stable error codes the server answers with (`{ ok:false, error }`). */
export const ERR = {
  uploadInProgress: 'upload_in_progress',
  uploadNotStarted: 'upload_not_started',
  fileIdInvalid: 'file_id_invalid',
  chunkInvalid: 'chunk_invalid',
  totalMismatch: 'total_mismatch',
  hashMismatch: 'hash_mismatch',
  fileRequired: 'file_required',
  tooLarge: 'too_large',
  notFound: 'not_found',
} as const;

/** File ids are short lowercase alphanumerics; real content ids are 16 hex (first 8 bytes of SHA-256). */
export const FILE_ID_RE = /^[a-z0-9]{1,16}$/;
export const CONTENT_ID_RE = /^[0-9a-f]{16}$/;

/** Adds [start,end) to a sorted, merged list and returns the new merged list. */
export function addRange(ranges: Range[], start: number, end: number): Range[] {
  if (end <= start) return ranges;
  const out: Range[] = [];
  let s = start;
  let e = end;
  let placed = false;
  for (const [a, b] of ranges) {
    if (b < s) out.push([a, b]);
    else if (a > e) {
      if (!placed) {
        out.push([s, e]);
        placed = true;
      }
      out.push([a, b]);
    } else {
      s = Math.min(s, a);
      e = Math.max(e, b);
    }
  }
  if (!placed) out.push([s, e]);
  return out;
}

export const sumRanges = (ranges: Range[]): number => ranges.reduce((n, [a, b]) => n + (b - a), 0);

export const isComplete = (ranges: Range[], total: number): boolean => ranges.length === 1 && ranges[0]![0] === 0 && ranges[0]![1] === total;

/** Byte ranges of [0,total) not covered by `ranges`, each cut into pieces of at most `chunk` bytes. */
export function missingChunks(total: number, ranges: Range[], chunk: number): Range[] {
  const out: Range[] = [];
  let cursor = 0;
  const gaps: Range[] = [];
  for (const [a, b] of ranges) {
    if (a > cursor) gaps.push([cursor, a]);
    cursor = Math.max(cursor, b);
  }
  if (cursor < total) gaps.push([cursor, total]);
  for (const [a, b] of gaps) for (let s = a; s < b; s += chunk) out.push([s, Math.min(b, s + chunk)]);
  return out;
}
