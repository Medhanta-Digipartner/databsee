// Plant time for every date and time core shows, the suite's one standard (display round 1201), on screens, printed
// reports and emails alike: "30 Nov 2026, 14:05 IST" (day without a leading zero, 3-letter month, the year always,
// 24-hour to the minute); a date alone "30 Nov 2026". India has no daylight saving, so IST is always UTC + 5:30; fixed
// month names (no browser locale, no "Sept").
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const IST_MS = 330 * 60_000;

/** A moment in plant time: "17 Nov 2026, 22:57 IST"; '' for none. `full` and `now` are kept for older callers and no
 *  longer change anything (the year is always shown). */
export function plantTime(t: string | Date | null | undefined, _full = false, _now?: Date): string {
  if (t === null || t === undefined || t === '') return '';
  const ms = new Date(t).getTime();
  if (Number.isNaN(ms)) return String(t);
  const d = new Date(ms + IST_MS);
  const h = d.getUTCHours(), m = d.getUTCMinutes();
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')} IST`;
}

/** A date: "17 Nov 2026"; '' for none. A bare calendar date ("2026-11-17", as the database sends a date column cast to
 *  text) is shown as it is, with no time-zone shift; a moment (timestamp) is shown as its plant (IST) day. */
export function plantDate(t: string | Date | null | undefined): string {
  if (t === null || t === undefined || t === '') return '';
  const m = typeof t === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(t) : null;
  if (m) return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
  const ms = new Date(t).getTime();
  if (Number.isNaN(ms)) return String(t);
  const d = new Date(ms + IST_MS);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
