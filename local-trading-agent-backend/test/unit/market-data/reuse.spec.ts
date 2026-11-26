import { execFileSync } from 'node:child_process';
import { readAppFile, repoRoot } from '../../fixtures/repo.js';

// S1c criteria 17 and 27 (D13): the REST adapter reuses the S1a and S1b code
// unchanged. Each file is compared byte for byte with its copy on main.

const UNCHANGED = [
  'src/market-data/normalizer.ts',
  'src/market-data/validator.ts',
  'src/market-data/bulk-loader.ts',
  'src/market-data/vision-http.ts',
];

function onMain(path: string): string {
  return execFileSync(
    'git',
    ['show', `main:local-trading-agent-backend/${path}`],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
}

describe('S1a and S1b code is reused unchanged (criteria 17 and 27)', () => {
  it.each(UNCHANGED)('%s is byte-identical to main', (path) => {
    expect(readAppFile(path)).toBe(onMain(path));
  });

  it('binance-spot.ts reuses validateKlines and checkSymbol rather than its own copies', () => {
    const text = readAppFile('src/market-data/binance-spot.ts');

    expect(text).toMatch(
      /import \{[^}]*\bvalidateKlines\b[^}]*\} from '\.\/validator\.js'/,
    );
    expect(text).toMatch(
      /import \{[^}]*\bcheckSymbol\b[^}]*\} from '\.\/binance-vision\.js'/,
    );
    expect(text).not.toMatch(
      /function (?:validateKlines|normalizeKlineRow|checkSymbol)\b/,
    );
  });
});
