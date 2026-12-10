import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, pctChange, summarize, findAlerts } from '../src/metrics.ts';
import type { UsageRow } from '../src/types.ts';

const day = (d: number): string => `2026-10-${String(d).padStart(2, '0')}`;
const row = (d: number, o: Partial<UsageRow> = {}): UsageRow => ({ date: day(d), service: 's', region: 'x', requests: 1000, errors: 10, p95_ms: 100, cost_usd: 10, ...o });

test('aggregate on no rows returns nulls, not NaN', () => {
  const a = aggregate([]);
  assert.equal(a.requests, 0);
  for (const k of ['errorRate', 'p95', 'cost', 'costPerMillion'] as const) assert.equal(a[k], null, k);
});

test('error rate is total errors / total requests, not an average of daily rates', () => {
  const a = aggregate([row(1, { requests: 100, errors: 50 }), row(2, { requests: 900, errors: 0 })]);
  assert.equal(a.errorRate, 0.05); // averaging daily rates would wrongly give 25%
});

test('p95 is weighted by requests', () => {
  const a = aggregate([row(1, { requests: 900, p95_ms: 100 }), row(2, { requests: 100, p95_ms: 1000 })]);
  assert.equal(a.p95, 190);
});

test('pctChange handles zero and missing baselines', () => {
  assert.equal(pctChange(2, 1), 1);
  assert.equal(pctChange(1, 0), null);
  assert.equal(pctChange(null, 1), null);
  assert.equal(pctChange(1, null), null);
});

test('flat data raises no alerts', () => {
  const rows = Array.from({ length: 14 }, (_, i) => row(i + 1));
  assert.deepEqual(findAlerts(rows, ['s'], day(1), day(14)), []);
});

test('a latency jump in the last 7 days is flagged, with severity', () => {
  const rows = Array.from({ length: 14 }, (_, i) => row(i + 1, { p95_ms: i >= 7 ? 300 : 100 }));
  const [a] = findAlerts(rows, ['s'], day(1), day(14));
  assert.equal(a.metric, 'p95');
  assert.equal(a.change, 2);
  assert.equal(a.severity, 'high');
});

test('a small rise under the threshold is not flagged', () => {
  const rows = Array.from({ length: 14 }, (_, i) => row(i + 1, { p95_ms: i >= 7 ? 120 : 100 }));
  assert.deepEqual(findAlerts(rows, ['s'], day(1), day(14)), []);
});

test('cost alert uses cost per request, so more traffic alone does not alert', () => {
  const rows = Array.from({ length: 14 }, (_, i) => row(i + 1, i >= 7 ? { requests: 2000, errors: 20, cost_usd: 20 } : {}));
  assert.deepEqual(findAlerts(rows, ['s'], day(1), day(14)), []);
});

test('ranges shorter than 14 days compare halves; under 4 days, no comparison', () => {
  const rows = Array.from({ length: 6 }, (_, i) => row(i + 1, { p95_ms: i >= 3 ? 300 : 100 }));
  assert.equal(summarize(rows, ['s'], { from: day(1), to: day(6) }).range.comparisonDays, 3);
  assert.equal(summarize(rows, ['s'], { from: day(1), to: day(3) }).range.comparisonDays, null);
  assert.deepEqual(findAlerts(rows, ['s'], day(1), day(3)), []);
});

test('a missing day appears as a gap in the daily series', () => {
  const rows = [row(1), row(3)];
  const s = summarize(rows, ['s'], { from: day(1), to: day(3) });
  assert.equal(s.daily.length, 3);
  assert.equal(s.daily[1].requests, 0);
  assert.equal(s.daily[1].errorRate, null);
});
