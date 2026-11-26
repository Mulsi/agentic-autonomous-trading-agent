import { klinesUrl } from '../../../src/market-data/binance-spot-endpoints.js';
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  run,
  type SmokeDeps,
} from '../../../src/rest-smoke.js';
import {
  dayRestRows,
  FakeClocks,
  FakeRest,
  ORIGIN,
  type RestReply,
} from '../../fixtures/market-data/rest.js';
import { readAppFile, readPackageJson } from '../../fixtures/repo.js';

// S1c criterion 28: the smoke entry, with a fake RestHttpGet serving the
// fixtures. Nothing here reaches the network.

const FLAGS: Record<string, string> = {
  '--max-used-weight-1m': '100',
  '--weight-time': '1',
  '--weight-exchange-info': '20',
  '--weight-klines': '2',
  '--backoff-without-retry-after-ms': '120000',
  '--close-delay-ms': '2000',
};

const argv = (flags: Record<string, string> = FLAGS): string[] =>
  Object.entries(flags).flat();

interface Harness {
  readonly deps: SmokeDeps;
  readonly http: FakeRest;
  readonly stdout: string[];
  readonly stderr: string[];
  readonly built: () => number;
}

function harness(): Harness {
  const http = new FakeRest();
  http.series = dayRestRows();
  http.usedWeight = '21';
  const clocks = new FakeClocks();
  const stdout: string[] = [];
  const stderr: string[] = [];
  let built = 0;
  return {
    http,
    stdout,
    stderr,
    built: () => built,
    deps: {
      http: () => {
        built += 1;
        return http;
      },
      monotonicMs: clocks.monotonicMs,
      wallClockMs: clocks.wallClockMs,
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    },
  };
}

