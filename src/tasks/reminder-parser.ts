import { localPartsToUtcMs, toLocalTimeParts } from "../time/local-time.js";

export interface ParsedReminderSchedule {
  triggerAtMs: number;
  payloadText: string;
}

type DayPeriod = "am" | "noon" | "pm";

const CHINESE_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9
};

export function parseChineseOrArabicNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const value = Number.parseFloat(trimmed);
    return Number.isFinite(value) ? value : undefined;
  }
  if (trimmed === "半") {
    return 0.5;
  }
  if (trimmed === "十") {
    return 10;
  }
  if (trimmed.length === 1 && trimmed in CHINESE_DIGITS) {
    return CHINESE_DIGITS[trimmed];
  }
  const tenMatch = trimmed.match(/^([一二两三四五六七八九])?十([一二三四五六七八九])?$/);
  if (tenMatch) {
    const tens = tenMatch[1] ? CHINESE_DIGITS[tenMatch[1]] : 1;
    const ones = tenMatch[2] ? CHINESE_DIGITS[tenMatch[2]] : 0;
    return tens * 10 + ones;
  }
  return undefined;
}

const REMINDER_VERB_REGEX = /(?:提醒我|叫我|闹钟提醒我|remind\s+me\s+to|remind\s+me)/i;
const REMINDER_CUE_TIME_REGEX =
  /(?:\d+\s*(?:秒|分钟?|小时|天)|半小时|半个?小时|今[天日早晚晨]|明[天日早晚]|后天|大后天|下?周[一二三四五六日天]|星期[一二三四五六日天]|上午|下午|中午|晚上|凌晨|早上|\d{1,2}\s*[:：]\s*\d{2}|\d{1,2}\s*[点时]|\d{4}[-/年]\d{1,2})/;

export function hasReminderDirectiveCue(text: string): boolean {
  const stripped = text.trim().replace(/^[?？/]+\s*/, "").trim();
  if (!stripped) {
    return false;
  }
  return REMINDER_VERB_REGEX.test(stripped) && REMINDER_CUE_TIME_REGEX.test(stripped);
}

interface DayAnchorMatch {
  matchedText: string;
  explicitDate?: { year: number; monthIndex: number; day: number };
  dayOffset?: number;
  impliedPeriod?: DayPeriod;
}

function addLocalDays(
  base: { year: number; monthIndex: number; day: number },
  days: number
): { year: number; monthIndex: number; day: number } {
  const shifted = new Date(Date.UTC(base.year, base.monthIndex, base.day + days));
  return {
    year: shifted.getUTCFullYear(),
    monthIndex: shifted.getUTCMonth(),
    day: shifted.getUTCDate()
  };
}

function parseRelativeDurationMs(segment: string): {
  durationMs: number;
  matchedText: string;
} | null {
  const halfHourMatch = segment.match(/(半个?(?:小时|钟头))后/);
  if (halfHourMatch) {
    return {
      durationMs: 30 * 60_000,
      matchedText: halfHourMatch[0]
    };
  }

  const compoundHourMin = segment.match(
    /(\d+|[一二两三四五六七八九十]+)\s*个?(?:小时|钟头)\s*(\d+|[一二两三四五六七八九十]+)\s*分钟?\s*后/
  );
  if (compoundHourMin) {
    const hours = parseChineseOrArabicNumber(compoundHourMin[1]);
    const mins = parseChineseOrArabicNumber(compoundHourMin[2]);
    if (hours !== undefined && mins !== undefined) {
      return {
        durationMs: Math.round((hours * 60 + mins) * 60_000),
        matchedText: compoundHourMin[0]
      };
    }
  }

  const oneAndHalfHour = segment.match(
    /(\d+|[一二两三四五六七八九十]+)\s*个半(?:小时|钟头)\s*后/
  );
  if (oneAndHalfHour) {
    const hours = parseChineseOrArabicNumber(oneAndHalfHour[1]);
    if (hours !== undefined) {
      return {
        durationMs: Math.round((hours + 0.5) * 60 * 60_000),
        matchedText: oneAndHalfHour[0]
      };
    }
  }

  const relativeMatch = segment.match(
    /(\d+(?:\.\d+)?|[一二两三四五六七八九十半]+)\s*(?:个)?\s*(秒钟?|分钟?|分|小时|钟头|天)\s*后/
  );
  if (relativeMatch) {
    const amount = parseChineseOrArabicNumber(relativeMatch[1]);
    if (amount !== undefined && amount > 0) {
      const unit = relativeMatch[2];
      let multiplier = 60_000;
      if (unit.startsWith("秒")) {
        multiplier = 1_000;
      } else if (unit.startsWith("小时") || unit.startsWith("钟头")) {
        multiplier = 3_600_000;
      } else if (unit === "天") {
        multiplier = 86_400_000;
      }
      return {
        durationMs: Math.round(amount * multiplier),
        matchedText: relativeMatch[0]
      };
    }
  }

  const englishRelative = segment.match(
    /in\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i
  );
  if (englishRelative) {
    const amount = Number.parseFloat(englishRelative[1]);
    if (Number.isFinite(amount) && amount > 0) {
      const unit = englishRelative[2].toLowerCase();
      let multiplier = 60_000;
      if (unit.startsWith("s")) {
        multiplier = 1_000;
      } else if (unit.startsWith("h")) {
        multiplier = 3_600_000;
      } else if (unit.startsWith("d")) {
        multiplier = 86_400_000;
      }
      return {
        durationMs: Math.round(amount * multiplier),
        matchedText: englishRelative[0]
      };
    }
  }

  return null;
}

