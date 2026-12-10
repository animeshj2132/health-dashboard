// Dashboard page. Bundled by esbuild into public/app.js.

import { checkRange } from '../src/range.ts';
import type { Alert, DailyPoint, DataIssue, IssueType, Metric, ServiceSummary, Summary } from '../src/types.ts';

// ---------- helpers ----------

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el as T;
};

// Service names and issue text come from the data file, so always escape them.
const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat('en');
const usd0 = new Intl.NumberFormat('en', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat('en', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

const fmt = {
  count: (v: number | null) => (v == null ? '—' : compact.format(v)),
  pct: (v: number | null) => (v == null ? '—' : `${(v * 100).toFixed(2)}%`),
  ms: (v: number | null) => (v == null ? '—' : `${whole.format(Math.round(v))} ms`),
  usd: (v: number | null) => (v == null ? '—' : usd0.format(v)),
  usd2: (v: number | null) => (v == null ? '—' : usd2.format(v)),
};

const parseDay = (d: string) => new Date(d + 'T00:00:00Z');
const dayLabel = (d: string, opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }) =>
  parseDay(d).toLocaleDateString('en', { ...opts, timeZone: 'UTC' });
const addDays = (d: string, n: number) => {
  const x = parseDay(d);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};

const ICONS = {
  check: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7"/></svg>',
  alert: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5 1.5 13.5h13L8 1.5Zm0 4.5v3.5m0 2v.01"/></svg>',
  trend: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m2 11 4-4 3 3 5-5m0 0h-3.5M14 5v3.5"/></svg>',
  info: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5"/><path d="M8 7.5V11m0-6v.01"/></svg>',
};

// ---------- metric config ----------

interface MetricDef {
  label: string;
  value: (d: DailyPoint) => number | null;
  fmt: (v: number | null) => string;
  axis: (v: number) => string;
  upIsBad: boolean | null; // null = neutral (more traffic is neither good nor bad)
}

const METRICS: Record<Metric, MetricDef> = {
  errorRate: { label: 'Error rate', value: (d) => d.errorRate, fmt: fmt.pct, axis: (v) => `${+(v * 100).toFixed(2)}%`, upIsBad: true },
  p95: { label: 'p95 latency', value: (d) => d.p95, fmt: fmt.ms, axis: (v) => `${whole.format(v)} ms`, upIsBad: true },
  requests: { label: 'Requests', value: (d) => d.requests, fmt: (v) => (v == null ? '—' : whole.format(v)), axis: (v) => compact.format(v), upIsBad: null },
  cost: { label: 'Cost', value: (d) => d.cost, fmt: fmt.usd2, axis: (v) => usd0.format(v), upIsBad: true },
};

// ---------- state ----------

type SortKey = 'status' | 'service' | 'requests' | 'errorRate' | 'p95' | 'cost';
type Health = 'ok' | 'warn' | 'crit';

interface State {
  service: string;
  from: string;
  to: string;
  metric: Metric;
  search: string;
  sort: SortKey;
  customOpen: boolean;
}

const state: State = { service: '', from: '', to: '', metric: 'errorRate', search: '', sort: 'status', customOpen: false };
let services: string[] = [];
let dataRange = { from: '', to: '' };
let summary: Summary | null = null;
let overview: Summary | null = null; // same range, all services: drives the picker's status dots
let health = new Map<string, Health>();

function readUrl(): void {
  const p = new URLSearchParams(location.search);
  state.service = services.includes(p.get('service') ?? '') ? (p.get('service') as string) : '';
  const from = p.get('from') ?? dataRange.from, to = p.get('to') ?? dataRange.to;
  const check = checkRange(from, to, dataRange);
  if (check.ok) [state.from, state.to] = [from, to];
  else {
    // A hand-edited link should not break the page: fall back to all data and say why.
    [state.from, state.to] = [dataRange.from, dataRange.to];
    linkError = `The date range in the link was ignored. ${check.message}`;
  }
  const m = p.get('metric');
  if (m && m in METRICS) state.metric = m as Metric;
}

let linkError = '';

function setRangeError(message: string, field?: 'from' | 'to'): void {
  const el = $('range-error');
  el.textContent = message;
  el.hidden = !message;
  for (const id of ['from', 'to'] as const) {
    $(id).setAttribute('aria-invalid', String(!!message && id === field));
  }
}

function writeUrl(): void {
  const p = new URLSearchParams();
  if (state.service) p.set('service', state.service);
  if (state.from !== dataRange.from) p.set('from', state.from);
  if (state.to !== dataRange.to) p.set('to', state.to);
  if (state.metric !== 'errorRate') p.set('metric', state.metric);
  const qs = p.toString();
  history.replaceState(null, '', qs ? `?${qs}` : location.pathname);
}

// ---------- API ----------

let inflight: AbortController | null = null;

async function api<T>(path: string, params: Record<string, string> = {}, signal?: AbortSignal): Promise<T> {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
  const res = await fetch(`/api/${path}${qs ? `?${qs}` : ''}`, { signal });
  const body = await res.json();
  if (!res.ok) throw new Error(body.errors?.join(', ') ?? res.statusText);
  return body as T;
}

async function refresh(): Promise<void> {
  inflight?.abort();
  const ctrl = (inflight = new AbortController());
  const content = $('content');
  content.classList.add('loading'); // keep the previous frame visible while loading
  writeUrl();
  renderFilters();
  try {
    const range = { from: state.from, to: state.to };
    const [scoped, all] = await Promise.all([
      api<Summary>('summary', { ...range, service: state.service }, ctrl.signal),
      state.service ? api<Summary>('summary', range, ctrl.signal) : null,
    ]);
    summary = scoped;
    overview = all ?? scoped;
    health = healthMap(overview.alerts);
    renderAll();
  } catch (e) {
    if ((e as Error).name === 'AbortError') return;
    $('attention').className = 'card attention';
    $('attention').innerHTML = `<div class="error-box">Could not load data: ${esc((e as Error).message)}</div>`;
  } finally {
    if (inflight === ctrl) content.classList.remove('loading');
  }
}

function healthMap(alerts: Alert[]): Map<string, Health> {
  const m = new Map<string, Health>();
  for (const a of alerts) if (m.get(a.service) !== 'crit') m.set(a.service, a.severity === 'high' ? 'crit' : 'warn');
  return m;
}

const healthOf = (s: string): Health => health.get(s) ?? 'ok';

function pill(h: Health): string {
  if (h === 'crit') return `<span class="pill crit">${ICONS.alert}Critical</span>`;
  if (h === 'warn') return `<span class="pill warn">${ICONS.trend}Degrading</span>`;
  return `<span class="pill ok">${ICONS.check}Healthy</span>`;
}

const pctChange = (a: number | null | undefined, b: number | null | undefined) =>
  a == null || b == null || b === 0 ? null : (a - b) / b;

function delta(change: number | null, upIsBad: boolean | null): string {
  if (change == null) return '<span class="muted">—</span>';
  const p = Math.round(change * 100);
  if (Math.abs(p) < 3) return '<span class="delta flat">≈ 0%</span>';
  const tone = upIsBad == null ? 'flat' : (p > 0) === upIsBad ? 'bad' : 'good';
  return `<span class="delta ${tone}">${p > 0 ? '▲' : '▼'} ${Math.abs(p)}%</span>`;
}

// ---------- rendering ----------

function renderAll(): void {
  if (!summary) return;
  renderAttention(summary);
  renderKpis(summary);
  renderChart();
  renderTable(summary);
  renderPicker();
}

function renderFilters(): void {
  const active = activePreset();
  for (const b of $('presets').querySelectorAll<HTMLButtonElement>('button')) {
    const days = Number(b.dataset.days);
    b.setAttribute('aria-checked', String(days === active));
  }
  $('custom-range').hidden = active !== -1;
  // Leave the user's invalid input in place while its error is showing.
  if ($('range-error').hidden || linkError) {
    $<HTMLInputElement>('from').value = state.from;
    $<HTMLInputElement>('to').value = state.to;
  }
  for (const b of $('tabs').querySelectorAll<HTMLButtonElement>('button')) {
    b.setAttribute('aria-selected', String(b.dataset.m === state.metric));
  }
  $('reset').hidden = !state.service && active === 0 && !state.search;
}

function activePreset(): number {
  if (state.customOpen) return -1;
  if (state.from === dataRange.from && state.to === dataRange.to) return 0;
  for (const n of [7, 14]) if (state.to === dataRange.to && state.from === addDays(dataRange.to, -(n - 1))) return n;
  return -1;
}

function renderAttention(s: Summary): void {
  const el = $('attention');
  const n = s.range.comparisonDays;
  const scopeName = state.service ? esc(state.service) : `All ${services.length} services`;

  if (!n) {
    el.className = 'card attention';
    el.innerHTML = `<div class="attention-head"><div class="attention-icon" style="background:var(--surface-2);color:var(--text-2)">${ICONS.info}</div>
      <div><div class="attention-title">Not enough days to compare</div>
      <div class="attention-sub">Choose a range of at least 4 days to see what is getting worse.</div></div></div>`;
    return;
  }

  const thresholds = `Flags p95 +25%, error rate +50%, cost per 1M requests +30% · last ${n} days vs the ${n} before`;
  if (!s.alerts.length) {
    el.className = 'card attention ok';
    el.innerHTML = `<div class="attention-head"><div class="attention-icon">${ICONS.check}</div>
      <div><div class="attention-title">${scopeName} ${state.service ? 'is' : 'are'} stable</div>
      <div class="attention-sub">${thresholds}</div></div></div>`;
    return;
  }

  const byService = new Map<string, Alert[]>();
  for (const a of s.alerts) byService.set(a.service, [...(byService.get(a.service) ?? []), a]);
  const count = byService.size;
  const fmtFor = (a: Alert) => (a.metric === 'p95' ? fmt.ms : a.metric === 'errorRate' ? fmt.pct : fmt.usd2);
  const region = (svc: string) => s.perService.find((p) => p.service === svc)?.region ?? '';

  el.className = 'card attention bad';
  el.innerHTML = `
    <div class="attention-head"><div class="attention-icon">${ICONS.alert}</div>
      <div><div class="attention-title">${count} service${count === 1 ? '' : 's'} need${count === 1 ? 's' : ''} attention</div>
      <div class="attention-sub">${thresholds}</div></div></div>
    <ul class="alert-list">${[...byService].map(([svc, list]) => `
      <li class="alert-row">
        ${pill(list.some((a) => a.severity === 'high') ? 'crit' : 'warn')}
        <div>
          <div><span class="alert-service">${esc(svc)}</span> <span class="muted">· ${esc(region(svc))}</span></div>
          <div class="alert-facts">${list.map((a) =>
            `<span>${esc(a.label.startsWith('p95') ? a.label : a.label[0].toUpperCase() + a.label.slice(1))} ${fmtFor(a)(a.before)} → ${fmtFor(a)(a.after)} <b>+${Math.round(a.change * 100)}%</b></span>`).join('')}</div>
        </div>
        ${state.service === svc ? '' : `<button type="button" class="btn btn-sm" data-investigate="${esc(svc)}" data-metric="${list[0].metric === 'costPerMillion' ? 'cost' : list[0].metric}">Investigate →</button>`}
      </li>`).join('')}
    </ul>`;
}

function renderKpis(s: Summary): void {
  const t = s.totals, r = s.recent, p = s.previous, n = s.range.comparisonDays;
  const vs = n ? `vs previous ${n}d` : 'no comparison';
  const card = (label: string, value: string, change: number | null, upIsBad: boolean | null, foot: string, metric: Metric) => `
    <div class="card kpi">
      <div class="kpi-label">${label}</div>
      <div class="kpi-value">${value}</div>
      <div class="kpi-foot">${n ? delta(change, upIsBad) : ''}<span>${n ? vs : ''}</span></div>
      <div class="kpi-foot">${foot}</div>
      <div class="kpi-spark">${sparkline(s.daily.map(METRICS[metric].value), 200, 32, true)}</div>
    </div>`;
  const avgPerDay = t.days ? t.requests / t.days : null;
  $('kpis').innerHTML = [
    card('Error rate', fmt.pct(t.errorRate), pctChange(r?.errorRate, p?.errorRate), true, `${fmt.count(t.errors)} failed requests`, 'errorRate'),
    card('p95 latency <abbr title="Request-weighted mean of daily p95 values. Exact percentiles need raw latency data.">ⓘ</abbr>',
      fmt.ms(t.p95), pctChange(r?.p95, p?.p95), true, 'Request-weighted daily p95', 'p95'),
    card('Requests', fmt.count(t.requests), pctChange(r?.requests, p?.requests), null, `${fmt.count(avgPerDay)} per day · ${t.days} days`, 'requests'),
    card('Cost', fmt.usd(t.cost), pctChange(r?.costPerMillion, p?.costPerMillion), true,
      `${fmt.usd2(t.costPerMillion)} per 1M requests${n ? ' (Δ per request)' : ''}`, 'cost'),
  ].join('');
}

function sparkline(values: Array<number | null>, w: number, h: number, stretch = false): string {
  const nums = values.filter((v): v is number => v != null);
  if (nums.length < 2) return '';
  const max = Math.max(...nums), min = Math.min(...nums), span = max - min || 1;
  let d = '', open = false;
  values.forEach((v, i) => {
    if (v == null) { open = false; return; }
    const x = (i / (values.length - 1)) * w;
    const y = h - 2 - ((v - min) / span) * (h - 4);
    d += `${open ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
    open = true;
  });
  const sizing = stretch ? `viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"` : `width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"`;
  return `<svg ${sizing} aria-hidden="true"><path d="${d}" fill="none" stroke="var(--series)" stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-linejoin="round"/></svg>`;
}

// ---------- chart ----------

function niceScale(max: number, ticks = 4): { top: number; step: number } {
  if (max <= 0) return { top: 1, step: 0.25 };
  const raw = max / ticks;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  return { top: Math.ceil(max / step) * step, step };
}

let chartIndex = -1;

function renderChart(): void {
  const s = summary;
  const el = $('chart');
  if (!s) return;
  const def = METRICS[state.metric];
  $('chart-title').textContent = `${def.label} per day`;
  $('chart-sub').textContent = `${state.service || 'All services'} · ${dayLabel(s.range.from)} – ${dayLabel(s.range.to)}`;

  const pts = s.daily;
  const vals = pts.map(def.value);
  const nums = vals.filter((v): v is number => v != null);
  if (!nums.length) { el.innerHTML = '<div class="empty">No data in this range.</div>'; return; }

  const W = el.clientWidth || 800, H = el.clientHeight || 300;
  const M = { l: 60, r: 14, t: 28, b: 28 };
  const iw = W - M.l - M.r, ih = H - M.t - M.b;
  const { top, step } = niceScale(Math.max(...nums));
  const n = pts.length;
  const dx = n > 1 ? iw / (n - 1) : 0;
  const x = (i: number) => M.l + (n > 1 ? i * dx : iw / 2);
  const y = (v: number) => M.t + ih - (v / top) * ih;

  // Comparison windows, so the reader can see exactly which days the deltas compare.
  let windows = '';
  const cd = s.range.comparisonDays;
  if (cd) {
    const band = (i0: number, i1: number, label: string, cls: string) => {
      const x0 = Math.max(M.l, x(i0) - dx / 2), x1 = Math.min(W - M.r, x(i1) + dx / 2);
      return `<rect class="${cls}" x="${x0}" y="${M.t}" width="${x1 - x0}" height="${ih}"/><text x="${(x0 + x1) / 2}" y="${M.t - 10}" text-anchor="middle">${label}</text>`;
    };
    const split = x(n - cd) - dx / 2;
    windows = `<g class="window">${band(n - 2 * cd, n - cd - 1, `Previous ${cd} days`, 'prior')}${band(n - cd, n - 1, `Last ${cd} days`, 'recent')}
      <line class="split" x1="${split}" x2="${split}" y1="${M.t - 4}" y2="${M.t + ih}"/></g>`;
  }

  let grid = '';
  for (let v = 0; v <= top + step / 2; v += step) {
    grid += `<line x1="${M.l}" x2="${W - M.r}" y1="${y(v)}" y2="${y(v)}"/>`;
  }
  let yLabels = '';
  for (let v = 0; v <= top + step / 2; v += step) {
    yLabels += `<text x="${M.l - 8}" y="${y(v) + 4}" text-anchor="end">${def.axis(v)}</text>`;
  }
  const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 70))));
  let xLabels = '';
  pts.forEach((p, i) => {
    if (i % every === 0) xLabels += `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${dayLabel(p.date)}</text>`;
  });

  // Gaps stay gaps: break the line on missing values instead of drawing through them.
  let line = '', area = '', seg: Array<[number, number]> = [];
  const flush = () => {
    if (!seg.length) return;
    line += seg.map(([px, py], j) => `${j ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`).join('');
    area += `M${seg[0][0].toFixed(1)},${y(0)}` + seg.map(([px, py]) => `L${px.toFixed(1)},${py.toFixed(1)}`).join('') + `L${seg[seg.length - 1][0].toFixed(1)},${y(0)}Z`;
    seg = [];
  };
  vals.forEach((v, i) => { if (v == null) flush(); else seg.push([x(i), y(v)]); });
  flush();

  const lastI = vals.reduce<number>((acc, v, i) => (v != null ? i : acc), -1);

  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(def.label)} per day">
    <defs><linearGradient id="area-grad" x1="0" x2="0" y1="0" y2="1">
      <stop offset="0" stop-color="var(--series)" stop-opacity=".18"/><stop offset="1" stop-color="var(--series)" stop-opacity="0"/>
    </linearGradient></defs>
    ${windows}
    <g class="grid">${grid}</g>
    <g class="axis">${yLabels}${xLabels}</g>
    <path class="area" d="${area}"/>
    <path class="line" d="${line}"/>
    ${lastI >= 0 ? `<circle class="marker" cx="${x(lastI)}" cy="${y(vals[lastI] as number)}" r="4"/>` : ''}
    <line class="cross" id="cross" y1="${M.t}" y2="${M.t + ih}" visibility="hidden"/>
    <circle class="marker" id="hover-dot" r="5" visibility="hidden"/>
    <rect id="hit" x="${M.l - dx / 2}" y="0" width="${iw + dx}" height="${H}" fill="transparent"/>
  </svg>`;

  const svg = el.querySelector('svg') as SVGSVGElement;
  const cross = svg.querySelector('#cross') as SVGLineElement;
  const dot = svg.querySelector('#hover-dot') as SVGCircleElement;
  const tip = $('tooltip');

  const show = (i: number, clientX?: number, clientY?: number) => {
    chartIndex = i;
    const p = pts[i], v = vals[i];
    cross.setAttribute('x1', String(x(i)));
    cross.setAttribute('x2', String(x(i)));
    cross.setAttribute('visibility', 'visible');
    if (v != null) {
      dot.setAttribute('cx', String(x(i)));
      dot.setAttribute('cy', String(y(v)));
      dot.setAttribute('visibility', 'visible');
    } else dot.setAttribute('visibility', 'hidden');

    tip.innerHTML = `<div class="tt-date">${dayLabel(p.date, { weekday: 'short', month: 'short', day: 'numeric' })}</div>
      <div class="tt-row"><span class="tt-key"><i></i>${esc(def.label)}</span><span class="tt-val">${v == null ? 'No data' : def.fmt(v)}</span></div>
      ${state.metric !== 'requests' ? `<div class="tt-row"><span class="tt-key">Requests</span><span class="tt-val">${fmt.count(p.requests)}</span></div>` : ''}`;
    tip.hidden = false;
    const box = el.getBoundingClientRect();
    const scale = box.width / W;
    const cx = clientX ?? box.left + x(i) * scale;
    const cy = clientY ?? box.top + (v != null ? y(v) : M.t) * scale;
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let left = cx + 14;
    if (left + tw > window.innerWidth - 8) left = cx - tw - 14;
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${Math.max(8, Math.min(cy - th / 2, window.innerHeight - th - 8))}px`;
  };
  const hide = () => {
    cross.setAttribute('visibility', 'hidden');
    dot.setAttribute('visibility', 'hidden');
    tip.hidden = true;
  };
  const indexAt = (clientX: number) => {
    const box = svg.getBoundingClientRect();
    const px = ((clientX - box.left) / box.width) * W;
    return Math.max(0, Math.min(n - 1, Math.round(n > 1 ? (px - M.l) / dx : 0)));
  };

  const hit = svg.querySelector('#hit') as SVGRectElement;
  hit.addEventListener('pointermove', (e) => show(indexAt(e.clientX), e.clientX, e.clientY));
  hit.addEventListener('pointerleave', hide);
  el.onkeydown = (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const next = chartIndex < 0 ? n - 1 : chartIndex + (e.key === 'ArrowRight' ? 1 : -1);
    show(Math.max(0, Math.min(n - 1, next)));
  };
  el.onblur = () => { chartIndex = -1; hide(); };
}

// ---------- table ----------

const HEALTH_RANK: Record<Health, number> = { crit: 0, warn: 1, ok: 2 };
const SORTS: Record<SortKey, (a: ServiceSummary, b: ServiceSummary) => number> = {
  status: (a, b) => HEALTH_RANK[healthOf(a.service)] - HEALTH_RANK[healthOf(b.service)] || (b.errorRate ?? 0) - (a.errorRate ?? 0),
  service: (a, b) => a.service.localeCompare(b.service),
  requests: (a, b) => b.requests - a.requests,
  errorRate: (a, b) => (b.errorRate ?? -1) - (a.errorRate ?? -1),
  p95: (a, b) => (b.p95 ?? -1) - (a.p95 ?? -1),
  cost: (a, b) => (b.cost ?? -1) - (a.cost ?? -1),
};

function renderTable(s: Summary): void {
  const q = state.search.trim().toLowerCase();
  const rows = s.perService
    .filter((p) => !q || p.service.toLowerCase().includes(q) || (p.region ?? '').toLowerCase().includes(q))
    .sort(SORTS[state.sort]);
  const n = s.range.comparisonDays;
  const total = s.perService.length;
  const plural = (k: number) => `${k} service${k === 1 ? '' : 's'}`;
  $('table-sub').textContent = `${rows.length === total ? plural(total) : `${rows.length} of ${plural(total)}`}`
    + `${n ? ` · Δ = last ${n} days vs previous ${n}` : ''} · Click a row to focus on it`;

  const th = (key: SortKey | null, label: string, cls = '') => {
    if (!key) return `<th class="${cls}" scope="col">${label}</th>`;
    const active = state.sort === key;
    return `<th class="${cls}" scope="col"${active ? ' aria-sort="descending"' : ''}><button type="button" data-sort="${key}">${label}<span class="sort">▼</span></button></th>`;
  };
  const maxErr = Math.max(...s.perService.map((p) => p.errorRate ?? 0), 0.0001);
  const metric = METRICS[state.metric];

  $<HTMLTableElement>('table').innerHTML = `
    <thead><tr>
      ${th('service', 'Service', 'l')}${th('status', 'Status', 'l')}${th('requests', 'Requests')}
      ${th('errorRate', 'Error rate')}${th(null, 'Δ')}${th('p95', 'p95')}${th(null, 'Δ')}${th('cost', 'Cost')}
      ${th(null, `${metric.label}, daily`)}
    </tr></thead>
    <tbody>${rows.map((p) => `
      <tr data-service="${esc(p.service)}" tabindex="0" class="${state.service === p.service ? 'selected' : ''}" aria-selected="${state.service === p.service}">
        <td class="l"><div class="svc"><span class="svc-name">${esc(p.service)}</span><span class="svc-region">${esc(p.region ?? '—')}</span></div></td>
        <td class="l">${pill(healthOf(p.service))}</td>
        <td>${fmt.count(p.requests)}</td>
        <td><span class="bar-cell">${fmt.pct(p.errorRate)}<span class="bar"><i style="width:${((p.errorRate ?? 0) / maxErr) * 100}%"></i></span></span></td>
        <td>${delta(p.trend?.errorRate ?? null, true)}</td>
        <td>${fmt.ms(p.p95)}</td>
        <td>${delta(p.trend?.p95 ?? null, true)}</td>
        <td>${fmt.usd(p.cost)}</td>
        <td class="spark-cell">${sparkline(p.daily.map(metric.value), 96, 24)}</td>
      </tr>`).join('') || `<tr><td colspan="9" class="no-rows">No services match “${esc(state.search)}”.</td></tr>`}
    </tbody>`;
}

// ---------- service picker ----------

let pickerActive = 0;

function pickerOptions(): string[] {
  return ['', ...services];
}

function renderPicker(): void {
  const val = $('picker-value');
  val.innerHTML = state.service
    ? `<span class="dot ${healthOf(state.service) === 'ok' ? '' : healthOf(state.service)}"></span>${esc(state.service)}`
    : 'All services';
  const region = (svc: string) => overview?.perService.find((p) => p.service === svc)?.region ?? '';
  const opts = pickerOptions();
  $('picker-list').innerHTML = opts.map((svc, i) => {
    const h = svc ? healthOf(svc) : null;
    const status = h === 'crit' ? 'critical' : h === 'warn' ? 'degrading' : 'healthy';
    return `${i === 1 ? '<li class="sep" role="presentation"></li>' : ''}
      <li role="option" id="opt-${i}" data-i="${i}" aria-selected="${svc === state.service}" class="${i === pickerActive ? 'active' : ''}">
        <span class="check">${ICONS.check}</span>
        <span style="display:inline-flex;align-items:center;gap:8px">${svc ? `<span class="dot ${h === 'ok' ? '' : h}" aria-label="${status}"></span>${esc(svc)}` : 'All services'}</span>
        <span class="meta">${svc ? esc(region(svc)) : `${services.length} services`}</span>
      </li>`;
  }).join('');
  $('picker-list').setAttribute('aria-activedescendant', `opt-${pickerActive}`);
}

function openPicker(open: boolean): void {
  const list = $('picker-list'), btn = $('picker-btn');
  list.hidden = !open;
  btn.setAttribute('aria-expanded', String(open));
  if (open) {
    pickerActive = Math.max(0, pickerOptions().indexOf(state.service));
    renderPicker();
    list.focus();
  }
}

function setService(svc: string, metric?: Metric): void {
  state.service = svc;
  if (metric) state.metric = metric;
  refresh();
}

// ---------- data quality drawer ----------

const ISSUE_LABELS: Record<IssueType, string> = {
  invalid_row: 'Unreadable row', invalid_date: 'Invalid date', missing_service: 'Missing service',
  invalid_counts: 'Invalid counts', errors_exceed_requests: 'Errors exceed requests', duplicate_row: 'Duplicate row',
  service_name_case: 'Service name casing', service_mislabel: 'Mislabelled service', unknown_service: 'Unknown service',
  missing_p95: 'Missing latency', invalid_cost: 'Invalid cost', conflicting_row: 'Conflicting rows', missing_day: 'Missing day',
};

async function loadIssues(): Promise<void> {
  const { issues } = await api<{ issues: DataIssue[] }>('data-quality');
  $('dq-count').textContent = `${issues.length} data fix${issues.length === 1 ? '' : 'es'}`;
  $('issues').innerHTML = issues.map((i) => `
    <li class="issue">
      <div class="issue-top"><span class="issue-type">${ISSUE_LABELS[i.type] ?? esc(i.type)}</span>
        <span class="issue-where">${esc([i.service, i.date && dayLabel(i.date, { month: 'short', day: 'numeric', year: 'numeric' })].filter(Boolean).join(' · '))}</span></div>
      <p class="issue-detail">${esc(i.detail)}</p>
      <span class="issue-action">${ICONS.check}${esc(i.action[0].toUpperCase() + i.action.slice(1))}</span>
    </li>`).join('') || '<li class="issue">No problems found.</li>';
}

let lastFocus: HTMLElement | null = null;
function openDrawer(open: boolean): void {
  $('dq-drawer').hidden = !open;
  $('dq-backdrop').hidden = !open;
  if (open) { lastFocus = document.activeElement as HTMLElement; $('dq-close').focus(); }
  else lastFocus?.focus();
}

// ---------- theme ----------

function toggleTheme(): void {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('theme', root.dataset.theme); } catch { /* storage may be blocked */ }
}

// ---------- events ----------

function bind(): void {
  $('presets').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-days]');
    if (!b) return;
    const days = Number(b.dataset.days);
    if (days === -1) { state.customOpen = true; renderFilters(); $('from').focus(); return; }
    state.customOpen = false;
    setRangeError('');
    state.to = dataRange.to;
    state.from = days === 0 ? dataRange.from : addDays(dataRange.to, -(days - 1));
    refresh();
  });
  const onDate = () => {
    const f = $<HTMLInputElement>('from').value, t = $<HTMLInputElement>('to').value;
    state.customOpen = true;
    const check = checkRange(f, t, dataRange);
    if (!check.ok) { setRangeError(check.message, check.field); return; } // keep showing the last valid data
    setRangeError('');
    [state.from, state.to] = [f, t];
    refresh();
  };
  $('from').addEventListener('change', onDate);
  $('to').addEventListener('change', onDate);

  $('reset').addEventListener('click', () => {
    Object.assign(state, { service: '', search: '', from: dataRange.from, to: dataRange.to, customOpen: false });
    setRangeError('');
    $<HTMLInputElement>('search').value = '';
    refresh();
  });

  $('tabs').addEventListener('click', (e) => {
    const m = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-m]')?.dataset.m as Metric | undefined;
    if (!m) return;
    state.metric = m;
    writeUrl();
    renderFilters();
    renderChart();
    if (summary) renderTable(summary);
  });

  $('search').addEventListener('input', (e) => {
    state.search = (e.target as HTMLInputElement).value;
    renderFilters();
    if (summary) renderTable(summary);
  });

  $('table').addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const sort = t.closest<HTMLButtonElement>('button[data-sort]');
    if (sort) { state.sort = sort.dataset.sort as SortKey; if (summary) renderTable(summary); return; }
    const tr = t.closest<HTMLTableRowElement>('tr[data-service]');
    if (tr) setService(state.service === tr.dataset.service ? '' : (tr.dataset.service as string));
  });
  $('table').addEventListener('keydown', (e) => {
    const tr = (e.target as HTMLElement).closest<HTMLTableRowElement>('tr[data-service]');
    if (tr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); tr.click(); }
  });

  $('attention').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-investigate]');
    if (b) setService(b.dataset.investigate as string, b.dataset.metric as Metric);
  });

  // Picker
  $('picker-btn').addEventListener('click', () => openPicker($<HTMLUListElement>('picker-list').hidden === true));
  $('picker-list').addEventListener('click', (e) => {
    const li = (e.target as HTMLElement).closest<HTMLLIElement>('li[data-i]');
    if (!li) return;
    openPicker(false);
    $('picker-btn').focus();
    setService(pickerOptions()[Number(li.dataset.i)]);
  });
  $('picker-list').addEventListener('keydown', (e) => {
    const opts = pickerOptions();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      pickerActive = (pickerActive + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length;
      renderPicker();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openPicker(false);
      $('picker-btn').focus();
      setService(opts[pickerActive]);
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      openPicker(false);
      $('picker-btn').focus();
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (!$('picker').contains(e.target as Node)) openPicker(false);
  });

  // Drawer
  $('dq-open').addEventListener('click', () => openDrawer(true));
  $('dq-close').addEventListener('click', () => openDrawer(false));
  $('dq-backdrop').addEventListener('click', () => openDrawer(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('dq-drawer').hidden) openDrawer(false);
  });

  $('theme').addEventListener('click', toggleTheme);

  // Redraw the chart at its real width so text is never scaled.
  let raf = 0;
  new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(renderChart); }).observe($('chart'));
}

// ---------- boot ----------

async function init(): Promise<void> {
  try {
    const [svc, all] = await Promise.all([api<{ services: string[] }>('services'), api<Summary>('summary')]);
    services = svc.services;
    dataRange = all.dataRange;
    for (const id of ['from', 'to']) {
      $<HTMLInputElement>(id).min = dataRange.from;
      $<HTMLInputElement>(id).max = dataRange.to;
    }
    $('data-window').textContent =
      `Usage data · ${dayLabel(dataRange.from)} – ${dayLabel(dataRange.to, { month: 'short', day: 'numeric', year: 'numeric' })} · ${services.length} services`;
    readUrl();
    state.customOpen = activePreset() === -1;
    bind();
    await refresh();
    if (linkError) { setRangeError(linkError); linkError = ''; }
    loadIssues().catch(() => { $('dq-count').textContent = 'Data fixes unavailable'; });
  } catch (e) {
    $('attention').innerHTML = `<div class="error-box">Could not reach the API: ${esc((e as Error).message)}</div>`;
  }
}

init();
