import { styleText } from 'node:util';
import { redact } from './redact.ts';

/**
 * Konsol çıktısı. Her satır maskelemeden geçer. Çıktı kısa tutulur: ayrıntı dosyalara yazılır.
 * DM_QUIET=1 ise yalnız uyarı ve hatalar basılır (testler için).
 */
const quiet = (): boolean => process.env['DM_QUIET'] === '1';

function out(line: string): void {
  if (!quiet()) process.stdout.write(`${redact(line)}\n`);
}

export const log = {
  title(text: string): void {
    out(styleText('bold', text));
  },
  info(text: string): void {
    out(`  ${text}`);
  },
  ok(text: string): void {
    out(`${styleText('green', '  OK ')} ${text}`);
  },
  warn(text: string): void {
    process.stdout.write(`${styleText('yellow', '  !! ')} ${redact(text)}\n`);
  },
  fail(text: string): void {
    process.stdout.write(`${styleText('red', '  XX ')} ${redact(text)}\n`);
  },
  plain(text: string): void {
    out(text);
  },
  blank(): void {
    out('');
  },
};

/** Basit sabit genişlikli tablo (Markdown değil, terminal için). */
export function table(rows: string[][], headers: string[]): string {
  const all = [headers, ...rows];
  const widths = headers.map((_, i) => Math.min(48, Math.max(...all.map((r) => (r[i] ?? '').length))));
  const fmt = (r: string[]): string =>
    r.map((cell, i) => {
      const w = widths[i] ?? 10;
      const c = cell.length > w ? `${cell.slice(0, w - 1)}…` : cell;
      return c.padEnd(w);
    }).join('  ');
  return [fmt(headers), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(fmt)].join('\n');
}