describe('the smoke entry (criterion 28)', () => {
  it('prints exactly one JSON line and returns 0 when both answers are OK', async () => {
    const h = harness();

    expect(await run(argv(), h.deps)).toBe(EXIT_OK);

    expect(h.stderr).toEqual([]);
    expect(h.stdout).toHaveLength(1);
    const text = h.stdout[0] as string;
    expect(text.endsWith('\n')).toBe(true);
    expect(text.slice(0, -1)).not.toContain('\n');
    const line = JSON.parse(text) as Record<string, Record<string, unknown>>;

    expect(line.requests).toEqual([
      {
        path: '/api/v3/exchangeInfo?symbol=BTCUSDT',
        httpStatus: 200,
        failure: null,
        usedWeight1m: 21,
      },
      {
        path: '/api/v3/time',
        httpStatus: 200,
        failure: null,
        usedWeight1m: 21,
      },
      {
        path: klinesUrl({
          symbol: 'BTCUSDT',
          interval: '15m',
          startTime: 1790812800000,
          endTime: 1790899199999,
          limit: 96,
        }).slice(ORIGIN.length),
        httpStatus: 200,
        failure: null,
        usedWeight1m: 21,
      },
    ]);
    expect(line.exchangeInfo).toEqual({
      status: 'OK',
      symbol: 'BTCUSDT',
      symbolStatus: 'TRADING',
      trading: true,
      requestWeightPerMinute: 6000,
      weightSource: 'header',
    });
    expect(line.klines).toEqual(
      expect.objectContaining({
        status: 'OK',
        range: { fromMs: 1790812800000, toMs: 1790899200000 },
        requestedRange: { fromMs: 1790812800000, toMs: 1790899200000 },
        rows: 96,
        accepted: 96,
        quarantined: {},
        missing: [],
        unjudged: 5,
        duplicatesCollapsed: 0,
        outOfOrder: 0,
        timeUnits: { ms: 96, us: 0, unreadable: 0 },
        firstOpenTimeMs: 1790812800000,
        lastOpenTimeMs: 1790898300000,
        lastCloseTimeMs: 1790899199999,
        weightSource: 'header',
        serverTimeMs: h.http.serverTimeMs,
        asOfMs: h.http.serverTimeMs - 2000,
      }),
    );
    for (const key of ['clockOffsetMs', 'roundTripMs', 'trailingFlatBars']) {
      expect(typeof line.klines?.[key]).toBe('number');
    }
  });

  it('prints no fixture price or volume string', async () => {
    const h = harness();

    await run(argv(), h.deps);

    const text = h.stdout.join('');
    const values = new Set(
      dayRestRows().flatMap((row) =>
        [1, 2, 3, 4, 5, 7, 9, 10].map((index) => row[index] as string),
      ),
    );
    expect(values.size).toBeGreaterThan(10);
    for (const value of values) {
      expect(text).not.toContain(value);
    }
  });

  it.each<[string, 'exchangeInfo' | 'time' | 'klines', RestReply]>([
    ['exchangeInfo', 'exchangeInfo', { status: 500 }],
    ['klines', 'klines', { fail: 'timeout' }],
    ['time', 'time', { status: 429, headers: { 'retry-after': '7' } }],
  ])('returns 1 when the %s answer is UNKNOWN', async (_, endpoint, reply) => {
    const h = harness();
    h.http.queue(endpoint, reply);

    expect(await run(argv(), h.deps)).toBe(EXIT_FAILED);

    expect(h.stdout).toHaveLength(1);
    const line = JSON.parse(h.stdout[0] as string) as Record<
      string,
      { status: string }
    >;
    expect([line.exchangeInfo?.status, line.klines?.status]).toContain(
      'UNKNOWN',
    );
  });

  const usageCases: [string, string[], string][] = [
    ...Object.keys(FLAGS).map((flag): [string, string[], string] => {
      const rest = { ...FLAGS };
      delete rest[flag];
      return [`${flag} left out`, argv(rest), flag];
    }),
    ['an unknown flag', [...argv(), '--symbol', 'ETHUSDT'], '--symbol'],
    ['a repeated flag', [...argv(), '--weight-time', '1'], '--weight-time'],
    ...Object.keys(FLAGS).map((flag): [string, string[], string] => [
      `${flag} of 0`,
      argv({ ...FLAGS, [flag]: '0' }),
      flag,
    ]),
    ...['-1', '1.5', 'x', '', '1e3', '99999999999999999'].map(
      (value): [string, string[], string] => [
        `--weight-klines of ${JSON.stringify(value)}`,
        argv({ ...FLAGS, '--weight-klines': value }),
        '--weight-klines',
      ],
    ),
    [
      '--close-delay-ms of 900000',
      argv({ ...FLAGS, '--close-delay-ms': '900000' }),
      '--close-delay-ms',
    ],
    [
      '--max-used-weight-1m below time + klines',
      argv({ ...FLAGS, '--max-used-weight-1m': '2' }),
      '--max-used-weight-1m',
    ],
    [
      'a flag with no value',
      [
        ...argv(
          Object.fromEntries(
            Object.entries(FLAGS).filter(([flag]) => flag !== '--weight-time'),
          ),
        ),
        '--weight-time',
      ],
      '--weight-time',
    ],
  ];

  it.each(usageCases)(
    '%s returns 2, names the flag and makes no GET',
    async (_, args, flag) => {
      const h = harness();

      expect(await run(args, h.deps)).toBe(EXIT_USAGE);

      expect(h.stdout).toEqual([]);
      expect(h.stderr.join('')).toContain(flag);
      expect(h.built()).toBe(0);
      expect(h.http.requests).toEqual([]);
    },
  );

  it('succeeds with an empty process.env', async () => {
    const saved = process.env;
    process.env = {};
    try {
      const h = harness();
      expect(await run(argv(), h.deps)).toBe(EXIT_OK);
    } finally {
      process.env = saved;
    }
  });

  it('adds no package.json script and boots nothing', () => {
    const { scripts } = readPackageJson();
    const text = readAppFile('src/rest-smoke.ts');

    expect(Object.values(scripts).join('\n')).not.toContain('rest-smoke');
    expect(text).toContain('if (import.meta.main)');
    expect(text).not.toMatch(
      /@nestjs|NestFactory|\/config\/|\/db\/|DATABASE|nestjs-pino/,
    );
  });
});
