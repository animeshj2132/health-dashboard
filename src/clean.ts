// Turns the raw usage export into rows we can trust, and records every fix
// so the dashboard can show what was changed instead of hiding it.

import type { CleanResult, DataIssue, IssueType, UsageRow } from './types.ts';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Round-trip check: Date.parse happily turns 2026-02-30 into March 2.
export function isValidDate(s: unknown): s is string {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const t = Date.parse(s + 'T00:00:00Z');
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}

function isNonNegInt(n: unknown): n is number {
  return Number.isInteger(n) && (n as number) >= 0;
}

function isFiniteNonNeg(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

export function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  const end = new Date(to + 'T00:00:00Z');
  for (let d = new Date(from + 'T00:00:00Z'); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

function median(nums: Array<number | null>): number | null {
  const s = nums.filter((n): n is number => typeof n === 'number').sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
}

// Rows after shape validation; numeric fields other than counts are still unchecked.
interface RawRow {
  date: string;
  service: string;
  region?: unknown;
  requests: number;
  errors: number;
  p95_ms?: unknown;
  cost_usd?: unknown;
}

// True if a row's request volume and latency are within 2x of a service's medians.
function looksLike(row: RawRow, history: RawRow[]): boolean {
  const within = (v: unknown, m: number | null) =>
    typeof v === 'number' && m != null && v <= m * 2 && v >= m / 2;
  const num = (v: unknown) => (typeof v === 'number' ? v : null);
  return within(row.requests, median(history.map((h) => h.requests)))
    && within(row.p95_ms, median(history.map((h) => num(h.p95_ms))));
}

export function cleanRecords(raw: unknown): CleanResult {
  const issues: DataIssue[] = [];
  const note = (type: IssueType, row: { date?: unknown; service?: unknown } | null, detail: string, action: string) =>
    issues.push({
      type,
      date: typeof row?.date === 'string' ? row.date : null,
      service: typeof row?.service === 'string' ? row.service : null,
      detail,
      action,
    });

  // 1. Drop rows we cannot interpret at all.
  let rows: RawRow[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== 'object') { note('invalid_row', null, 'Not an object', 'dropped'); continue; }
    const r = item as Record<string, unknown>;
    if (!isValidDate(r.date)) { note('invalid_date', r, `date=${JSON.stringify(r.date)}`, 'dropped'); continue; }
    if (typeof r.service !== 'string' || !r.service.trim()) { note('missing_service', r, 'No service name', 'dropped'); continue; }
    if (!isNonNegInt(r.requests) || !isNonNegInt(r.errors)) {
      note('invalid_counts', r, `requests=${JSON.stringify(r.requests)}, errors=${JSON.stringify(r.errors)}`, 'dropped'); continue;
    }
    if (r.errors > r.requests) { note('errors_exceed_requests', r, `${r.errors} errors > ${r.requests} requests`, 'dropped'); continue; }
    rows.push({ ...r, date: r.date, service: r.service.trim(), requests: r.requests, errors: r.errors });
  }

  // 2. Exact duplicates (same values in every field).
  const seen = new Set<string>();
  rows = rows.filter((r) => {
    const key = JSON.stringify([r.date, r.service, r.region, r.requests, r.errors, r.p95_ms, r.cost_usd]);
    if (seen.has(key)) { note('duplicate_row', r, 'Exact duplicate of another row', 'removed'); return false; }
    seen.add(key);
    return true;
  });

  // 3. Service names. A name is "canonical" if it shows up on at least half the days;
  //    anything else is treated as a typo/mislabel of a canonical service.
  const allDates = [...new Set(rows.map((r) => r.date))].sort();
  const nameCounts = new Map<string, number>();
  for (const r of rows) nameCounts.set(r.service, (nameCounts.get(r.service) ?? 0) + 1);
  const canonical = new Set([...nameCounts].filter(([, n]) => n >= allDates.length / 2).map(([name]) => name));

  const good = rows.filter((r) => canonical.has(r.service));
  const odd = rows.filter((r) => !canonical.has(r.service));
  const present = new Set(good.map((r) => `${r.date}|${r.service}`));

  for (const r of odd) {
    const lower = r.service.toLowerCase();
    const match = [...canonical].find((c) => c.toLowerCase() === lower);
    if (match && !present.has(`${r.date}|${match}`)) {
      note('service_name_case', r, `"${r.service}" normalised to "${match}"`, 'renamed');
      good.push({ ...r, service: match });
      present.add(`${r.date}|${match}`);
      continue;
    }
    // Name collides with a row that already exists that day. If exactly one service
    // is missing on that date, and the values fit it, the row almost certainly belongs to it.
    const missing = [...canonical].filter((c) => !present.has(`${r.date}|${c}`));
    if (missing.length === 1 && looksLike(r, good.filter((g) => g.service === missing[0]))) {
      note('service_mislabel', r,
        `"${r.service}" clashes with an existing ${match ?? r.service} row; ${missing[0]} has no row that day and the values match its profile`,
        `relabelled to ${missing[0]}`);
      good.push({ ...r, service: missing[0] });
      present.add(`${r.date}|${missing[0]}`);
    } else {
      note('unknown_service', r, `"${r.service}" does not match a known service`, 'dropped');
    }
  }

  // 4. Field-level problems: keep the row, blank the bad value so it is excluded
  //    from that metric rather than counted as zero.
  const out: UsageRow[] = good.map((r) => {
    const row: UsageRow = {
      date: r.date, service: r.service, region: typeof r.region === 'string' ? r.region : null,
      requests: r.requests, errors: r.errors, p95_ms: null, cost_usd: null,
    };
    if (isFiniteNonNeg(r.p95_ms)) row.p95_ms = r.p95_ms;
    else note('missing_p95', row, `p95_ms=${JSON.stringify(r.p95_ms ?? null)}`, 'excluded from latency figures');
    if (isFiniteNonNeg(r.cost_usd)) row.cost_usd = r.cost_usd;
    else note('invalid_cost', row, `cost_usd=${JSON.stringify(r.cost_usd ?? null)}`, 'excluded from cost figures');
    return row;
  });

  // 5. Same service + date twice with different values: keep the first.
  const byKey = new Map<string, UsageRow>();
  for (const r of out) {
    const k = `${r.date}|${r.service}`;
    if (byKey.has(k)) note('conflicting_row', r, 'Second, different row for same service and date', 'dropped');
    else byKey.set(k, r);
  }
  const clean = [...byKey.values()].sort((a, b) => a.date.localeCompare(b.date) || a.service.localeCompare(b.service));

  // 6. Report gaps, but do not invent data.
  if (allDates.length) {
    const days = datesBetween(allDates[0], allDates[allDates.length - 1]);
    for (const s of canonical) {
      for (const d of days) {
        if (!byKey.has(`${d}|${s}`)) note('missing_day', { date: d, service: s }, 'No row for this day', 'left as a gap');
      }
    }
  }

  return { rows: clean, issues, services: [...canonical].sort() };
}
