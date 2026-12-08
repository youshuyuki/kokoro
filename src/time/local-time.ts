import type { QuietHoursConfig } from "../domain/types.js";
import type { Clock } from "../ports/clock.js";

export interface LocalTimeParts {
  year: number;
  monthIndex: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dayKey: string;
  minuteOfDay: number;
}

export function normalizeTimezoneOffsetMinutes(offsetMinutes: number): number {
  if (!Number.isFinite(offsetMinutes)) {
    throw new RangeError(`Invalid timezoneOffsetMinutes: ${offsetMinutes}`);
  }
  const rounded = Math.trunc(offsetMinutes);
  return rounded === 0 ? 0 : rounded;
}

export function resolveTimezoneOffsetMinutes(
  clock: Clock,
  configuredOffsetMinutes?: number
): number {
  if (configuredOffsetMinutes !== undefined) {
    return normalizeTimezoneOffsetMinutes(configuredOffsetMinutes);
  }
  const hostOffset = -clock.now().getTimezoneOffset();
  return normalizeTimezoneOffsetMinutes(hostOffset);
}

export function toLocalTimeParts(
  utcMs: number,
  timezoneOffsetMinutes: number
): LocalTimeParts {
  const shifted = new Date(utcMs + timezoneOffsetMinutes * 60_000);
  const year = shifted.getUTCFullYear();
  const monthIndex = shifted.getUTCMonth();
  const month = monthIndex + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const second = shifted.getUTCSeconds();

  const monthStr = String(month).padStart(2, "0");
  const dayStr = String(day).padStart(2, "0");

  return {
    year,
    monthIndex,
    month,
    day,
    hour,
    minute,
    second,
    dayKey: `${year}-${monthStr}-${dayStr}`,
    minuteOfDay: hour * 60 + minute
  };
}

export function localPartsToUtcMs(
  parts: {
    year: number;
    monthIndex: number;
    day: number;
    hour: number;
    minute: number;
    second?: number;
  },
  timezoneOffsetMinutes: number
): number {
  const shiftedUtc = Date.UTC(
    parts.year,
    parts.monthIndex,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second ?? 0,
    0
  );
  return shiftedUtc - timezoneOffsetMinutes * 60_000;
}

export function formatLocalDateTime(
  utcMs: number,
  timezoneOffsetMinutes: number
): string {
  const parts = toLocalTimeParts(utcMs, timezoneOffsetMinutes);
  const base = `${parts.dayKey} ${String(parts.hour).padStart(2, "0")}:${String(
    parts.minute
  ).padStart(2, "0")}`;
  if (parts.second > 0) {
    return `${base}:${String(parts.second).padStart(2, "0")}`;
  }
  return base;
}

export function parseHhMmToMinutes(hhmm: string): number {
  const match = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) {
    return -1;
  }
  const hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return -1;
  }
  return hour * 60 + minute;
}

export function isWithinQuietHours(
  minuteOfDay: number,
  quietHours: QuietHoursConfig
): boolean {
  const startMin = parseHhMmToMinutes(quietHours.start);
  const endMin = parseHhMmToMinutes(quietHours.end);
  if (startMin < 0 || endMin < 0 || startMin === endMin) {
    return false;
  }
  if (startMin < endMin) {
    return minuteOfDay >= startMin && minuteOfDay < endMin;
  }
  // Wraps across midnight (e.g. 23:00-08:30)
  return minuteOfDay >= startMin || minuteOfDay < endMin;
}
