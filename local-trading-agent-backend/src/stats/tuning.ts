import { z } from 'zod';
import { EXIT_PARAMS, type ExitParams } from '../positions/exits.js';
import type { Regime } from '../regime/regime.js';
import { GATE_RULES } from '../signals/gate.js';
import type { Candidate } from '../strategy/evaluate.js';
import {
  STRATEGY_PARAMS,
  type Param,
  type StrategyParams,
} from '../strategy/params.js';
import {
  ALLOWED_REGIMES,
  STRATEGY_VERSION,
} from '../strategy/trend-continuation.js';

// Replay-only parameter overrides for tuning studies (job 017). Pure (D13).
//
// Live code never reads this: it uses STRATEGY_PARAMS and EXIT_PARAMS as they
// are. The replay CLI parses an override file here, and the replay engine
// threads the result into the setup, the geometry and the exits.
//
// Only the keys below can be overridden. Any other key, including a known
// STRATEGY_PARAMS key that the replay does not thread (features, regime,
// signals, history), refuses: an override that silently did nothing would
// mislabel a study. The candidate filters can only narrow what the strategy
// already allows: regimes are a subset of ALLOWED_REGIMES and the counted
// minimums are at least the D5 gate's.

const allowedRegime = z
  .string()
  .refine((value) => ALLOWED_REGIMES.has(value as Regime), {
    message: `must be one of ${[...ALLOWED_REGIMES].join(', ')}`,
  })
  .transform((value) => value as Regime);

const regimeList = z
  .array(allowedRegime)
  .min(1)
  .refine((list) => new Set(list).size === list.length, {
    message: 'regimes must not repeat',
  });

const positive = z.number().finite().positive();
const count = (max: number) => z.number().int().min(1).max(max);

export const TUNING_SCHEMA = z
  .strictObject({
    // trend_continuation setup.
    pullbackLookback1hBars: count(48),
    pullbackTouchAtr: z.number().finite().min(-2).max(2),
    resumption15mBars: count(32),
    // Geometry.
    stopAtrMin: positive,
    stopAtrMax: positive,
    stopBufferAtr: z.number().finite().min(0).max(2),
    tp1R: positive,
    tp2R: positive,
    trailAtrMultiple: positive,
    timeStop15mBars: count(4 * 96),
    // Exits.
    tp1ExitFraction: z.string().regex(/^(0\.[0-9]*[1-9]|1)$/),
    breakevenAfterTp1: z.boolean(),
    // Candidate filters (narrow only).
    allowedMarketRegimes: regimeList,
    allowedAssetRegimes: regimeList,
    minCountedSignals: z.number().int().min(GATE_RULES.minSignals).max(20),
    minFamilies: z.number().int().min(GATE_RULES.minFamilies).max(11),
    /** Drop a candidate whose entry is more than this many 1H ATRs above the swing low. */
    maxEntryAboveSwingLowAtr: positive,
  })
  .partial()
  .refine(
    (o) =>
      (o.stopAtrMin ?? STRATEGY_PARAMS.stopAtrMin.value) <=
      (o.stopAtrMax ?? STRATEGY_PARAMS.stopAtrMax.value),
    { message: 'stopAtrMin must not exceed stopAtrMax' },
  )
  .refine(
    (o) =>
      (o.tp1R ?? STRATEGY_PARAMS.tp1R.value) <=
      (o.tp2R ?? STRATEGY_PARAMS.tp2R.value),
    { message: 'tp1R must not exceed tp2R' },
  );

export type TuningOverride = z.infer<typeof TUNING_SCHEMA>;

export interface Tuning {
  readonly strategyVersion: string;
  readonly override: TuningOverride;
  readonly params: StrategyParams;
  readonly exitParams: ExitParams;
  readonly allowedMarketRegimes: ReadonlySet<Regime>;
  readonly allowedAssetRegimes: ReadonlySet<Regime>;
  readonly minCountedSignals: number;
  readonly minFamilies: number;
  readonly maxEntryAboveSwingLowAtr: number | undefined;
}

