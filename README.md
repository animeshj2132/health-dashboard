# Service Health dashboard

The page an operations lead opens first: what got worse, how bad is it, and where to look.

## Run it

Requires **Node 22.18+**, which runs TypeScript directly, so the server needs no compile step.

One command, from a fresh clone:

```bash
npm start        # installs, type-checks, runs the 38 tests, builds the page, serves http://localhost:3000
```

It refuses to start if the type-check or any test fails. Other scripts:

```bash
npm run dev      # dev server: restarts on backend changes, rebuilds the page on web/ changes
npm test         # 38 tests: data cleaning, metrics, API
npm run check    # type-check + tests
```

`PORT` and `DATA_FILE` can be overridden with environment variables.

## Stack

TypeScript end to end, with no runtime dependencies.

- **Backend:** `node:http`, run by Node's built-in type stripping. The data is loaded and cleaned once at startup and aggregated in memory per request.
- **Frontend:** plain TypeScript and DOM with hand-drawn SVG charts, bundled by esbuild into `public/app.js`.
- **Shared types:** `src/types.ts` is imported by both the API and the page, so a change to the API shape breaks the type-check instead of the UI.

I left out a framework (React, Express) deliberately: one screen and four GET endpoints don't need one, and it keeps `npm start` fast.

## What's on the page

Filters sit in one row and apply to everything below them: date presets (last 7 / 14 days, all data, custom) and a service picker that shows each service's health. An invalid custom range (end before start, or outside Oct 1–30) shows an inline error and keeps your input instead of silently "fixing" it. A bad range in a shared link falls back to all data and says why. The URL keeps the filters, so a link like `?service=search&metric=p95` can be shared.

1. **Needs attention:** generated automatically. Each service's last 7 days are compared with the 7 days before (or two halves of the selected range if it is shorter than 14 days). A service is flagged when p95 rises ≥25%, error rate rises ≥50%, or cost per 1M requests rises ≥30%. A rise of twice the threshold is marked "worsening sharply". Each alert shows before → after values, not just a percentage. "Investigate" focuses the page on that service and metric.
2. **Four numbers:** error rate, p95 latency, requests, and cost (with cost per 1M requests), each with its change from the previous period. Cost is compared per request, so a busy week doesn't look like a cost problem.
3. **Daily trend chart:** switch between error rate, p95, requests and cost. The two comparison windows are shaded, so you can see which days the deltas compare. Hover (or use the arrow keys) for a crosshair and tooltip. Missing values show as gaps instead of being drawn through.
4. **Services table:** sorted worst first. Status uses an icon plus a label (Critical / Degrading / Healthy), never colour alone. It shows the 7-day change and a sparkline for the selected metric, and can be filtered by service or region. Rows are keyboard-accessible.
5. **Data quality drawer** ("5 data fixes" in the header): every fix made to the source file.

Light and dark themes follow the system setting, with a toggle in the header.

On this dataset the page leads with **search**. Its p95 went from ~225 ms to ~1,170 ms and its error rate roughly tripled over the last 10 days, while every other service is flat.

## API

| Endpoint | Returns |
|---|---|
| `GET /api/services` | canonical service names |
| `GET /api/usage?service=&from=&to=` | cleaned daily rows |
| `GET /api/summary?service=&from=&to=` | totals, previous/recent period, per-service stats, daily series, alerts |
| `GET /api/data-quality` | list of issues found and what was done with each |

Bad input (unknown service, malformed or impossible date like `2026-02-30`, `from > to`) returns `400` with a message. Non-GET methods return `405`. A range with no data returns an empty result; a range wider than the data is clamped to it.

## Rough edges in the data and what I did

All of this happens in `src/clean.ts`, which is pure and tested. Nothing is fixed silently; each fix becomes an entry shown on the page.

