export type LastOrderedFilter = 'all' | 'history' | 'none';

export function dateForLastOrdered(value: string | undefined): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null;
}

export function formatLastOrdered(value: string | undefined): string {
  const date = dateForLastOrdered(value);
  return date ? new Intl.DateTimeFormat('en-AU', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(date) : 'No request history';
}

export function matchesLastOrdered(value: string | undefined, filter: LastOrderedFilter, from: string, to: string): boolean {
  const date = dateForLastOrdered(value);
  if (filter === 'none') return !date;
  if (!date) return filter === 'all' && !from && !to;
  return (!from || value! >= from) && (!to || value! <= to);
}

export function compareLastOrdered(a: string | undefined, b: string | undefined, direction: 'asc' | 'desc'): number {
  const first = dateForLastOrdered(a), second = dateForLastOrdered(b);
  if (!first || !second) return first ? -1 : second ? 1 : 0;
  return (first.getTime() - second.getTime()) * (direction === 'asc' ? 1 : -1);
}