/** A tuning version name: never the default version, never the test split. */
export const TUNING_VERSION =
  /^trend_continuation-tune-[a-z0-9][a-z0-9-]{0,39}$/;

export type TuningResult =
  | { readonly ok: true; readonly tuning: Tuning }
  | { readonly ok: false; readonly message: string };

function tuned<T>(value: T): Param<T> {
  return Object.freeze({ value, provisional: true, source: 'builder' });
}

/** Parses an override (already JSON-decoded) for `strategyVersion`. */
export function parseTuning(
  raw: unknown,
  strategyVersion: string,
): TuningResult {
  if (
    !TUNING_VERSION.test(strategyVersion) ||
    strategyVersion === STRATEGY_VERSION
  ) {
    return {
      ok: false,
      message: `--strategy-version must match ${TUNING_VERSION.source}`,
    };
  }
  const parsed = TUNING_SCHEMA.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join('.') ?? '';
    const keys =
      issue?.code === 'unrecognized_keys'
        ? ` ${issue.keys.map((key) => JSON.stringify(key.slice(0, 64))).join(', ')}`
        : '';
    return {
      ok: false,
      message: `invalid params${where === '' ? '' : ` at ${where}`}: ${issue?.message ?? 'invalid'}${keys}`,
    };
  }
  const o = parsed.data;
  const params: Record<string, Param<unknown>> = { ...STRATEGY_PARAMS };
  for (const key of [
    'pullbackLookback1hBars',
    'pullbackTouchAtr',
    'resumption15mBars',
    'stopAtrMin',
    'stopAtrMax',
    'stopBufferAtr',
    'tp1R',
    'tp2R',
    'trailAtrMultiple',
    'timeStop15mBars',
  ] as const) {
    const value = o[key];
    if (value !== undefined) params[key] = tuned(value);
  }
  return {
    ok: true,
    tuning: {
      strategyVersion,
      override: o,
      params: Object.freeze(params) as StrategyParams,
      exitParams: Object.freeze({
        tp1ExitFraction:
          o.tp1ExitFraction === undefined
            ? EXIT_PARAMS.tp1ExitFraction
            : tuned(o.tp1ExitFraction),
        breakevenAfterTp1:
          o.breakevenAfterTp1 === undefined
            ? EXIT_PARAMS.breakevenAfterTp1
            : tuned(o.breakevenAfterTp1),
      }),
      allowedMarketRegimes: new Set(o.allowedMarketRegimes ?? ALLOWED_REGIMES),
      allowedAssetRegimes: new Set(o.allowedAssetRegimes ?? ALLOWED_REGIMES),
      minCountedSignals: o.minCountedSignals ?? GATE_RULES.minSignals,
      minFamilies: o.minFamilies ?? GATE_RULES.minFamilies,
      maxEntryAboveSwingLowAtr: o.maxEntryAboveSwingLowAtr,
    },
  };
}

/** Whether a candidate passes the tuning filters (all pass without tuning). */
export function passesTuning(
  candidate: Candidate,
  tuning: Tuning | undefined,
): boolean {
  if (tuning === undefined) return true;
  if (!tuning.allowedMarketRegimes.has(candidate.marketRegime.regime)) {
    return false;
  }
  if (!tuning.allowedAssetRegimes.has(candidate.assetRegime.regime)) {
    return false;
  }
  if (candidate.gate.counted.length < tuning.minCountedSignals) return false;
  if (candidate.gate.families.length < tuning.minFamilies) return false;
  const limit = tuning.maxEntryAboveSwingLowAtr;
  if (limit !== undefined) {
    const g = candidate.geometry;
    if (g.entryReference.minus(g.swingLow).greaterThan(g.atr1h.times(limit))) {
      return false;
    }
  }
  return true;
}