| Found | Decision |
|---|---|
| `payments-api` on 2026-10-12 appears twice, identical | Removed the duplicate. |
| `Payments-API` on 2026-10-19: 588k requests, 46 ms p95, $147. A real `payments-api` row also exists that day, and `web-gateway` has **no** row on 10-19 | The numbers match web-gateway's profile (~600k req, ~45 ms), not payments (~90k req, ~180 ms). Relabelled to `web-gateway`. Lowercasing the name would have doubled payments traffic that day and left a hole in web-gateway. The relabel only happens if exactly one service is missing that day **and** the row's requests and p95 are within 2× of that service's medians; otherwise the row is dropped and reported. |
| `p95_ms: null` for media-resize (10-05) and auth-api (10-15) | Kept the row (requests/errors are fine). Excluded it from latency figures instead of treating it as 0. |
| `cost_usd: -130.28` for search on 10-09 | Probably a refund/credit or a sign error, but I can't tell which. Excluded from cost totals instead of subtracting it or guessing `abs()`. |
| Also guarded against (not present in this file) | invalid dates, non-integer or negative counts, errors > requests, conflicting rows for the same service+day, missing days (reported as gaps, never filled in). |

Weekend traffic dips (~40% lower on Sat/Sun) are real patterns, not errors, so I left them alone. Comparing 7-day windows keeps them from causing false alerts.

**About the p95 figure:** percentiles can't be averaged exactly. The p95 shown for a range is a request-weighted mean of the daily p95s, and the label says so. With raw latency histograms you'd compute the real one.

## How I checked it

- Profiled the raw file first (counts per service/day, nulls, negatives, duplicates) before writing any cleaning code.
- `test/clean.test.ts`: each cleaning rule on small fixtures, including the case where a relabel should *not* happen, plus a test on the real file asserting exactly the 5 expected issues, 240 rows (8 × 30, no gaps), and that the search regression is flagged.
- `test/clean.test.ts` also covers impossible dates, conflicting rows, numbers sent as strings, blank names and garbage input.
- `test/metrics.test.ts`: error rate is total errors / total requests (not an average of daily rates), weighted p95, no NaN on empty data, alert thresholds (flat → none, small rise → none, traffic growth alone → no cost alert), short ranges, gaps.
- `test/api.test.ts`: every endpoint, filter combinations, single-day / empty / huge ranges, 400s on bad input, 404, 405, path traversal, and a clear startup error when the data file is missing or invalid.
- Probing the API by hand found three bugs that the tests now cover: `2026-02-30` was accepted (JS `Date` rolls it into March), POST was accepted, and a 200-year range built about 73k empty days.
- `src/range.ts` holds the date-range check the page uses, with its own test (reversed range, out-of-range, impossible or empty dates).
- `tsc --noEmit` in strict mode over the server, page and tests.
- Opened the page in a browser and clicked through it in light and dark mode: the picker, Investigate, the chart crosshair, metric tabs, presets, and links that keep filters. That's how I found and fixed a CSS bug that showed hidden panels, and a custom range picked in reverse being silently swapped instead of reported. I haven't tested the phone layout on a real device; the breakpoints are in the CSS.

## What I'd change next

- **Alerting is threshold-on-percent-change**, which is noisy for low-traffic services and blind to slow drift. With more history I'd use a baseline per service and weekday (e.g. median ± k·MAD) and require the problem to last more than one day before flagging.
- Treat the negative cost as a question for whoever owns billing data rather than a decision I make in code. A "needs confirmation" state for data-quality items would make that explicit.
- Show alerts in absolute terms too ("+800 ms"), plus the region, so it's clear what to do next.
- No automated browser test for the page yet; I'd add one Playwright test covering the picker, Investigate and the date range.
- The data is loaded into memory at startup. Fine for 241 rows; for real data I'd put it in SQLite/Postgres and push the aggregation into SQL.

## Layout

```
server.ts          HTTP server: API + static files (node:http)
src/types.ts       types shared by API and page
src/clean.ts       validation, dedupe, name fixes, issue log
src/metrics.ts     aggregation, period comparison, alerts
src/range.ts       date-range validation used by the page
web/main.ts        the page: state, filters, chart, table, drawer
public/            index.html, styles.css (app.js is built, git-ignored)
test/              node:test suites (.ts)
data/              the provided service-usage.json
```
