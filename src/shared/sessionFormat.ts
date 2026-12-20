const MIN_MS = 60_000;
const HR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HR_MS;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function isSameCalendarDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/**
 * Format a session timestamp for compact scannable History rows:
 * - Today: relative (`45m ago`, `2h ago`)
 * - Yesterday: `HH:mm` (paired with sticky `Yesterday` header)
 * - Earlier this year: `dd.MM. HH:mm`
 * - Previous years: `dd.MM.YYYY`
 */
export function formatSessionTime(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const nowDate = new Date(now);
  const yestDate = new Date(now - DAY_MS);
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (isSameCalendarDay(d, nowDate)) {
    const diff = Math.max(0, now - ts);
    if (diff < HR_MS) return `${Math.max(1, Math.round(diff / MIN_MS))}m ago`;
    return `${Math.round(diff / HR_MS)}h ago`;
  }
  if (isSameCalendarDay(d, yestDate)) {
    return hhmm;
  }
  if (d.getFullYear() === nowDate.getFullYear()) {
    return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}. ${hhmm}`;
  }
  return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}`;
}

export function formatExactSessionTimestamp(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatSessionDateGroup(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const today = new Date(now);
  const yest = new Date(now - DAY_MS);
  if (isSameCalendarDay(d, today)) return 'Today';
  if (isSameCalendarDay(d, yest)) return 'Yesterday';
  if (d.getFullYear() === today.getFullYear()) {
    return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  }
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

export function formatShortCwd(cwd: string): string {
  const parts = cwd.replace(/\/+$/, '').split('/').filter(Boolean);
  if (parts.length <= 2) return cwd;
  return parts.slice(-2).join('/');
}
