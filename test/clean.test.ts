import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { cleanRecords } from '../src/clean.ts';
import { aggregate, summarize } from '../src/metrics.ts';

type Row = Record<string, unknown>;

const row = (o: Row = {}): Row => ({ date: '2026-10-01', service: 'a', region: 'x', requests: 1000, errors: 10, p95_ms: 100, cost_usd: 5, ...o });

// Two services over four days, so both names count as canonical.
const base = () => ['01', '02', '03', '04'].flatMap((d) => [
  row({ date: `2026-10-${d}`, service: 'a' }),
  row({ date: `2026-10-${d}`, service: 'b', requests: 50000, p95_ms: 40 }),
]);

test('removes exact duplicates', () => {
  const { rows, issues } = cleanRecords([...base(), row()]);
  assert.equal(rows.length, 8);
  assert.ok(issues.some((i) => i.type === 'duplicate_row'));
});

test('normalises case when it does not collide', () => {
  const data = base().filter((r) => !(r.date === '2026-10-02' && r.service === 'a'));
  data.push(row({ date: '2026-10-02', service: 'A' }));
  const { rows, issues } = cleanRecords(data);
  assert.equal(rows.filter((r) => r.service === 'a').length, 4);
  assert.ok(issues.some((i) => i.type === 'service_name_case'));
});

test('relabels a colliding name to the one service missing that day when values match it', () => {
  const data = base().filter((r) => !(r.date === '2026-10-03' && r.service === 'b'));
  data.push(row({ date: '2026-10-03', service: 'A', requests: 52000, p95_ms: 42 }));
  const { rows, issues } = cleanRecords(data);
  assert.equal(rows.filter((r) => r.service === 'a').length, 4, 'a is not double counted');
  assert.equal(rows.find((r) => r.date === '2026-10-03' && r.service === 'b')?.requests, 52000);
  assert.ok(issues.some((i) => i.type === 'service_mislabel'));
});

test('drops a colliding name when values do not fit the missing service', () => {
  const data = base().filter((r) => !(r.date === '2026-10-03' && r.service === 'b'));
  data.push(row({ date: '2026-10-03', service: 'A', requests: 999999, p95_ms: 5000 }));
  const { rows, issues } = cleanRecords(data);
  assert.equal(rows.length, 7);
  assert.ok(issues.some((i) => i.type === 'unknown_service'));
  assert.ok(issues.some((i) => i.type === 'missing_day' && i.service === 'b'));
});

test('null latency and negative cost are excluded, not treated as zero', () => {
  const data = base();
  data[0].p95_ms = null;
  data[2].cost_usd = -50;
  const { rows } = cleanRecords(data);
  const a = aggregate(rows.filter((r) => r.service === 'a'));
  assert.equal(a.p95, 100, 'average ignores the null instead of pulling it down');
  assert.equal(a.cost, 15, 'negative cost removed, not subtracted');
});

test('drops rows with impossible counts', () => {
  const { rows, issues } = cleanRecords([...base(), row({ date: '2026-10-05', errors: 5000 }), row({ date: 'oct 5' })]);
  assert.equal(rows.length, 8);
  assert.ok(issues.some((i) => i.type === 'errors_exceed_requests'));
  assert.ok(issues.some((i) => i.type === 'invalid_date'));
});

test('impossible calendar dates are rejected', () => {
  const { rows, issues } = cleanRecords([...base(), row({ date: '2026-02-30' }), row({ date: '2026-13-01' })]);
  assert.equal(rows.length, 8);
  assert.equal(issues.filter((i) => i.type === 'invalid_date').length, 2);
});

test('same service and date with different values: keeps the first and reports it', () => {
  const { rows, issues } = cleanRecords([...base(), row({ requests: 2000 })]);
  assert.equal(rows.length, 8);
  assert.equal(rows.find((r) => r.date === '2026-10-01' && r.service === 'a')?.requests, 1000);
  assert.ok(issues.some((i) => i.type === 'conflicting_row'));
});

test('numbers sent as strings are not trusted', () => {
  const data = base();
  data.push(row({ date: '2026-10-05', requests: '1000' }));
  data[0].p95_ms = '100';
  const { rows, issues } = cleanRecords(data);
  assert.equal(rows.length, 8);
  assert.ok(issues.some((i) => i.type === 'invalid_counts'));
  assert.equal(rows[0].p95_ms, null);
});

test('whitespace around service names is trimmed; blank names dropped', () => {
  const data = base();
  data[0].service = '  a ';
  const { rows, issues } = cleanRecords([...data, row({ date: '2026-10-05', service: '   ' })]);
  assert.equal(rows.filter((r) => r.service === 'a').length, 4);
  assert.ok(issues.some((i) => i.type === 'missing_service'));
});

test('garbage input does not throw', () => {
  assert.deepEqual(cleanRecords(null).rows, []);
  assert.deepEqual(cleanRecords({}).rows, []);
  const { rows, issues } = cleanRecords([null, 42, 'x', ...base()]);
  assert.equal(rows.length, 8);
  assert.equal(issues.filter((i) => i.type === 'invalid_row').length, 3);
});

test('real dataset: known rough edges are handled', () => {
  const raw = JSON.parse(fs.readFileSync(new URL('../data/service-usage.json', import.meta.url), 'utf8'));
  const { rows, issues, services } = cleanRecords(raw);
  assert.equal(services.length, 8);
  assert.equal(rows.length, 240, '8 services x 30 days, no gaps after fixes');
  const types = issues.map((i) => i.type).sort();
  assert.deepEqual(types, ['duplicate_row', 'invalid_cost', 'missing_p95', 'missing_p95', 'service_mislabel']);

  const alerts = summarize(rows, services).alerts;
  assert.ok(alerts.some((a) => a.service === 'search' && a.metric === 'p95'), 'search latency regression is flagged');
});

test('date range check: helpful errors instead of silent fixes', async () => {
  const { checkRange } = await import('../src/range.ts');
  const bounds = { from: '2026-10-01', to: '2026-10-30' };
  assert.deepEqual(checkRange('2026-10-06', '2026-10-30', bounds), { ok: true });
  const reversed = checkRange('2026-10-20', '2026-10-06', bounds);
  assert.ok(!reversed.ok && reversed.field === 'to' && /on or after/.test(reversed.message));
  const early = checkRange('2026-09-01', '2026-10-10', bounds);
  assert.ok(!early.ok && early.field === 'from' && /outside the data/.test(early.message));
  const late = checkRange('2026-10-01', '2026-11-15', bounds);
  assert.ok(!late.ok && late.field === 'to');
  assert.equal(checkRange('abc', '2026-10-10', bounds).ok, false);
  assert.equal(checkRange('2026-02-30', '2026-10-10', bounds).ok, false);
  assert.equal(checkRange('', '2026-10-10', bounds).ok, false);
});
