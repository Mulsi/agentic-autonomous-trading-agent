// The D14 nightly Claude window as a pure function of a UTC instant. The
// window is an IANA time zone plus local start and end times; the conversion
// goes through the platform's time-zone database, so DST is handled. Pure
// (D13): no clock; the caller passes the instant.

export interface NightlyWindow {
  /** IANA time zone, e.g. Europe/Ljubljana. */
  readonly timeZone: string;
  /** Local start, minutes after midnight, inclusive. */
  readonly startMinutes: number;
  /** Local end, minutes after midnight, exclusive. */
  readonly endMinutes: number;
}

/** D14 default: 19:00 to 08:00 Europe/Ljubljana, every day. */
export const D14_WINDOW: NightlyWindow = Object.freeze({
  timeZone: 'Europe/Ljubljana',
  startMinutes: 19 * 60,
  endMinutes: 8 * 60,
});

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (found === undefined) {
    found = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, found);
  }
  return found;
}

/** Local minutes after midnight at `utcMs` in `timeZone`. */
export function localMinutes(utcMs: number, timeZone: string): number {
  let hour = Number.NaN;
  let minute = Number.NaN;
  for (const part of formatter(timeZone).formatToParts(utcMs)) {
    if (part.type === 'hour') hour = Number(part.value);
    if (part.type === 'minute') minute = Number(part.value);
  }
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) {
    throw new RangeError('could not read the local time');
  }
  return hour * 60 + minute;
}

/**
 * True when `utcMs` falls inside the window: local time in [start, end), and
 * across midnight when start is after end.
 */
export function inNightlyWindow(
  utcMs: number,
  window: NightlyWindow = D14_WINDOW,
): boolean {
  const minutes = localMinutes(utcMs, window.timeZone);
  if (window.startMinutes <= window.endMinutes) {
    return minutes >= window.startMinutes && minutes < window.endMinutes;
  }
  return minutes >= window.startMinutes || minutes < window.endMinutes;
}
