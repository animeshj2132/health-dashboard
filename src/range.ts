// Validates a user-chosen date range against the dates the data covers.
// Used by the page so bad input gets a message instead of being silently "fixed".

import { isValidDate } from './clean.ts';

export type RangeField = 'from' | 'to';
export type RangeCheck = { ok: true } | { ok: false; field: RangeField; message: string };

const label = (d: string) =>
  new Date(d + 'T00:00:00Z').toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

export function checkRange(from: string, to: string, bounds: { from: string; to: string }): RangeCheck {
  const covers = `Data covers ${label(bounds.from)} – ${label(bounds.to)}.`;
  if (!from) return { ok: false, field: 'from', message: 'Pick a start date.' };
  if (!to) return { ok: false, field: 'to', message: 'Pick an end date.' };
  if (!isValidDate(from)) return { ok: false, field: 'from', message: 'Start date is not a real date.' };
  if (!isValidDate(to)) return { ok: false, field: 'to', message: 'End date is not a real date.' };
  if (from > to) return { ok: false, field: 'to', message: `End date must be on or after the start date (${label(from)}).` };
  if (from < bounds.from || from > bounds.to) return { ok: false, field: 'from', message: `Start date is outside the data. ${covers}` };
  if (to < bounds.from || to > bounds.to) return { ok: false, field: 'to', message: `End date is outside the data. ${covers}` };
  return { ok: true };
}
