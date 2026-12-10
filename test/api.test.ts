import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { server } from '../server.ts';
import type { Alert, UsageRow } from '../src/types.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

let base = '';
test.before(() => new Promise<void>((resolve) => server.listen(0, () => {
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  resolve();
})));
test.after(() => server.close());

const get = async (p: string, opts?: RequestInit): Promise<{ status: number; body: any; headers: Headers }> => {
  const r = await fetch(base + p, opts);
  const text = await r.text();
  let body: unknown = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, headers: r.headers };
};

test('GET /api/services lists the 8 canonical services, no mislabelled names', async () => {
  const { status, body } = await get('/api/services');
  assert.equal(status, 200);
  assert.equal(body.services.length, 8);
  assert.ok(!body.services.includes('Payments-API'));
});

test('GET /api/data-quality returns every issue with an action', async () => {
  const { status, body } = await get('/api/data-quality');
  assert.equal(status, 200);
  assert.equal(body.issues.length, 5);
  for (const i of body.issues) assert.ok(i.type && i.action, JSON.stringify(i));
});

test('GET /api/usage: cleaned rows, filters combine', async () => {
  assert.equal((await get('/api/usage')).body.rows.length, 240);
  assert.equal((await get('/api/usage?service=payments-api')).body.rows.length, 30, 'duplicate and mislabelled rows not counted');
  assert.equal((await get('/api/usage?service=web-gateway')).body.rows.length, 30, 'relabelled row fills the gap');
  const { body } = await get('/api/usage?service=search&from=2026-10-10&to=2026-10-12');
  assert.deepEqual(body.rows.map((r: UsageRow) => r.date), ['2026-10-10', '2026-10-11', '2026-10-12']);
});

test('GET /api/usage: only from, or only to', async () => {
  assert.equal((await get('/api/usage?from=2026-10-30')).body.rows.length, 8);
  assert.equal((await get('/api/usage?to=2026-10-01')).body.rows.length, 8);
});

test('GET /api/summary filters by service and date range', async () => {
  const { status, body } = await get('/api/summary?service=search&from=2026-10-20&to=2026-10-30');
  assert.equal(status, 200);
  assert.equal(body.perService.length, 1);
  assert.equal(body.totals.days, 11);
  assert.equal(body.daily.length, 11);
  assert.ok(body.alerts.length > 0);
});

test('GET /api/summary with no filters flags only search', async () => {
  const { body } = await get('/api/summary');
  assert.deepEqual([...new Set(body.alerts.map((a: Alert) => a.service))], ['search']);
  assert.equal(body.range.comparisonDays, 7);
});

test('GET /api/summary for a single day: totals but no comparison or alerts', async () => {
  const { body } = await get('/api/summary?from=2026-10-05&to=2026-10-05');
  assert.equal(body.totals.days, 1);
  assert.equal(body.range.comparisonDays, null);
  assert.deepEqual(body.alerts, []);
});

test('GET /api/summary for a range with no data returns an empty result, not an error', async () => {
  const { status, body } = await get('/api/summary?from=2027-01-01&to=2027-01-31');
  assert.equal(status, 200);
  assert.equal(body.totals.requests, 0);
  assert.equal(body.totals.errorRate, null, 'no division by zero');
  assert.deepEqual(body.daily, []);
});

test('GET /api/summary clamps a huge range to the data', async () => {
  const { body } = await get('/api/summary?from=1900-01-01&to=2100-12-31');
  assert.equal(body.daily.length, 30);
  assert.deepEqual([body.range.from, body.range.to], ['2026-10-01', '2026-10-30']);
});

test('empty query params are ignored', async () => {
  const { status, body } = await get('/api/summary?service=&from=&to=');
  assert.equal(status, 200);
  assert.equal(body.perService.length, 8);
});

test('rejects bad input with 400 and a message', async () => {
  const bad = [
    '/api/summary?service=nope',
    '/api/summary?service=Search',                    // case-sensitive: canonical names only
    '/api/summary?from=10/01/2026',
    '/api/summary?from=2026-13-45',                   // impossible month/day
    '/api/summary?from=2026-02-30',                   // JS Date would roll this into March
    '/api/usage?to=yesterday',
    '/api/summary?from=2026-10-20&to=2026-10-01',
  ];
  for (const p of bad) {
    const { status, body } = await get(p);
    assert.equal(status, 400, p);
    assert.ok(body.errors.length > 0, p);
  }
});

test('unknown API route is a JSON 404', async () => {
  const { status, body } = await get('/api/nope');
  assert.equal(status, 404);
  assert.deepEqual(body.errors, ['not found']);
});

test('non-GET methods are rejected with 405', async () => {
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const r = await get('/api/services', { method });
    assert.equal(r.status, 405, method);
    assert.equal(r.headers.get('allow'), 'GET, HEAD');
  }
});

test('serves the page, and does not serve files outside public/', async () => {
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  for (const p of ['/../server.js', '/%2e%2e/server.js', '/..%2fserver.js', '/%2e%2e%2fdata%2fservice-usage.json']) {
    assert.equal((await get(p)).status, 404, p);
  }
});

test('server exits with a clear message when the data file is missing or invalid', () => {
  for (const file of ['does-not-exist.json', path.join(ROOT, 'README.md')]) {
    const r = spawnSync(process.execPath, ['server.ts'], {
      cwd: ROOT, env: { ...process.env, DATA_FILE: file, PORT: '0' }, timeout: 5000,
    });
    assert.equal(r.status, 1, file);
    assert.match(r.stderr.toString(), /Could not load/);
  }
});
