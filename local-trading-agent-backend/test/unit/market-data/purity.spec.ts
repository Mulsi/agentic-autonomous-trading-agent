import { dirname, join, normalize } from 'node:path';
import { listAppFiles, readAppFile } from '../../fixtures/repo.js';

// A text scan of the shared market-data code (D13). The needles below are
// built from parts, so this file does not match its own scan for endpoints.

const PURE_FILES = [
  'src/market-data/normalizer.ts',
  'src/market-data/validator.ts',
  'src/shared/decimal.ts',
  'src/market-data/binance-vision.ts',
  'src/market-data/bulk-csv.ts',
  // S1c criterion 24.
  'src/market-data/binance-spot-endpoints.ts',
  'src/market-data/rest-payloads.ts',
  'src/market-data/rest-rate-limit.ts',
  'src/market-data/data-health.ts',
  'src/market-data/binance-spot.ts',
];

/** Every module specifier in `import ... from`, `export ... from`, `import()` and `require()`. */
function specifiers(text: string): string[] {
  const patterns = [
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /\bimport\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]/g,
  ];
  return patterns.flatMap((pattern) =>
    [...text.matchAll(pattern)].map((match) => match[1] as string),
  );
}

function isAllowed(file: string, specifier: string): boolean {
  if (specifier === 'decimal.js' || specifier === 'zod') return true;
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return false;
  const target = normalize(join(dirname(file), specifier));
  return (
    target.startsWith('src/shared/') || target.startsWith('src/market-data/')
  );
}

describe('the scan helpers', () => {
  it('finds every import form', () => {
    expect(
      specifiers(
        [
          "import { a } from 'zod';",
          "import type { B } from '../db/client.js';",
          "export * from 'pg';",
          "import 'node:fs';",
          "await import('ws');",
          "require('undici');",
        ].join('\n'),
      ).sort(),
    ).toEqual(['../db/client.js', 'node:fs', 'pg', 'undici', 'ws', 'zod']);
  });

  it.each([
    ['decimal.js', true],
    ['zod', true],
    ['../shared/decimal.js', true],
    ['./normalizer.js', true],
    ['../db/client.js', false],
    ['../config/settings.js', false],
    ['@nestjs/common', false],
    ['drizzle-orm', false],
    ['pg', false],
    ['nestjs-pino', false],
    ['pino', false],
    ['node:fs', false],
    ['node:http', false],
    ['node:https', false],
    ['node:net', false],
    ['ws', false],
    ['undici', false],
  ])('from src/market-data/validator.ts, %s allowed is %s', (spec, allowed) => {
    expect(isAllowed('src/market-data/validator.ts', spec)).toBe(allowed);
  });
});

describe.each(PURE_FILES)('%s (criteria 24 and 25)', (file) => {
  const text = readAppFile(file);

  it('imports only decimal.js, zod and src/shared or src/market-data modules', () => {
    const found = specifiers(text);

    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((specifier) => !isAllowed(file, specifier))).toEqual(
      [],
    );
  });

  it.each([
    '@nestjs/',
    'drizzle-orm',
    "'pg'",
    'nestjs-pino',
    "'pino'",
    '/db/',
    '/config/',
    'node:fs',
    'node:http',
    'node:https',
    'node:net',
    "'ws'",
    'undici',
  ])('never names %s', (needle) => {
    expect(text).not.toContain(needle);
  });

  it.each([
    ['Date', '.now'],
    ['new ', 'Date'],
    ['Math', '.random'],
    ['process', '.env'],
    ['fetch', '('],
    ['console', '.'],
  ])('has no hidden input %s%s', (a, b) => {
    expect(text).not.toContain(a + b);
  });
});

