# Performance

These are results from **one computer, with everything on it**: the host, the clients and the browser
talk over the local network interface. They show what Quire itself costs. Over a real network, add the
time the network takes. Other computers will give other numbers.

Measure yours with Node 22.12 or later, after `npm ci`:

```bash
npm run benchmark
```

It builds Quire, uses temporary vaults, takes about a minute, and saves the raw numbers with the
commit, Node version and machine in `benchmark-results/`. The browser times need Chromium from
`npx playwright install chromium`, and are left out without it.

## Results

2026-12-28, the code this page was added with, Node 24.14.1, Apple M5 with 10 cores and 16 GB,
macOS 26. Two runs, one after the other, shown as **first / second**. Times are in milliseconds, and
each is the median unless it says otherwise.

### One person's edit, until another client has it

A 10 KB document, with the clients taking turns to type. 375 edits for each row in each run.

| Clients | Median | 95th percentile |
|---|---|---|
| 2 | 0.47 / 0.46 | 0.78 / 0.76 |
| 10 | 0.61 / 0.72 | 1.14 / 1.29 |
| 25 | 0.98 / 1.08 | 2.12 / 2.38 |

### Opening a document

"Content received" is a bare client from connecting to having all the text. "Shown in Chromium" is a
first visit with nothing cached, from asking for the page to seeing the text, connected and live.

| Document | Content received | Shown in Chromium |
|---|---|---|
| 10 KB | 0.68 / 0.70 | 121 / 121 |
| 100 KB | 0.94 / 0.79 | 145 / 144 |
| 1 MB | 3.52 / 2.76 | 289 / 288 |

### Memory of the host

Documents of 4 KB, all loaded, with nobody connected.

| Documents | Whole process | JavaScript heap | Time to start |
|---|---|---|---|
| 1 | 100 MB / 101 MB | 17 MB / 17 MB | 16 / 17 |
| 100 | 105 MB / 104 MB | 18 MB / 18 MB | 44 / 38 |
| 1,000 | 135 MB / 135 MB | 25 MB / 25 MB | 202 / 214 |

### What agent limits cost

An agent's edit, until a person's client has it. With no limits the host skips the check on a copy of
the document. With a locked section or in propose-only mode it copies the document for every agent
edit, so the cost grows with the document. People's edits are never checked this way. See
[How agent limits work](./agent-limits.md).

| Document | No limits | One locked section | Propose-only |
|---|---|---|---|
| 10 KB | 0.46 / 0.63 | 0.92 / 1.27 | 1.14 / 1.77 |
| 100 KB | 0.51 / 0.54 | 1.34 / 1.30 | 1.30 / 1.47 |
| 1 MB | 0.44 / 0.46 | 3.68 / 3.47 | 2.74 / 2.75 |

## How far to trust these

- **The two runs broadly agree.** Browser times and memory differ by about 1%, and edits between people
  by up to 17%. The least steady are the smallest: agent edits on a 10 KB document differ by up to
  55%, or 0.6 ms. Do not read anything into differences below about a millisecond.
- **Every client shares one process**, which reads their messages in turn. With 25 clients, some of the
  time is the benchmark's own.
- **The first connection to a new host is slower**, about 6 ms for a small document, because Node has not
  warmed up. The medians hide that; the raw numbers and the ranges the command prints do not.
- **Documents are new.** One with a long editing history holds more than its text, and will be larger
  and slower than these.
- **Not measured:** a real network, phones, Windows and Linux, many agents at once, and long sessions.

Nothing in CI fails on these numbers, since a shared runner is not steady enough to judge them.
