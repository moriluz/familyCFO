import { daysBetween, median } from './common.js';

/** 1 = every month (default), 2 = every two months, etc. */
export function scheduledInterval(item: { interval_months?: number | null }): number {
  const n = Math.trunc(Number(item.interval_months ?? 1));
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

/** Month difference between two YYYY-MM or YYYY-MM-DD values. */
export function monthsBetween(from: string, to: string): number {
  return (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12
    + Number(to.slice(5, 7)) - Number(from.slice(5, 7));
}

/**
 * Whether a scheduled item falls in `month` (YYYY-MM). Monthly items always do (within start/end).
 * Every-N-month items are due when the month offset from start_date is a non-negative multiple of the interval.
 */
export function isDueInMonth(
  item: { interval_months?: number | null; start_date?: string | null; end_date?: string | null },
  month: string,
): boolean {
  if (item.start_date && item.start_date.slice(0, 7) > month) return false;
  if (item.end_date && item.end_date.slice(0, 7) < month) return false;
  const interval = scheduledInterval(item);
  if (interval === 1) return true;
  if (!item.start_date) return false;
  const offset = monthsBetween(item.start_date, month);
  return offset >= 0 && offset % interval === 0;
}

/**
 * Infer the month interval from consecutive charge dates. A typical gap of ~60 days
 * (45–80) is every two months; otherwise monthly.
 */
export function inferIntervalMonths(dates: string[]): number {
  const unique = [...new Set(dates.map(d => d.slice(0, 10)))].sort();
  if (unique.length < 2) return 1;
  const gaps: number[] = [];
  for (let i = 1; i < unique.length; i++) gaps.push(daysBetween(unique[i - 1], unique[i]));
  const gap = median(gaps);
  if (gap >= 45 && gap <= 80) return 2;
  return 1;
}
