import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { D14_WEEKLY_WINDOW, weeklyWindowSchema } from './window.js';

// The Claude layer's settings (S9, M5). Pure data. Every number here is
// provisional: §9 names the caps (20 and 10) and the efforts (high, medium);
// the builder chose the rest for the human to confirm or replace. None of
// these settings is reachable from Claude.

const SEMVER = /^\d+\.\d+\.\d+$/;

export const callSettingsSchema = z
  .object({
    /** A model alias or id. Letters, digits, dots, dashes and brackets only. */
    model: z.string().regex(/^[A-Za-z0-9.\-[\]]{1,64}$/),
    effort: z.enum(['low', 'medium', 'high']),
    /** Hard timeout per call; the process group is killed after it. */
    timeoutMs: z.int().min(1_000).max(600_000),
  })
  .strict();

export type CallSettings = z.infer<typeof callSettingsSchema>;

export const claudeConfigSchema = z
  .object({
    window: weeklyWindowSchema,
    /** Nightly caps on calls, per kind (§9, provisional). */
    caps: z
      .object({ entry: z.int().min(0), reassess: z.int().min(0) })
      .strict(),
    /** Minimum time between two calls for the same asset. */
    cooldownMs: z.int().min(0),
    calls: z
      .object({ entry: callSettingsSchema, reassess: callSettingsSchema })
      .strict(),
    /** The pinned CLI range: min inclusive, max exclusive. */
    cliVersion: z
      .object({
        min: z.string().regex(SEMVER),
        maxExclusive: z.string().regex(SEMVER),
      })
      .strict(),
    /** The dedicated folder: `work/` (empty cwd) and `config/` live under it. */
    baseDir: z.string().refine(isAbsolute, 'must be absolute'),
    /** The versioned system prompt file. */
    systemPromptPath: z.string().refine(isAbsolute, 'must be absolute'),
    /** stdout above this many bytes kills the call. */
    maxOutputBytes: z
      .int()
      .min(1_024)
      .max(16 * 1024 * 1024),
  })
  .strict();

export type ClaudeConfig = z.infer<typeof claudeConfigSchema>;

/** src/claude and dist/claude are both two levels under the app folder. */
const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const SYSTEM_PROMPT_PATH = join(APP_DIR, 'prompts', 'claude_system.md');

/** Defaults, every value provisional (listed in the M5 build.md). */
export const CLAUDE_DEFAULTS: ClaudeConfig = claudeConfigSchema.parse({
  window: D14_WEEKLY_WINDOW,
  caps: { entry: 20, reassess: 10 },
  cooldownMs: 60 * 60_000,
  calls: {
    entry: { model: 'opus', effort: 'high', timeoutMs: 300_000 },
    reassess: { model: 'opus', effort: 'medium', timeoutMs: 180_000 },
  },
  cliVersion: { min: '2.0.0', maxExclusive: '3.0.0' },
  baseDir: join(tmpdir(), 'local-trading-agent-claude'),
  systemPromptPath: SYSTEM_PROMPT_PATH,
  maxOutputBytes: 1024 * 1024,
});
