# Experiments log

Every entry says **how** it was measured. Nothing here has been measured on a real internet path yet.

## 2026-10-18 — connection strategies on a shaped link (simulation)

**Setup.** `npm run bench`. Real server (Express + `Staging`) on localhost; a TCP proxy (`experiments/throttle-proxy.ts`)
in front shapes the client→server direction with a cap per connection and a cap shared by all connections. One 24 MB file
of random bytes per run (fresh each time, or the server would already have it), 2 MB chunks, Node transport, progress
windows of 1 s. Single run per cell; **run-to-run noise is large** (the same cell varied by up to ±40% between runs,
e.g. "8 connections" 3.6 s, 6.2 s on identical settings), so read the shape, not the decimals.

Scenario A — *per-connection limited*: 1.5 MB/s per connection, 12 MB/s for the path (one connection cannot fill it).
Scenario B — *uplink-bound*: 12 MB/s per connection but 3 MB/s for the whole path (nothing can beat 3 MB/s).

| strategy | A (s) run 1 | A run 2 | A run 3 | B (s) run 1 | B run 2 | B run 3 |
|---|---|---|---|---|---|---|
| 1 connection | 22.3 | 18.0 | 19.4 | 12.2 | 14.1 | 25.4 |
| 2 connections | 8.8 | 9.3 | 9.9 | 8.9 | 9.5 | 9.4 |
| 4 connections | 4.8 | 5.5 | 5.7 | 8.2 | 8.2 | 8.2 |
| 8 connections | 3.5 | 3.6 | 6.2 | 8.2 | 10.4 | 8.2 |
| adaptive | 5.7 *(v0: +1 steps, start 2)* | 4.4 *(slow start, start 2)* | 5.4 *(start 4)* | 10.4 | 12.8 | 8.5 |

**What it shows**

1. **One connection is slow even when the path is not the limit.** In B a single connection reached only 0.9–2 MB/s of
   a 3 MB/s path: between chunks it idles for the request/response round trip. Two connections already fill most of it.
   (This effect is probably *stronger* on a real path with real latency; unmeasured.)
2. **In A, parallelism scales almost linearly until the path cap** (1 → 2 → 4 → 8 connections: ~19 → 9.5 → 5.5 → 3.6 s).
3. **In B, more than 2–4 connections buys nothing**, and 8 was once worse than 4 (10.4 s) — consistent with extra
   connections adding contention, but one noisy run is not proof.
4. **Adaptive**: the first versions lost clearly on a short upload (ramp-up is paid in a 5–10 s transfer). Adding slow
   start (double while each step pays) and starting at 4 connections brought it within the noise of the best fixed
   setting in both scenarios (A 5.4 s vs 3.6–6.2; B 8.5 s vs 8.2). Its value is not beating a well-chosen fixed number on a
   *known* path but being safe on an *unknown* one: it found ~6–8 connections in A and stayed at 4 in B without being told.

**Not proven / next**

- Real paths (browser → CDN → origin) have latency, loss and shaping this proxy does not model. Next: a probe page
  that uploads random data to the real endpoint with 1/2/4/8 connections and prints the same table.
- Longer files (64–100 MB) to see how much of the adaptive cost is ramp-up (expected: it shrinks as the file grows).
- Window length (1 s) vs noise; whether a smoothed rate (EWMA) steadies the decisions.
- Chunk size: 2 MB here, 4 MB in Panggung. Bigger chunks = fewer round-trip gaps but coarser retry.

## Defects found by the tests (kept so they are not reintroduced)

- Two chunks of the same file arriving at once lost one range: the per-file lock was created per request instead of being
  shared. Fixed (module-level keyed mutex); covered by *chunks arrive out of order, in parallel*.
- A server that answers an oversized chunk while the client is still sending it resets the connection, which a client sees
  as a network error. Our own client never sends above `maxChunkBytes`; hosts that expose the endpoint to others should
  expect that behaviour from clients that do.
