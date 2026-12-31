# Benchmarking My Network

Run from the repository root on Node 24. For a short check, use

```sh
node tools/bench/main.ts --people 200 --warmup 1 --runs 3
```

For a report, use `npm run bench -- --strict --json results.json --markdown results.md`.
The command prints Markdown to stdout and progress to stderr. JSON includes the raw timed
samples in milliseconds, process RSS in bytes, machine details, the HEAD commit when readable,
and any skips or failures. A skip sets a failing exit status only with `--strict`. An error
during measurement always sets a failing status.

The API, export and backup suites share one set of contacts per database and size. A
`[setup · sqlite · 5000 people] Seeding contacts (untimed)` line on stderr marks the start of
this preparation. It can take several minutes after the import suite finishes. Import-only
runs skip this step.

Select suites with a comma-separated list, for example `--suite api,export`. The default
includes all eight. Each measurement gets two warm-ups. An explicit `--runs` overrides every
default below. The median averages the middle pair for even counts. Nearest-rank p95 equals
the maximum with fewer than 20 samples. Record the run counts and machine alongside any
published figures. Use an idle machine and the same suite selection when comparing revisions.

| Suite    | Timed runs | What the clock covers                                                                                                                                                                                      |
| -------- | ---------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| api      |         10 | Signed-in Hono GET requests through response consumption, in process without network. Covers the people page, 林 and Mivo searches, tag and due filters, one person, dashboard, organizations and review.  |
| import   |          3 | vCard 3.0 and Google CSV previews against an empty installation, then vCard apply with a new-person decision for every row. Apply writes up to 400 people per transaction.                                 |
| export   |         10 | Full consumption of each UTF-8 export stream for vCard 3.0, vCard 4.0, CSV, Google CSV and JSON.                                                                                                           |
| backup   |          3 | Full ZIP writes to disk with pictures excluded and included, then verification and restore of the illustrated ZIP. Both archives use the same 50 card records. Each front has an original and a thumbnail. |
| cards    |         10 | One primary role to SVG, rasterizing that SVG at 300 and 600 dpi, a complete role sheet PDF and a scan sheet PDF from ten stored cards.                                                                    |
| imaging  |         10 | A single pass through normalization, outline detection and perspective warp of a 3000×2250 JPEG. Synthetic scene generation loads OpenCV before timing.                                                    |
| faces    |         10 | Verified engine startup with fresh sessions each time. The last engine detects a 606×800 portrait, then detects and embeds at original size and in a padded 4096×3072 frame.                               |
| pipeline |         10 | Card creation through worker completion and checking the stored draft. Includes image preparation, real SDK calls to an immediate loopback mock and draft creation. External AI latency is excluded.       |

`--people` defaults to `1000,5000` and applies to api, import, export and backup. Records
use seed 731, invented bilingual names and example.test addresses. The seeded installation
has one to three roles per person, three tags, a due follow-up every seventh person and an
open review question every tenth. IDs and timestamps come from the product. Reported output
bytes belong to the final timed sample and can vary between runs.

SQLite uses temporary directories. Set `MYNETWORK_BENCH_PG_URL` to repeat database-backed
suites, including cards and pipeline, in disposable Postgres schemas. Use a database where
the account may create and drop schemas. Setup, seeding, test image generation, and cleanup
are outside the timers. Each import apply, restore and pipeline sample starts with a fresh
installation. A pipeline installation starts its imaging worker before timing, as the server
does when it starts.

The face engine reads local files from `models/` or `MYNETWORK_MODEL_DIR`. Missing or
damaged models cause a skip. RSS is for the entire worker process, sampled before warm-ups
and after the last timed run of each measurement. It includes native caches and allocations
retained from earlier work.

## Event-loop delay

Run `node tools/bench/imaging-delay.ts` on each revision with the same script. The parent
generates the imaging suite's 3000×2250 JPEG once. Each of five fresh Node processes
receives the JPEG before timing begins, processes it once with OpenCV cold, then processes
it ten more times back to back. The HTTP server's background warm-up is intentionally
excluded. A 10 ms interval measures the maximum excess time between ticks in each phase.
JSON on stdout includes both delays, wall time for the ten-card batch, the five samples,
their medians in milliseconds, and machine details.
