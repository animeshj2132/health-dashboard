// Aggregations used by the API. All functions take cleaned rows.

import { datesBetween } from './clean.ts';
import type { Aggregate, Alert, AlertMetric, DailyPoint, Query, ServiceSummary, Summary, UsageRow } from './types.ts';

export function filterRows(rows: UsageRow[], { service, from, to }: Query = {}): UsageRow[] {
  return rows.filter((r) =>
    (!service || r.service === service) && (!from || r.date >= from) && (!to || r.date <= to));
}

// p95s cannot be averaged exactly, so we use a request-weighted mean of the
// daily p95 values as an approximation and label it as such in the UI.
export function aggregate(rows: UsageRow[]): Aggregate {
  let requests = 0, errors = 0, cost = 0, latW = 0, latN = 0, costDays = 0;
  for (const r of rows) {
    requests += r.requests;
    errors += r.errors;
    if (r.cost_usd != null) { cost += r.cost_usd; costDays++; }
    if (r.p95_ms != null) { latW += r.p95_ms * r.requests; latN += r.requests; }
  }
  return {
    requests,
    errors,
    errorRate: requests ? errors / requests : null,
    p95: latN ? latW / latN : null,
    cost: costDays ? cost : null,
    costPerMillion: requests && costDays ? (cost / requests) * 1e6 : null,
    days: new Set(rows.map((r) => r.date)).size,
  };
}

export function pctChange(now: number | null | undefined, before: number | null | undefined): number | null {
  if (now == null || before == null || before === 0) return null;
  return (now - before) / before;
}

interface Window { recent: string[]; prior: string[]; n: number }

// Compare the last N days of the window with the N days before it.
function splitWindow(from: string, to: string): Window | null {
  const days = datesBetween(from, to);
  const n = Math.min(7, Math.floor(days.length / 2));
  if (n < 2) return null;
  return { recent: days.slice(-n), prior: days.slice(-2 * n, -n), n };
}

const THRESHOLDS: Record<AlertMetric, number> = { p95: 0.25, errorRate: 0.5, costPerMillion: 0.3 };

const CHECKS: Array<[AlertMetric, string, (v: number) => string]> = [
  ['p95', 'p95 latency', (v) => `${Math.round(v)} ms`],
  ['errorRate', 'error rate', (v) => `${(v * 100).toFixed(2)}%`],
  ['costPerMillion', 'cost per 1M requests', (v) => `$${v.toFixed(2)}`],
];

export function findAlerts(rows: UsageRow[], services: string[], from: string, to: string): Alert[] {
  const win = splitWindow(from, to);
  if (!win) return [];
  const alerts: Alert[] = [];
  for (const s of services) {
    const mine = rows.filter((r) => r.service === s);
    const recent = aggregate(mine.filter((r) => win.recent.includes(r.date)));
    const prior = aggregate(mine.filter((r) => win.prior.includes(r.date)));
    for (const [key, label, fmt] of CHECKS) {
      const before = prior[key], after = recent[key];
      const change = pctChange(after, before);
      const limit = THRESHOLDS[key];
      if (change != null && before != null && after != null && change >= limit) {
        alerts.push({
          service: s, metric: key, label, change, before, after,
          severity: change >= limit * 2 ? 'high' : 'medium',
          message: `${s}: ${label} up ${Math.round(change * 100)}% (${fmt(before)} → ${fmt(after)}), last ${win.n} days vs previous ${win.n}`,
        });
      }
    }
  }
  return alerts.sort((a, b) => b.change - a.change);
}

export function summarize(allRows: UsageRow[], services: string[], query: Query = {}): Summary {
  const { service } = query;
  const dates = allRows.map((r) => r.date).sort();
  const dataRange = { from: dates[0] ?? '', to: dates[dates.length - 1] ?? '' };

  // Clamp to the data we have, so a wide range does not produce thousands of empty days.
  let from = query.from, to = query.to;
  if (!from || from < dataRange.from) from = dataRange.from;
  if (!to || to > dataRange.to) to = dataRange.to;
  if (!dates.length || from > to) {
    return { range: { from, to, comparisonDays: null }, dataRange, totals: aggregate([]), recent: null, previous: null,
      perService: [], daily: [], alerts: [], note: 'No data in the requested range' };
  }

  const scoped = filterRows(allRows, { service, from, to });
  const scopeServices = service ? [service] : services;

  const win = splitWindow(from, to);
  const inRecent = (r: UsageRow) => !!win && win.recent.includes(r.date);
  const inPrior = (r: UsageRow) => !!win && win.prior.includes(r.date);

  const perService: ServiceSummary[] = scopeServices.map((s) => {
    const mine = scoped.filter((r) => r.service === s);
    const rec = aggregate(mine.filter(inRecent));
    const pri = aggregate(mine.filter(inPrior));
    return {
      service: s,
      region: mine[0]?.region ?? null,
      ...aggregate(mine),
      trend: win ? {
        p95: pctChange(rec.p95, pri.p95),
        errorRate: pctChange(rec.errorRate, pri.errorRate),
        requests: pctChange(rec.requests, pri.requests),
      } : null,
      daily: mine.map((r): DailyPoint => ({
        date: r.date, errorRate: r.requests ? r.errors / r.requests : null, p95: r.p95_ms, requests: r.requests, cost: r.cost_usd,
      })),
    };
  });

  const daily: DailyPoint[] = datesBetween(from, to).map((d) => {
    const a = aggregate(scoped.filter((r) => r.date === d));
    return { date: d, requests: a.requests, errorRate: a.errorRate, p95: a.p95, cost: a.cost };
  });

  return {
    range: { from, to, comparisonDays: win?.n ?? null },
    dataRange,
    totals: aggregate(scoped),
    recent: win ? aggregate(scoped.filter(inRecent)) : null,
    previous: win ? aggregate(scoped.filter(inPrior)) : null,
    perService,
    daily,
    alerts: findAlerts(scoped, scopeServices, from, to),
  };
}
