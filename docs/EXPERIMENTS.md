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

## 2026-10-18 — is the server (language) the limit? No: ceiling vs the real path

**Server ceiling** (`experiments/ceiling.ts`, localhost, no shaping, client and server in one Node process so this is a
*lower* bound): 256 MB in 3.97 s = **64 MB/s** with 1 connection, 3.33 s = **77 MB/s** with 4.

**Real path, measured from the owner's machine to the production VPS (fecttral.com → 72.62.126.87):**

- Connect 0.14 s, TLS 0.23 s, first byte 0.31 s (RTT ≈ 135 ms). Plain HTTP/1.1 on Apache; the domain resolves straight to
  the VPS — **no CDN in front**, so every viewer downloads from the VPS and every upload goes straight to it.
- One download of an 8.3 MB file: **2.6 MB/s** at first; minutes later the same download crawled at **~30 KB/s**. On the
  server the TCP connection to this client showed a send rate of ~84 kbit/s at rtt 134 ms while the VPS was idle
  (load average 0.00): the path, not the server, was the limit, and it varies a lot over time.
- VPS TCP congestion control: `cubic` (BBR not in `tcp_available_congestion_control`), `tcp_slow_start_after_idle=1`.

**Reading.** The server ingests ~25–2000× faster than this path delivers. Rewriting it in Rust/Go/C++ cannot shorten a
transfer that is waiting on a 0.03–2.6 MB/s path. The levers are on the path: how many connections, retrying cheaply,
sending fewer bytes, and — for downloads — a CDN/QUIC or a better congestion controller on the server.

**Not measured (needs a probe route deployed on the host):** the real *upload* path with 1/2/4/8 connections. The download
probe `experiments/probe-download.mjs` could not finish because the path degraded during the run; rerun it later.

## Defects found by the tests (kept so they are not reintroduced)

- Two chunks of the same file arriving at once lost one range: the per-file lock was created per request instead of being
  shared. Fixed (module-level keyed mutex); covered by *chunks arrive out of order, in parallel*.
- A server that answers an oversized chunk while the client is still sending it resets the connection, which a client sees
  as a network error. Our own client never sends above `maxChunkBytes`; hosts that expose the endpoint to others should
  expect that behaviour from clients that do.