function parseDayAnchor(
  segment: string,
  localNow: { year: number; monthIndex: number; day: number }
): DayAnchorMatch | null {
  const fullDateMatch = segment.match(
    /(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})\s*[日号]?/
  );
  if (fullDateMatch) {
    const year = Number.parseInt(fullDateMatch[1], 10);
    const month = Number.parseInt(fullDateMatch[2], 10);
    const day = Number.parseInt(fullDateMatch[3], 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return {
        matchedText: fullDateMatch[0],
        explicitDate: { year, monthIndex: month - 1, day }
      };
    }
  }

  const monthDayMatch = segment.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/);
  if (monthDayMatch) {
    const month = Number.parseInt(monthDayMatch[1], 10);
    const day = Number.parseInt(monthDayMatch[2], 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      let year = localNow.year;
      if (
        month - 1 < localNow.monthIndex ||
        (month - 1 === localNow.monthIndex && day < localNow.day)
      ) {
        year += 1;
      }
      return {
        matchedText: monthDayMatch[0],
        explicitDate: { year, monthIndex: month - 1, day }
      };
    }
  }

  const relativeDayMatch = segment.match(
    /(大后天|后天|后日|明天|明日|明早|明晚|今天|今日|今晚|今早|今晨)/
  );
  if (relativeDayMatch) {
    const token = relativeDayMatch[1];
    let dayOffset = 0;
    let impliedPeriod: DayPeriod | undefined;
    if (token === "明天" || token === "明日") {
      dayOffset = 1;
    } else if (token === "明早") {
      dayOffset = 1;
      impliedPeriod = "am";
    } else if (token === "明晚") {
      dayOffset = 1;
      impliedPeriod = "pm";
    } else if (token === "后天" || token === "后日") {
      dayOffset = 2;
    } else if (token === "大后天") {
      dayOffset = 3;
    } else if (token === "今晚") {
      dayOffset = 0;
      impliedPeriod = "pm";
    } else if (token === "今早" || token === "今晨") {
      dayOffset = 0;
      impliedPeriod = "am";
    }
    return {
      matchedText: token,
      dayOffset,
      impliedPeriod
    };
  }

  return null;
}

function parsePeriod(segment: string): {
  period?: DayPeriod;
  matchedText?: string;
} {
  const match = segment.match(
    /(凌晨|早上|早晨|上午|中午|下午|午后|傍晚|晚上|夜里|深夜|早|晚)/
  );
  if (!match) {
    return {};
  }
  const token = match[1];
  if (token === "中午") {
    return { period: "noon", matchedText: token };
  }
  if (
    token === "下午" ||
    token === "午后" ||
    token === "傍晚" ||
    token === "晚上" ||
    token === "夜里" ||
    token === "深夜" ||
    token === "晚"
  ) {
    return { period: "pm", matchedText: token };
  }
  return { period: "am", matchedText: token };
}

function parseTimeOfDay(segment: string): {
  hour: number;
  minute: number;
  matchedText: string;
} | null {
  const colonMatch = segment.match(/(\d{1,2})\s*[:：]\s*(\d{2})/);
  if (colonMatch) {
    const hour = Number.parseInt(colonMatch[1], 10);
    const minute = Number.parseInt(colonMatch[2], 10);
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return { hour, minute, matchedText: colonMatch[0] };
    }
  }

  const dianMatch = segment.match(
    /(\d{1,2}|[零〇一二两三四五六七八九十]+)\s*[点时](?:\s*(半|一刻|三刻|整|(\d{1,2}|[零〇一二两三四五六七八九十]+)\s*分?))?/
  );
  if (dianMatch) {
    const hour = parseChineseOrArabicNumber(dianMatch[1]);
    if (hour === undefined || !Number.isInteger(hour) || hour < 0 || hour > 23) {
      return null;
    }
    let minute = 0;
    const suffix = dianMatch[2];
    if (suffix === "半") {
      minute = 30;
    } else if (suffix === "一刻") {
      minute = 15;
    } else if (suffix === "三刻") {
      minute = 45;
    } else if (suffix === "整" || !suffix) {
      minute = 0;
    } else if (dianMatch[3]) {
      const parsedMinute = parseChineseOrArabicNumber(dianMatch[3]);
      if (
        parsedMinute === undefined ||
        !Number.isInteger(parsedMinute) ||
        parsedMinute < 0 ||
        parsedMinute > 59
      ) {
        return null;
      }
      minute = parsedMinute;
    }
    return { hour, minute, matchedText: dianMatch[0] };
  }

  return null;
}

