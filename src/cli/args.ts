export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | true>;
}

/** "--confirm abc --high-risk dosya.json" -> { positional: ['dosya.json'], flags: { confirm: 'abc', 'high-risk': true } } */
export function parseArgs(argv: readonly string[], booleanFlags: readonly string[] = []): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
        continue;
      }
      const name = arg.slice(2);
      const next = argv[i + 1];
      if (!booleanFlags.includes(name) && next !== undefined && !next.startsWith('--')) {
        flags[name] = next;
        i++;
      } else {
        flags[name] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

export function flagString(args: ParsedArgs, name: string): string | null {
  const v = args.flags[name];
  return typeof v === 'string' ? v : null;
}
