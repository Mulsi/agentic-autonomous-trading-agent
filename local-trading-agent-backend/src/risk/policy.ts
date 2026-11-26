import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { Decimal } from '../shared/decimal.js';
import { EV_PARAMS } from '../stats/ev.js';

// RISK_POLICY.yaml (§8, S7a). The file holds the §8 provisional paper values
// verbatim. The loader checks it with zod: unknown keys, a missing key, a
// wrong type or a changed hard rule refuse it, and the process refuses to
// start (src/main.ts). Hard rules (the gate numbers, 48 entries, paper mode,
// WAIT, every `require_*` and safety flag) are literals here, so a policy file
// can never loosen them. Numbers that feed money math become Decimal.

/** The app-root policy file: `src/risk` and `dist/risk` are both two levels down. */
export const RISK_POLICY_PATH = join(
  import.meta.dirname,
  '..',
  '..',
  'RISK_POLICY.yaml',
);

export class RiskPolicyError extends Error {
  override readonly name = 'RiskPolicyError';
}

const decimal = z
  .number()
  .refine((value) => Number.isFinite(value) && value >= 0, {
    message: 'must be a finite number >= 0',
  })
  .transform((value) => new Decimal(String(value)));

const positiveDecimal = decimal.refine((value) => value.greaterThan(0), {
  message: 'must be > 0',
});

const percent = positiveDecimal.refine(
  (value) => value.lessThanOrEqualTo(100),
  {
    message: 'must be at most 100',
  },
);

const count = z
  .number()
  .refine((value) => Number.isSafeInteger(value) && value >= 1, {
    message: 'must be an integer >= 1',
  });

const policySchema = z
  .strictObject({
    system: z.strictObject({
      mode: z.literal('paper'),
      default_action: z.literal('WAIT'),
      max_entries_per_asset_rolling_24h: z.literal(48),
    }),
    entry: z.strictObject({
      minimum_signals: z.literal(5),
      minimum_signal_families: z.literal(3),
      minimum_independence_groups: z.literal(2),
      max_counted_signals_per_family: z.literal(2),
      require_data_health: z.literal(true),
      require_reconciliation_clean: z.literal(true),
      require_known_positive_ev: z.literal(true),
      min_reward_risk_tp1: positiveDecimal,
      stats_min_samples: count,
    }),
    sizing: z.strictObject({
      paper_starting_equity_usdt: positiveDecimal,
      risk_fraction_per_trade: positiveDecimal.refine((v) => v.lessThan(1), {
        message: 'must be below 1',
      }),
      stop_atr_min: positiveDecimal,
      stop_atr_max: positiveDecimal,
    }),
    portfolio: z.strictObject({
      max_concurrent_positions: count,
      max_asset_exposure_pct: percent,
      max_total_exposure_pct: percent,
      daily_loss_limit_pct: percent,
      cooldown_after_stop_minutes: count,
    }),
    execution: z.strictObject({
      max_spread_bps: positiveDecimal,
      paper_slippage_bps: decimal,
      paper_taker_fee_bps: decimal,
      reject_on_stale_data: z.literal(true),
      unknown_order_blocks_new_entries: z.literal(true),
    }),
    thesis_health: z.strictObject({
      bad_action: z.literal('CLOSE_50_THEN_REASSESS'),
      critical_action: z.literal('EMERGENCY_CLOSE'),
    }),
    safety: z.strictObject({
      kill_on_reconciliation_failure: z.literal(true),
      kill_on_unexpected_position: z.literal(true),
      kill_on_database_integrity_failure: z.literal(true),
    }),
    provisional: z.literal(true),
  })
  .superRefine((policy, context) => {
    // EV (M3 evFor) applies its own minimum; the two must be one number.
    if (policy.entry.stats_min_samples !== EV_PARAMS.statsMinSamples.value) {
      context.addIssue({
        code: 'custom',
        path: ['entry', 'stats_min_samples'],
        message: `must equal the EV minimum ${String(EV_PARAMS.statsMinSamples.value)}`,
      });
    }
    if (policy.sizing.stop_atr_min.greaterThan(policy.sizing.stop_atr_max)) {
      context.addIssue({
        code: 'custom',
        path: ['sizing', 'stop_atr_min'],
        message: 'must not exceed stop_atr_max',
      });
    }
    if (
      policy.portfolio.max_asset_exposure_pct.greaterThan(
        policy.portfolio.max_total_exposure_pct,
      )
    ) {
      context.addIssue({
        code: 'custom',
        path: ['portfolio', 'max_asset_exposure_pct'],
        message: 'must not exceed max_total_exposure_pct',
      });
    }
  });

export type RiskPolicy = z.output<typeof policySchema>;

/** Checks a parsed policy document. Throws RiskPolicyError naming the field. */
export function parseRiskPolicy(document: unknown): RiskPolicy {
  const result = policySchema.safeParse(document);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const path = issue?.path.map(String).join('.') ?? '';
  throw new RiskPolicyError(
    `RISK_POLICY.yaml is invalid at ${path === '' ? 'the top level' : path}: ${issue?.message ?? 'unknown error'}`,
  );
}

/** Parses YAML text strictly: no aliases, no duplicate keys. */
export function parseRiskPolicyText(text: string): RiskPolicy {
  let document: unknown;
  try {
    document = parse(text, {
      strict: true,
      uniqueKeys: true,
      maxAliasCount: 0,
      prettyErrors: false,
    });
  } catch {
    throw new RiskPolicyError('RISK_POLICY.yaml is not valid YAML');
  }
  return parseRiskPolicy(document);
}

/** Reads and checks the policy file. A missing or invalid file throws. */
export function loadRiskPolicy(
  path: string = RISK_POLICY_PATH,
  read: (path: string) => string = (file) => readFileSync(file, 'utf8'),
): RiskPolicy {
  let text: string;
  try {
    text = read(path);
  } catch {
    throw new RiskPolicyError('RISK_POLICY.yaml is missing or unreadable');
  }
  return parseRiskPolicyText(text);
}
