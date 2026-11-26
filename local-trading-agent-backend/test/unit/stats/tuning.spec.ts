import { EXIT_USAGE, run, type ReplayDeps } from '../../../src/replay.js';
import { parseTuning } from '../../../src/stats/tuning.js';

// Job 017: the replay's --params override accepts only known keys.

describe('replay tuning override', () => {
  it('refuses an unknown param key, in the parser and in the CLI', async () => {
    const parsed = parseTuning(
      { tp1R: 2, notAParam: 1 },
      'trend_continuation-tune-1',
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toContain('notAParam');

    const errors: string[] = [];
    const deps: ReplayDeps = {
      openContext: () =>
        Promise.reject(new Error('must not open the database')),
      bootFailed: () => undefined,
      source: () => {
        throw new Error('must not read candles');
      },
      writeReport: () => {
        throw new Error('must not write a report');
      },
      stderr: (text) => errors.push(text),
      readParams: () => JSON.stringify({ tp1R: 2, notAParam: 1 }),
    };
    const code = await run(
      [
        '--split',
        'train',
        '--params',
        'variant.json',
        '--strategy-version',
        'trend_continuation-tune-1',
      ],
      deps,
    );
    expect(code).toBe(EXIT_USAGE);
    expect(errors.join('')).toContain('notAParam');
  });
});
