import { settingsSchema } from '../../../src/config/settings.js';
import {
  listAppFiles,
  nonSpecSources,
  readAppFile,
} from '../../fixtures/repo.js';

// S1c criterion 6: no credentials, by construction. The app holds no Binance
// key, signs nothing, and sends only GET (D9, §1). Needles are built from
// parts so this file does not need an exception of its own.

const join = (...parts: string[]): string => parts.join('');

describe('no credential code in src/ (criterion 6)', () => {
  const sources = nonSpecSources();

  it('scans the REST adapter files', () => {
    expect(sources.map(({ path }) => path)).toEqual(
      expect.arrayContaining([
        'src/market-data/binance-spot.ts',
        'src/market-data/binance-spot-endpoints.ts',
        'src/market-data/rest-http.ts',
        'src/shared/bounded-fetch.ts',
        'src/rest-smoke.ts',
      ]),
    );
  });

  it('no file contains the API key header, in any case', () => {
    const needle = join('x-mbx-', 'apikey');
    const offenders = sources
      .filter(({ text }) => text.toLowerCase().includes(needle))
      .map(({ path }) => path);

    expect(offenders).toEqual([]);
  });

  it.each([
    join('api', 'Key'),
    join('sign', 'ature'),
    join('recv', 'Window'),
    join('create', 'Hmac'),
    join('BINANCE', '_API'),
    join('secret', 'Key'),
  ])('no file contains %s', (needle) => {
    const offenders = sources
      .filter(({ text }) => text.includes(needle))
      .map(({ path }) => path);

    expect(offenders).toEqual([]);
  });

  it.each([join('PO', 'ST'), join('P', 'UT'), join('PA', 'TCH')])(
    'no file names %s as a word',
    (method) => {
      const pattern = new RegExp(`\\b${method}\\b`);
      const offenders = sources
        .filter(({ text }) => pattern.test(text))
        .map(({ path }) => path);

      expect(offenders).toEqual([]);
    },
  );

  it('the scan catches a planted method', () => {
    expect(new RegExp(`\\b${join('PO', 'ST')}\\b`).test("method: 'POST'")).toBe(
      true,
    );
  });

  const restFiles = [
    ...listAppFiles('src/market-data').filter((path) =>
      /\/(binance-spot[^/]*|rest-[^/]*)\.ts$/.test(path),
    ),
    'src/rest-smoke.ts',
  ];

  it('finds every REST file', () => {
    expect([...restFiles].sort()).toEqual([
      'src/market-data/binance-spot-endpoints.ts',
      'src/market-data/binance-spot.ts',
      'src/market-data/rest-http.ts',
      'src/market-data/rest-limits.ts',
      'src/market-data/rest-payloads.ts',
      'src/market-data/rest-rate-limit.ts',
      'src/rest-smoke.ts',
    ]);
  });

  it.each([
    join('process', '.env'),
    join('node:', 'crypto'),
    join('--env', '-file'),
  ])('no REST file contains %s', (needle) => {
    expect(
      restFiles.filter((path) => readAppFile(path).includes(needle)),
    ).toEqual([]);
  });

  it('the settings still have exactly three keys', () => {
    expect(Object.keys(settingsSchema.shape).sort()).toEqual([
      'DATABASE_IDENTITY',
      'DATABASE_URL',
      'TRADER_MODE',
    ]);
  });
});
