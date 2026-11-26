// A small `--flag value` parser for the M1 commands. A missing, unknown or
// repeated flag is a usage error naming the flag; values are checked by the
// caller.

export type FlagsResult =
  | {
      readonly ok: true;
      readonly values: Readonly<Record<string, string>>;
      readonly switches: ReadonlySet<string>;
    }
  | { readonly ok: false; readonly message: string };

export function parseFlags(
  argv: readonly string[],
  spec: {
    readonly required: readonly string[];
    readonly optional?: readonly string[];
    readonly switches?: readonly string[];
  },
): FlagsResult {
  const valueFlags = [...spec.required, ...(spec.optional ?? [])];
  const switchFlags = spec.switches ?? [];
  const values: Record<string, string> = {};
  const switches = new Set<string>();
  for (let at = 0; at < argv.length; at += 1) {
    const token = argv[at] as string;
    if (switchFlags.includes(token)) {
      if (switches.has(token))
        return { ok: false, message: `${token} is repeated` };
      switches.add(token);
      continue;
    }
    if (!valueFlags.includes(token)) {
      return {
        ok: false,
        message: `unknown argument: ${JSON.stringify(token.slice(0, 64))}`,
      };
    }
    if (values[token] !== undefined) {
      return { ok: false, message: `${token} is repeated` };
    }
    const value = argv[at + 1];
    if (value === undefined || value.startsWith('--')) {
      return { ok: false, message: `${token} needs a value` };
    }
    values[token] = value;
    at += 1;
  }
  const missing = spec.required.filter((flag) => values[flag] === undefined);
  if (missing.length > 0) {
    return { ok: false, message: `missing ${missing.join(', ')}` };
  }
  return { ok: true, values, switches };
}
