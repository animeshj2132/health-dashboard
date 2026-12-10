import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanRecords, isValidDate } from './src/clean.ts';
import { filterRows, summarize } from './src/metrics.ts';
import type { CleanResult, Query } from './src/types.ts';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = process.env.DATA_FILE || path.join(ROOT, 'data', 'service-usage.json');
const PORT = Number(process.env.PORT) || 3000;
const PUBLIC = path.join(ROOT, 'public');

// Load and clean once at startup; the dataset is small and static.
function loadData(file: string): CleanResult {
  try {
    return cleanRecords(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (err) {
    console.error(`Could not load ${file}: ${(err as Error).message}`);
    process.exit(1);
  }
}
const { rows, issues, services } = loadData(DATA_FILE);

function parseQuery(url: URL): { q: Query; errors: string[] } {
  const q = Object.fromEntries(url.searchParams);
  const errors: string[] = [];
  if (q.service && !services.includes(q.service)) errors.push(`unknown service "${q.service}"`);
  for (const k of ['from', 'to'] as const) {
    if (q[k] && !isValidDate(q[k])) errors.push(`${k} must be a real date in YYYY-MM-DD format`);
  }
  if (q.from && q.to && q.from > q.to) errors.push('from must be before to');
  return { q: { service: q.service || undefined, from: q.from || undefined, to: q.to || undefined }, errors };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
};

export const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end();
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    const { q, errors } = parseQuery(url);
    if (errors.length) return sendJson(res, 400, { errors });
    switch (url.pathname) {
      case '/api/services': return sendJson(res, 200, { services });
      case '/api/usage': return sendJson(res, 200, { rows: filterRows(rows, q) });
      case '/api/summary': return sendJson(res, 200, summarize(rows, services, q));
      case '/api/data-quality': return sendJson(res, 200, { issues });
      default: return sendJson(res, 404, { errors: ['not found'] });
    }
  }

  const file = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname);
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    res.end(buf);
  });
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => {
    console.log(`Loaded ${rows.length} rows, ${issues.length} data issues handled`);
    console.log(`Dashboard: http://localhost:${PORT}`);
  });
}
