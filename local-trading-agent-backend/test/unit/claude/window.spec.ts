import fc from 'fast-check';
import {
  D14_WEEKLY_WINDOW,
  weeklyWindowSchema,
  windowNightAt,
  type WeeklyWindow,
} from '../../../src/claude/window.js';
import { inNightlyWindow } from '../../../src/shared/nightly-window.js';

// D14: 19:00 to 08:00 Europe/Ljubljana, DST-correct, per weekday. Start is
// inclusive, end exclusive. The night key is the local date the evening
// started on.

const utc = (iso: string): number => Date.parse(iso);

describe('the D14 window boundaries', () => {
  // 2026-10-02 is CEST (UTC+2): 19:00 local = 17:00Z, 08:00 local = 06:00Z.
  it.each([
    ['2026-10-02T16:59:59.999Z', undefined],
    ['2026-10-02T17:00:00.000Z', '2026-10-02'],
    ['2026-10-02T21:59:59.999Z', '2026-10-02'],
    ['2026-10-02T22:00:00.000Z', '2026-10-02'],
    ['2026-10-03T05:59:59.999Z', '2026-10-02'],
    ['2026-10-03T06:00:00.000Z', undefined],
    ['2026-10-03T12:00:00.000Z', undefined],
  ])('%s -> %s (summer)', (iso, night) => {
    expect(windowNightAt(utc(iso))).toBe(night);
  });

  // 2026-01-15 is CET (UTC+1): 19:00 local = 18:00Z, 08:00 local = 07:00Z.
  it.each([
    ['2026-01-15T17:59:59.999Z', undefined],
    ['2026-01-15T18:00:00.000Z', '2026-01-15'],
    ['2026-01-16T06:59:59.999Z', '2026-01-15'],
    ['2026-01-16T07:00:00.000Z', undefined],
  ])('%s -> %s (winter)', (iso, night) => {
    expect(windowNightAt(utc(iso))).toBe(night);
  });
});

describe('both DST transition nights', () => {
  // Spring forward: 2026-03-29 02:00 CET -> 03:00 CEST (01:00Z). The night
  // opens at 19:00 CET (18:00Z) and closes at 08:00 CEST (06:00Z).
  it.each([
    ['2026-03-28T17:59:59.999Z', undefined],
    ['2026-03-28T18:00:00.000Z', '2026-03-28'],
    ['2026-03-29T00:59:59.999Z', '2026-03-28'],
    ['2026-03-29T01:00:00.000Z', '2026-03-28'],
    ['2026-03-29T05:59:59.999Z', '2026-03-28'],
    ['2026-03-29T06:00:00.000Z', undefined],
    ['2026-03-29T06:30:00.000Z', undefined],
  ])('spring %s -> %s', (iso, night) => {
    expect(windowNightAt(utc(iso))).toBe(night);
  });

  // Fall back: 2026-10-25 03:00 CEST -> 02:00 CET (01:00Z). The night opens
  // at 19:00 CEST (17:00Z) and closes at 08:00 CET (07:00Z); 02:xx happens
  // twice and is inside both times.
  it.each([
    ['2026-10-24T16:59:59.999Z', undefined],
    ['2026-10-24T17:00:00.000Z', '2026-10-24'],
    ['2026-10-25T00:30:00.000Z', '2026-10-24'],
    ['2026-10-25T01:30:00.000Z', '2026-10-24'],
    ['2026-10-25T06:00:00.000Z', '2026-10-24'],
    ['2026-10-25T06:59:59.999Z', '2026-10-24'],
    ['2026-10-25T07:00:00.000Z', undefined],
  ])('autumn %s -> %s', (iso, night) => {
    expect(windowNightAt(utc(iso))).toBe(night);
  });
});

describe('per-weekday config', () => {
  const window: WeeklyWindow = weeklyWindowSchema.parse({
    ...D14_WEEKLY_WINDOW,
    nights: {
      ...D14_WEEKLY_WINDOW.nights,
      // Friday night starts later; no Saturday night at all.
      fri: { startMinutes: 21 * 60, endMinutes: 10 * 60 },
      sat: null,
    },
  });

  it('uses the slot of the weekday the night starts on', () => {
    // Fri 2026-10-02 20:00 CEST: before Friday's 21:00 start.
    expect(windowNightAt(utc('2026-10-02T18:00:00Z'), window)).toBeUndefined();
    expect(windowNightAt(utc('2026-10-02T19:00:00Z'), window)).toBe(
      '2026-10-02',
    );
    // Sat 09:00 local: still Friday's night (ends 10:00).
    expect(windowNightAt(utc('2026-10-03T07:00:00Z'), window)).toBe(
      '2026-10-02',
    );
    // Sat 22:00 local: no Saturday night.
    expect(windowNightAt(utc('2026-10-03T20:00:00Z'), window)).toBeUndefined();
    // Sun 07:00 local: Saturday had no night, so this is outside.
    expect(windowNightAt(utc('2026-10-04T05:00:00Z'), window)).toBeUndefined();
  });

  it('refuses equal start and end, and an unknown time zone', () => {
    expect(
      weeklyWindowSchema.safeParse({
        ...D14_WEEKLY_WINDOW,
        nights: {
          ...D14_WEEKLY_WINDOW.nights,
          mon: { startMinutes: 60, endMinutes: 60 },
        },
      }).success,
    ).toBe(false);
    expect(
      weeklyWindowSchema.safeParse({
        ...D14_WEEKLY_WINDOW,
        timeZone: 'Mars/Olympus',
      }).success,
    ).toBe(false);
  });
});

it('the default agrees with the window the M3 stats filter uses', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: Date.UTC(2025, 0, 1), max: Date.UTC(2028, 0, 1) }),
      (ms) => (windowNightAt(ms) !== undefined) === inNightlyWindow(ms),
    ),
    { numRuns: 2000 },
  );
});
