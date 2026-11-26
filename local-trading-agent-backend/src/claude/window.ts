import { z } from 'zod';
import { localMinutes } from '../shared/nightly-window.js';

// The D14 Claude window, per weekday. Pure (D13): the caller passes the UTC
// instant. A night is keyed by the local date its evening starts on
// (`window_night`), and the weekday of that date selects its hours. Local time
// comes from the platform's time-zone database, so both DST nights are right.

export const WEEKDAYS = [
  'sun',
  'mon',
  'tue',
  'wed',
  'thu',
  'fri',
  'sat',
] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const minutesSchema = z.int().min(0).max(1439);

/** Local start (inclusive) and end (exclusive), minutes after midnight. */
export const nightSlotSchema = z
  .object({ startMinutes: minutesSchema, endMinutes: minutesSchema })
  .strict()
  .refine((slot) => slot.startMinutes !== slot.endMinutes, {
    message: 'start and end must differ',
  });

export type NightSlot = z.infer<typeof nightSlotSchema>;

function validTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export const weeklyWindowSchema = z
  .object({
    timeZone: z.string().refine(validTimeZone, 'unknown time zone'),
    /** The slot for the night that starts on each local weekday; null = none. */
    nights: z
      .object({
        sun: nightSlotSchema.nullable(),
        mon: nightSlotSchema.nullable(),
        tue: nightSlotSchema.nullable(),
        wed: nightSlotSchema.nullable(),
        thu: nightSlotSchema.nullable(),
        fri: nightSlotSchema.nullable(),
        sat: nightSlotSchema.nullable(),
      })
      .strict(),
  })
  .strict();

export type WeeklyWindow = z.infer<typeof weeklyWindowSchema>;

const D14_SLOT: NightSlot = Object.freeze({
  startMinutes: 19 * 60,
  endMinutes: 8 * 60,
});

/** D14 default: 19:00 to 08:00 Europe/Ljubljana, every night. */
export const D14_WEEKLY_WINDOW: WeeklyWindow = Object.freeze({
  timeZone: 'Europe/Ljubljana',
  nights: Object.freeze({
    sun: D14_SLOT,
    mon: D14_SLOT,
    tue: D14_SLOT,
    wed: D14_SLOT,
    thu: D14_SLOT,
    fri: D14_SLOT,
    sat: D14_SLOT,
  }),
});

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

/** The local calendar date at `utcMs`, as YYYY-MM-DD. */
export function localDate(utcMs: number, timeZone: string): string {
  let format = dateFormatters.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dateFormatters.set(timeZone, format);
  }
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(utcMs)) parts[part.type] = part.value;
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new RangeError('could not read the local date');
  }
  return date;
}

function dateUtcMs(date: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d);
}

function weekdayOf(date: string): Weekday {
  return WEEKDAYS[new Date(dateUtcMs(date)).getUTCDay()] as Weekday;
}

function previousDate(date: string): string {
  return new Date(dateUtcMs(date) - 86_400_000).toISOString().slice(0, 10);
}

/**
 * The night `utcMs` belongs to, as the local date its evening started on, or
 * undefined outside the window. A slot with start after end crosses midnight
 * and ends on the next local morning.
 */
export function windowNightAt(
  utcMs: number,
  window: WeeklyWindow = D14_WEEKLY_WINDOW,
): string | undefined {
  const today = localDate(utcMs, window.timeZone);
  const minutes = localMinutes(utcMs, window.timeZone);

  const tonight = window.nights[weekdayOf(today)];
  if (tonight !== null) {
    const crosses = tonight.startMinutes > tonight.endMinutes;
    if (
      minutes >= tonight.startMinutes &&
      (crosses || minutes < tonight.endMinutes)
    ) {
      return today;
    }
  }

  const yesterday = previousDate(today);
  const lastNight = window.nights[weekdayOf(yesterday)];
  if (
    lastNight !== null &&
    lastNight.startMinutes > lastNight.endMinutes &&
    minutes < lastNight.endMinutes
  ) {
    return yesterday;
  }
  return undefined;
}