function applyPeriodToHour(hour: number, period?: DayPeriod): number {
  if (!period) {
    return hour;
  }
  if (period === "pm") {
    if (hour >= 1 && hour <= 11) {
      return hour + 12;
    }
    return hour;
  }
  if (period === "noon") {
    if (hour >= 1 && hour <= 10) {
      return hour + 12;
    }
    return hour;
  }
  // period === "am"
  if (hour === 12) {
    return 0;
  }
  return hour;
}

function tryParseTimeSegment(
  segment: string,
  nowMs: number,
  timezoneOffsetMinutes: number
): { triggerAtMs: number; remainingText: string } | null {
  const trimmed = segment.trim();
  if (!trimmed) {
    return null;
  }

  const relative = parseRelativeDurationMs(trimmed);
  if (relative) {
    const remainingText = trimmed.replace(relative.matchedText, "").trim();
    return {
      triggerAtMs: nowMs + relative.durationMs,
      remainingText
    };
  }

  const localNow = toLocalTimeParts(nowMs, timezoneOffsetMinutes);
  const dayAnchor = parseDayAnchor(trimmed, localNow);
  let remainder = dayAnchor
    ? trimmed.replace(dayAnchor.matchedText, " ").trim()
    : trimmed;

  const periodMatch = parsePeriod(remainder);
  if (periodMatch.matchedText) {
    remainder = remainder.replace(periodMatch.matchedText, " ").trim();
  }

  const timeOfDay = parseTimeOfDay(remainder);
  if (!timeOfDay) {
    return null;
  }
  remainder = remainder.replace(timeOfDay.matchedText, " ").trim();

  const effectivePeriod = periodMatch.period ?? dayAnchor?.impliedPeriod;
  const resolvedHour = applyPeriodToHour(timeOfDay.hour, effectivePeriod);

  let targetDate = dayAnchor?.explicitDate
    ? dayAnchor.explicitDate
    : addLocalDays(localNow, dayAnchor?.dayOffset ?? 0);

  let triggerAtMs = localPartsToUtcMs(
    {
      ...targetDate,
      hour: resolvedHour,
      minute: timeOfDay.minute,
      second: 0
    },
    timezoneOffsetMinutes
  );

  // If no explicit date/day anchor was specified and the time today has already passed, roll to tomorrow
  if (!dayAnchor && triggerAtMs <= nowMs) {
    targetDate = addLocalDays(targetDate, 1);
    triggerAtMs = localPartsToUtcMs(
      {
        ...targetDate,
        hour: resolvedHour,
        minute: timeOfDay.minute,
        second: 0
      },
      timezoneOffsetMinutes
    );
  }

  return {
    triggerAtMs,
    remainingText: remainder
  };
}

function cleanReminderPayload(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/^[，,：:\s]+/, "")
    .replace(/[，,：:\s]+$/, "")
    .trim();
  return cleaned || fallback;
}

export function parseNaturalReminder(
  rawText: string,
  nowMs: number,
  timezoneOffsetMinutes: number
): ParsedReminderSchedule | undefined {
  const stripped = rawText.trim().replace(/^[?？/]+\s*/, "").trim();
  if (!stripped) {
    return undefined;
  }

  const verbMatch = stripped.match(REMINDER_VERB_REGEX);
  if (!verbMatch || verbMatch.index === undefined) {
    return undefined;
  }

  const beforeVerb = stripped.slice(0, verbMatch.index).trim();
  const afterVerb = stripped.slice(verbMatch.index + verbMatch[0].length).trim();

  if (beforeVerb) {
    const parsedBefore = tryParseTimeSegment(
      beforeVerb,
      nowMs,
      timezoneOffsetMinutes
    );
    if (parsedBefore) {
      const payload = cleanReminderPayload(
        [parsedBefore.remainingText, afterVerb].filter(Boolean).join(" "),
        stripped
      );
      return {
        triggerAtMs: parsedBefore.triggerAtMs,
        payloadText: payload
      };
    }
  }

  if (afterVerb) {
    const parsedAfter = tryParseTimeSegment(
      afterVerb,
      nowMs,
      timezoneOffsetMinutes
    );
    if (parsedAfter) {
      const payload = cleanReminderPayload(
        [beforeVerb, parsedAfter.remainingText].filter(Boolean).join(" "),
        stripped
      );
      return {
        triggerAtMs: parsedAfter.triggerAtMs,
        payloadText: payload
      };
    }
  }

  return undefined;
}
