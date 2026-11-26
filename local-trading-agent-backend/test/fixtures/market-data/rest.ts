import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BINANCE_SPOT_REST_ORIGIN } from '../../../src/market-data/binance-spot-endpoints.js';
import {
  createSpotRest,
  type SpotRest,
} from '../../../src/market-data/binance-spot.js';
import type { RestHttpGet } from '../../../src/market-data/rest-http.js';
import type { SpotRestOptions } from '../../../src/market-data/rest-rate-limit.js';
import {
  MAX_HEADER_VALUE_CHARS,
  type BoundedGetFailure,
  type BoundedGetLimits,
  type BoundedGetOptions,
  type BoundedGetResult,
} from '../../../src/shared/bounded-fetch.js';
import { DAY_FIXTURE, readFixture } from './bulk.js';
import { restJsonRows } from './klines.js';

// A fake REST layer for the S1c adapter tests. Nothing here reaches the
// network: the fake serves committed fixtures, or replies a test queues, and
// behaves like `boundedGet` for the body cap and the picked headers. The
// origin is never written as a literal: it comes from the source constant.

const here = import.meta.dirname;
const encoder = new TextEncoder();

export const ORIGIN = BINANCE_SPOT_REST_ORIGIN;

export function readRestFixture(name: string): string {
  return readFileSync(join(here, name), 'utf8');
}

/** The committed one-symbol exchangeInfo answer, parsed. */
export function exchangeInfoFixture(): Record<string, unknown> {
  return JSON.parse(
    readRestFixture('btcusdt-exchange-info.rest.json'),
  ) as Record<string, unknown>;
}

/** The six committed flat 15m bars (o = h = l = c), REST shape. */
export function flatRows(): unknown[][] {
  return JSON.parse(
    readRestFixture('btcusdt-15m-flat.rest.json'),
  ) as unknown[][];
}

/**
 * The committed 96-row bulk day as REST rows: the same bars with times in ms
 * (the last three digits of each µs time dropped) and the trade count as a
 * number, as REST sends them.
 */
export function dayRestRows(): unknown[][] {
  return readFixture(DAY_FIXTURE)
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => line.split(','))
    .filter((fields) => fields[0] !== undefined && /^[0-9]+$/.test(fields[0]))
    .map((fields) => [
      Number((fields[0] as string).slice(0, -3)),
      fields[1],
      fields[2],
      fields[3],
      fields[4],
      fields[5],
      Number((fields[6] as string).slice(0, -3)),
      fields[7],
      Number(fields[8]),
      fields[9],
      fields[10],
      fields[11],
    ]);
}

export { restJsonRows };

export type Endpoint = 'time' | 'exchangeInfo' | 'klines' | 'bookTicker';

export type RestReply =
  | {
      readonly status: number;
      /** Bytes, text, or a value to serialize as JSON. */
      readonly body?: unknown;
      /** Response headers, any case. `undefined` means none at all. */
      readonly headers?: Readonly<Record<string, string>>;
    }
  | { readonly fail: BoundedGetFailure };

export interface SeenRequest {
  readonly url: string;
  readonly endpoint: Endpoint | 'other';
  readonly limits: BoundedGetLimits;
  readonly options: BoundedGetOptions;
  /** The monotonic clock when the request was made, if a clock was given. */
  readonly atMs: number | undefined;
}

function endpointOf(url: string): Endpoint | 'other' {
  const path = url.slice(ORIGIN.length).split('?')[0];
  if (path === '/api/v3/time') return 'time';
  if (path === '/api/v3/exchangeInfo') return 'exchangeInfo';
  if (path === '/api/v3/klines') return 'klines';
  if (path === '/api/v3/ticker/bookTicker') return 'bookTicker';
  return 'other';
}

function queryOf(url: string): URLSearchParams {
  return new URLSearchParams(url.split('?')[1] ?? '');
}

function toBytes(body: unknown): Uint8Array {
  if (body === undefined) return new Uint8Array(0);
  if (body instanceof Uint8Array) return body;
  if (typeof body === 'string') return encoder.encode(body);
  return encoder.encode(JSON.stringify(body));
}

/**
 * A recording fake `RestHttpGet`. Each endpoint answers with the next queued
 * reply, or else with its default: the server time, the exchangeInfo fixture,
 * or the rows of `series` that Binance would return for the query.
 */
export class FakeRest implements RestHttpGet {
  readonly requests: SeenRequest[] = [];
  readonly queued: Record<Endpoint, RestReply[]> = {
    time: [],
    exchangeInfo: [],
    klines: [],
    bookTicker: [],
  };
  /** The exchange clock the default time answer reports. */
  serverTimeMs = 1790899200000 + 2 * 24 * 60 * 60 * 1000;
  /** Klines rows the default klines answer serves from. */
  series: unknown[][] = restJsonRows();
  /** The used-weight header on default answers; `undefined` sends none. */
  usedWeight: string | undefined = '1';
  /** Read when a request is recorded. */
  clock: (() => number) | undefined;

  constructor(clock?: () => number) {
    this.clock = clock;
  }

  queue(endpoint: Endpoint, ...replies: RestReply[]): this {
    this.queued[endpoint].push(...replies);
    return this;
  }

