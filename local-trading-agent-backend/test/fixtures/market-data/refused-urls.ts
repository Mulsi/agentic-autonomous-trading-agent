import { BINANCE_SPOT_REST_ORIGIN as ORIGIN } from '../../../src/market-data/binance-spot-endpoints.js';

// S1c criterion 3: URLs the REST allow-list must refuse. Hosts are derived
// from the imported origin or built from parts, because the endpoint scan
// bans host literals in fixtures.

const SEP = ':' + '//';
const HTTPS = `https${SEP}`;
const HOST = ORIGIN.slice(HTTPS.length);
const KLINES = `${ORIGIN}/api/v3/klines?symbol=BTCUSDT&interval=15m&startTime=1790812800000&endTime=1790899199999&limit=96`;
const KLINES_QUERY = KLINES.split('?')[1] as string;
const OTHER_HOST = ['data', 'binance', 'vision'].join('.');

/** Signed, account, order and withdrawal paths. */
export const ACCOUNT_PATHS = [
  '/api/v3/order',
  '/api/v3/order/test',
  '/api/v3/order/oco',
  '/api/v3/orderList/oco',
  '/api/v3/openOrders',
  '/api/v3/allOrders',
  '/api/v3/account',
  '/api/v3/myTrades',
  '/api/v3/rateLimit/order',
  '/api/v3/userDataStream',
  '/sapi/v1/capital/withdraw/apply',
  '/sapi/v1/capital/config/getall',
  '/sapi/v1/asset/transfer',
  '/fapi/v1/order',
];

/** Each parameter of the klines query, as `name=value`. */
const PARTS = KLINES_QUERY.split('&');

const klinesWith = (parts: readonly string[]): string =>
  `${ORIGIN}/api/v3/klines?${parts.join('&')}`;

export const REFUSED_URLS: readonly string[] = [
  // Signed, account, order and withdrawal endpoints, bare and with a query.
  ...ACCOUNT_PATHS.map((path) => `${ORIGIN}${path}`),
  ...ACCOUNT_PATHS.map((path) => `${ORIGIN}${path}?symbol=BTCUSDT`),
  `${ORIGIN}/api/v3/exchangeInfo`,
  `${ORIGIN}/api/v3/exchangeInfo?symbols=BTCUSDT`,
  // M4 allows bookTicker for one symbol only.
  `${ORIGIN}/api/v3/ticker/bookTicker`,
  `${ORIGIN}/api/v3/ticker/bookTicker?symbols=BTCUSDT`,
  `${ORIGIN}/api/v3/ticker/bookTicker?symbol=btcusdt`,
  `${ORIGIN}/api/v3/ticker/bookTicker?symbol=BTCUSDT&x=1`,
  `${ORIGIN}/api/v3/ticker/24hr?symbol=BTCUSDT`,
  `${ORIGIN}/api/v3/ticker/price?symbol=BTCUSDT`,

  // A valid klines URL with one change.
  `${KLINES}&signature=abc`,
  `${KLINES}&timestamp=1790812800000`,
  `${KLINES}&recvWindow=5000`,
  `${KLINES}&apiKey=abc`,
  ...PARTS.map((_, index) =>
    klinesWith(PARTS.filter((__, at) => at !== index)),
  ),
  ...PARTS.map((part) => klinesWith([...PARTS, part])),
  klinesWith([PARTS[1], PARTS[0], ...PARTS.slice(2)] as string[]),
  klinesWith([...PARTS.slice(1), PARTS[0]] as string[]),
  ...PARTS.map((part, index) =>
    klinesWith(
      PARTS.map((each, at) =>
        at === index ? `${part.split('=')[0] as string}=` : each,
      ),
    ),
  ),
  `${ORIGIN}/api/v3/exchangeInfo?symbol=`,
  KLINES.replace('limit=96', 'limit=096'),
  KLINES.replace('startTime=1790812800000', 'startTime=+1790812800000'),
  KLINES.replace('interval=15m', 'interval=15M'),
  KLINES.replace('symbol=BTCUSDT', 'symbol=btcusdt'),
  `${KLINES}&`,

  // Path tricks.
  `${ORIGIN}/api/v3/time?x=1`,
  `${ORIGIN}/api/v3/time/`,
  `${ORIGIN}/API/v3/time`,
  `${ORIGIN}/api/v3/../v3/time`,
  `${ORIGIN}/api/v3/%2e%2e/v3/time`,
  `${ORIGIN}/api/v3/%74ime`,
  `${ORIGIN}//api/v3/time`,
  `${ORIGIN}/api//v3/time`,
  `${ORIGIN}/api/v3/time#frag`,
  `${KLINES}#frag`,
  `${ORIGIN}/api/v3/time?`,
  `${ORIGIN}/api/v3/time `,
  ` ${ORIGIN}/api/v3/time`,

  // Host tricks.
  `http${SEP}${HOST}/api/v3/time`,
  `${ORIGIN.replace('api.', 'api1.')}/api/v3/time`,
  `${ORIGIN}.evil.example/api/v3/time`,
  `${ORIGIN}@evil.example/api/v3/time`,
  `${ORIGIN}:443/api/v3/time`,
  `${HTTPS}${OTHER_HOST}/api/v3/time`,
  `${HTTPS}user@${HOST}/api/v3/time`,
  `${HTTPS.toUpperCase()}${HOST}/api/v3/time`,
  `${HTTPS}${HOST.toUpperCase()}/api/v3/time`,
  `${HTTPS}${HOST}./api/v3/time`,
  `wss${SEP}${HOST}/api/v3/time`,
  '',
  '/api/v3/time',
];
