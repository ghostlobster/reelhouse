/**
 * The modified-date range chosen anywhere in the UI. It applies to browsing, folder downloads,
 * Sync Missing and the Date Range Download modal, and is remembered across tabs and reloads.
 */
export interface DateRangeSelection {
  startDate: Date | null;
  endDate: Date | null;
  /** Preset button that produced the range: all, checkpoint, 24h, 7d, 30d, 90d or custom */
  preset: string;
}

export const NO_DATE_RANGE: DateRangeSelection = { startDate: null, endDate: null, preset: 'all' };

const STORAGE_KEY = 'reelhouse.dateRange';

const RELATIVE_PRESETS: Record<string, number> = {
  '24h': 24 * 3600000,
  '7d': 7 * 86400000,
  '30d': 30 * 86400000,
  '90d': 90 * 86400000,
};

/** Range for a "last N" preset, ending now */
export function relativeRange(preset: string): DateRangeSelection | null {
  const span = RELATIVE_PRESETS[preset];
  if (!span) return null;
  const now = Date.now();
  return { startDate: new Date(now - span), endDate: new Date(now), preset };
}

export function loadDateRange(): DateRangeSelection {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return NO_DATE_RANGE;
    const saved = JSON.parse(raw);
    // "Last 7 days" should still mean the last 7 days after a reload
    const relative = relativeRange(saved.preset);
    if (relative) return relative;
    return {
      startDate: typeof saved.startDate === 'number' ? new Date(saved.startDate) : null,
      endDate: typeof saved.endDate === 'number' ? new Date(saved.endDate) : null,
      preset: typeof saved.preset === 'string' ? saved.preset : 'custom',
    };
  } catch {
    return NO_DATE_RANGE;
  }
}

export function saveDateRange(range: DateRangeSelection): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        startDate: range.startDate?.getTime() ?? null,
        endDate: range.endDate?.getTime() ?? null,
        preset: range.preset,
      })
    );
  } catch {}
}

/** "start → end" for display, with open ends shown as Earliest / Now */
export function formatDateRangeLabel(range: DateRangeSelection, format: (ms: number) => string): string {
  const start = range.startDate ? format(range.startDate.getTime()) : 'Earliest';
  const end = range.endDate ? format(range.endDate.getTime()) : 'Now';
  return `${start} → ${end}`;
}

export const isDateRangeActive = (range: DateRangeSelection) => Boolean(range.startDate || range.endDate);

/** Request fields for the range (Unix ms), empty when no range is active */
export function dateRangeParams(range: DateRangeSelection): { startDate?: number; endDate?: number } {
  return {
    ...(range.startDate ? { startDate: range.startDate.getTime() } : {}),
    ...(range.endDate ? { endDate: range.endDate.getTime() } : {}),
  };
}