  urls(): string[] {
    return this.requests.map((request) => request.url);
  }

  endpoints(): (Endpoint | 'other')[] {
    return this.requests.map((request) => request.endpoint);
  }

  private headers(): Record<string, string> | undefined {
    return this.usedWeight === undefined
      ? undefined
      : { 'x-mbx-used-weight-1m': this.usedWeight };
  }

  defaultReply(endpoint: Endpoint | 'other', url: string): RestReply {
    if (endpoint === 'time') {
      return {
        status: 200,
        body: { serverTime: this.serverTimeMs },
        headers: this.headers(),
      };
    }
    if (endpoint === 'exchangeInfo') {
      return {
        status: 200,
        body: readRestFixture('btcusdt-exchange-info.rest.json'),
        headers: this.headers(),
      };
    }
    if (endpoint === 'klines') {
      const query = queryOf(url);
      const start = Number(query.get('startTime'));
      const end = Number(query.get('endTime'));
      const limit = Number(query.get('limit'));
      const rows = this.series
        .filter((row) => {
          const open = row[0];
          return typeof open === 'number' && open >= start && open <= end;
        })
        .slice(0, limit);
      return { status: 200, body: rows, headers: this.headers() };
    }
    if (endpoint === 'bookTicker') {
      return {
        status: 200,
        body: {
          symbol: queryOf(url).get('symbol'),
          bidPrice: '60000.00000000',
          bidQty: '1.50000000',
          askPrice: '60000.01000000',
          askQty: '2.00000000',
        },
        headers: this.headers(),
      };
    }
    return { status: 404 };
  }

  get(
    url: string,
    limits: BoundedGetLimits,
    options: BoundedGetOptions,
  ): Promise<BoundedGetResult> {
    const endpoint = endpointOf(url);
    this.requests.push({
      url,
      endpoint,
      limits,
      options,
      atMs: this.clock?.(),
    });
    const reply =
      (endpoint === 'other' ? undefined : this.queued[endpoint].shift()) ??
      this.defaultReply(endpoint, url);
    return Promise.resolve(answer(reply, limits, options));
  }
}

/** What `boundedGet` would give for `reply`: the cap, the empty non-2xx body, the picked headers. */
export function answer(
  reply: RestReply,
  limits: BoundedGetLimits,
  options: BoundedGetOptions | undefined,
): BoundedGetResult {
  if ('fail' in reply) return { ok: false, reason: reply.fail };
  const ok = reply.status >= 200 && reply.status <= 299;
  const body = ok ? toBytes(reply.body) : new Uint8Array(0);
  if (body.length > limits.maxBytes) return { ok: false, reason: 'too_large' };
  if (options === undefined) return { ok: true, status: reply.status, body };
  const lower = new Map(
    Object.entries(reply.headers ?? {}).map(([name, value]) => [
      name.toLowerCase(),
      value,
    ]),
  );
  const headers: Record<string, string> = {};
  for (const name of options.pickHeaders) {
    const value = lower.get(name);
    if (value !== undefined && value.length <= MAX_HEADER_VALUE_CHARS) {
      headers[name] = value;
    }
  }
  return { ok: true, status: reply.status, body, headers };
}

/** Fake clocks: the monotonic and wall clocks move only when a test moves them. */
export class FakeClocks {
  monotonic = 5_000_000;
  wall = 1790899200000 + 2 * 24 * 60 * 60 * 1000;

  readonly monotonicMs = (): number => this.monotonic;
  readonly wallClockMs = (): number => this.wall;

  advance(ms: number): void {
    this.monotonic += ms;
    this.wall += ms;
  }
}

/** The smoke check's option values, used here only as test values. */
export const TEST_OPTIONS: SpotRestOptions = {
  maxUsedWeight1m: 6000,
  weights: { time: 1, exchangeInfo: 20, klines: 2, bookTicker: 2 },
  backoffWithoutRetryAfterMs: 120_000,
  closeDelayMs: 1000,
};

export function testOptions(
  overrides: Partial<Omit<SpotRestOptions, 'weights'>> & {
    weights?: Partial<SpotRestOptions['weights']>;
  } = {},
): SpotRestOptions {
  return {
    ...TEST_OPTIONS,
    ...overrides,
    weights: { ...TEST_OPTIONS.weights, ...overrides.weights },
  };
}

/** An adapter over `http` with fake clocks. */
export function adapter(
  http: FakeRest,
  clocks = new FakeClocks(),
  options: SpotRestOptions = TEST_OPTIONS,
): { rest: SpotRest; clocks: FakeClocks; http: FakeRest } {
  http.clock ??= clocks.monotonicMs;
  return {
    rest: createSpotRest(
      {
        http,
        monotonicMs: clocks.monotonicMs,
        wallClockMs: clocks.wallClockMs,
      },
      options,
    ),
    clocks,
    http,
  };
}

/** The S1b hostile strings (S1b criterion 19). */
export const HOSTILE = [
  "'); DROP TABLE candles; --",
  '%s %j',
  '\u001b[31m',
  '{"level":60,"msg":"x"}',
  '${process.env.X}',
  'raw-sentinel-7f3a',
];
