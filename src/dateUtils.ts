export interface SundayOption {
  isoDate: string; // e.g. "2027-01-03"
  label: string;   // e.g. "Jan 03"
}

export interface ZonedDateParts {
  year: number;
  month: number; // 1-12
  day: number;   // 1-31
  weekday: number; // 0 (Sun) - 6 (Sat)
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_FULL = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/**
 * Extracts calendar date parts in the target IANA timezone regardless of host OS timezone.
 */
export function getZonedDateParts(timezone: string, now: Date = new Date()): ZonedDateParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  });

  const parts = formatter.formatToParts(now);
  const getPart = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';

  const year = Number(getPart('year'));
  const month = Number(getPart('month'));
  const day = Number(getPart('day'));
  const weekday = WEEKDAY_MAP[getPart('weekday')];

  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day) || weekday === undefined) {
    throw new Error(`Failed to resolve zoned date parts for timezone: ${timezone}`);
  }

  return { year, month, day, weekday };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatIsoDate(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

export function formatMonthYear(year: number, month: number): string {
  return `${year}-${pad2(month)}`;
}

export function formatShortDateLabel(month: number, day: number): string {
  return `${MONTH_ABBR[month - 1]} ${pad2(day)}`;
}

export function getMonthTitle(monthYear: string): string {
  const [yearStr, monthStr] = monthYear.split('-');
  const monthIdx = Number(monthStr) - 1;
  return `${MONTH_FULL[monthIdx] ?? monthStr} ${yearStr}`;
}

/**
 * Returns the YYYY-MM string for the upcoming month relative to the given timezone.
 */
export function getNextMonthYear(timezone: string, now: Date = new Date()): string {
  const { year, month } = getZonedDateParts(timezone, now);
  if (month === 12) {
    return formatMonthYear(year + 1, 1);
  }
  return formatMonthYear(year, month + 1);
}

/**
 * Returns the YYYY-MM string for the current month in the given timezone.
 */
export function getCurrentMonthYear(timezone: string, now: Date = new Date()): string {
  const { year, month } = getZonedDateParts(timezone, now);
  return formatMonthYear(year, month);
}

/**
 * Computes all Sunday dates for a given YYYY-MM month in chronological order.
 */
export function getSundaysForMonth(monthYear: string): SundayOption[] {
  const match = /^(\d{4})-(\d{2})$/.exec(monthYear);
  if (!match) {
    throw new Error(`Invalid monthYear format (expected YYYY-MM): ${monthYear}`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) {
    throw new Error(`Invalid month in monthYear: ${monthYear}`);
  }

  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const sundays: SundayOption[] = [];

  for (let day = 1; day <= daysInMonth; day++) {
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    if (weekday === 0) {
      sundays.push({
        isoDate: formatIsoDate(year, month, day),
        label: formatShortDateLabel(month, day),
      });
    }
  }

  return sundays;
}

/**
 * Returns the upcoming Sunday (or today if today is Sunday) in the target timezone.
 */
export function getUpcomingSunday(
  timezone: string,
  now: Date = new Date(),
): SundayOption & { monthYear: string } {
  const { year, month, day, weekday } = getZonedDateParts(timezone, now);
  const daysUntilSunday = weekday === 0 ? 0 : 7 - weekday;

  const target = new Date(Date.UTC(year, month - 1, day + daysUntilSunday));
  const targetYear = target.getUTCFullYear();
  const targetMonth = target.getUTCMonth() + 1;
  const targetDay = target.getUTCDate();

  return {
    isoDate: formatIsoDate(targetYear, targetMonth, targetDay),
    label: formatShortDateLabel(targetMonth, targetDay),
    monthYear: formatMonthYear(targetYear, targetMonth),
  };
}
