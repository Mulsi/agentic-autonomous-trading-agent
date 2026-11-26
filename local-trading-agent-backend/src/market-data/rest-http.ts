import {
  boundedGet,
  type BoundedGetLimits,
  type BoundedGetOptions,
  type BoundedGetResult,
} from '../shared/bounded-fetch.js';
import { isAllowedRestUrl } from './binance-spot-endpoints.js';

/** The REST adapter's only way out to the network. Tests pass a fake. */
export interface RestHttpGet {
  get(
    url: string,
    limits: BoundedGetLimits,
    options: BoundedGetOptions,
  ): Promise<BoundedGetResult>;
}

/**
 * The production `RestHttpGet`: `boundedGet`, for the three public spot REST
 * URLs only. Any other URL is a programmer error and is refused before `get`
 * or `fetch` is called.
 */
export function restHttpGet(get: typeof boundedGet = boundedGet): RestHttpGet {
  return {
    get(url, limits, options) {
      if (!isAllowedRestUrl(url)) {
        return Promise.reject(
          new RangeError('url is not an allowed public spot REST URL'),
        );
      }
      return get(url, limits, options);
    },
  };
}