describe('no live endpoints (criterion 26)', () => {
  const needles = [
    ['http', '://'],
    ['https', '://'],
    ['wss', '://'],
    ['binance', '.com'],
    ['binance', '.vision'],
  ].map((parts) => parts.join(''));
  const files = [
    ...listAppFiles('src/market-data'),
    ...listAppFiles('test/unit/market-data'),
    ...listAppFiles('test/fixtures/market-data'),
  ];

  it('scans the market-data source, tests and fixtures', () => {
    expect(files).toEqual(
      expect.arrayContaining([
        'src/market-data/normalizer.ts',
        'src/market-data/validator.ts',
        'test/unit/market-data/purity.spec.ts',
        'test/fixtures/market-data/btcusdt-15m-2026-10-01.csv',
      ]),
    );
  });

  // S1b criterion 30: one exception, the origin constant in binance-vision.ts.
  const VISION = 'src/market-data/binance-vision.ts';
  const ORIGIN = ['https', '://data.', 'binance', '.vision'].join('');
  // S1c criterion 24: a second exception, the REST origin constant.
  const SPOT = 'src/market-data/binance-spot-endpoints.ts';
  const SPOT_ORIGIN = ['https', '://api.', 'binance', '.com'].join('');

  /** The file's text, lower case, with the one allowed origin taken out. */
  const scanned = (path: string): string => {
    const text = readAppFile(path).toLowerCase();
    if (path === VISION) return text.replace(ORIGIN, '');
    if (path === SPOT) return text.replace(SPOT_ORIGIN, '');
    return text;
  };

  it.each(needles)('no file contains %s', (needle) => {
    const offenders = files.filter((path) => scanned(path).includes(needle));

    expect(offenders).toEqual([]);
  });

  it('binance-vision.ts holds the origin exactly once, and no other URL', () => {
    const text = readAppFile(VISION);

    expect(text.split(ORIGIN)).toHaveLength(2);
    expect(text).toContain(`BINANCE_VISION_ORIGIN = '${ORIGIN}'`);
    expect(text.replace(ORIGIN, '')).not.toMatch(/[a-z][a-z0-9+.-]*:\/\//i);
  });

  it('binance-spot-endpoints.ts holds the REST origin exactly once, and no other URL (S1c)', () => {
    const text = readAppFile(SPOT);

    expect(text.split(SPOT_ORIGIN)).toHaveLength(2);
    expect(text.toLowerCase().split(SPOT_ORIGIN)).toHaveLength(2);
    expect(text).toContain(`BINANCE_SPOT_REST_ORIGIN = '${SPOT_ORIGIN}'`);
    expect(text.replace(SPOT_ORIGIN, '')).not.toMatch(
      /[a-z][a-z0-9+.-]*:\/\//i,
    );
  });

  it('scans the S1c files too', () => {
    expect(files).toEqual(
      expect.arrayContaining([
        SPOT,
        'src/market-data/binance-spot.ts',
        'test/unit/market-data/binance-spot.spec.ts',
        'test/fixtures/market-data/btcusdt-exchange-info.rest.json',
        'test/fixtures/market-data/refused-urls.ts',
      ]),
    );
  });

  it('no other file under src/ names the REST host, in any case (S1c)', () => {
    const host = ['binance', '.com'].join('');
    const offenders = listAppFiles('src').filter(
      (path) => path !== SPOT && readAppFile(path).toLowerCase().includes(host),
    );

    expect(offenders).toEqual([]);
  });

  it('no other file under src/ names the bulk-data host', () => {
    const host = ['binance', '.vision'].join('');
    const offenders = listAppFiles('src').filter(
      (path) =>
        path !== VISION && readAppFile(path).toLowerCase().includes(host),
    );

    expect(offenders).toEqual([]);
  });
});

describe('the adapter takes its clocks and network from deps (S1c criterion 24)', () => {
  const text = readAppFile('src/market-data/binance-spot.ts');

  it.each([
    ['Date', '.now'],
    ['perfor', 'mance'],
    ['fetch', '('],
    ['hrtime', ''],
    ['setTimeout', ''],
  ])('binance-spot.ts never names %s%s', (a, b) => {
    expect(text).not.toContain(a + b);
  });

  it.each(['nestjs-pino', "'pino'", 'Logger', 'console'])(
    'binance-spot.ts imports no logger: %s',
    (needle) => {
      expect(text).not.toContain(needle);
    },
  );
});

describe('the REST files import no logger (S1c criterion 23)', () => {
  const restFiles = listAppFiles('src/market-data').filter((path) =>
    /\/(binance-spot[^/]*|rest-[^/]*|data-health)\.ts$/.test(path),
  );

  it('finds the REST files', () => {
    expect(restFiles.length).toBe(7);
  });

  it.each(['nestjs-pino', "'pino'", 'Logger', 'console.', '@nestjs/'])(
    'no REST file names %s',
    (needle) => {
      expect(
        restFiles.filter((path) => readAppFile(path).includes(needle)),
      ).toEqual([]);
    },
  );
});
