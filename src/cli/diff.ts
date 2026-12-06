import path from 'node:path';
import { listBackups, loadBackup } from '../backup/backup.ts';
import { PROJECT_ROOT } from '../config/env.ts';
import { diffSnapshots, renderDiff } from '../inventory/diff.ts';
import { captureSnapshot } from '../inventory/inspector.ts';
import type { Snapshot } from '../inventory/types.ts';
import { stamp, writeText } from '../util/fs.ts';
import { log } from '../util/log.ts';
import { parseArgs } from './args.ts';
import { createContext } from './context.ts';

/**
 * npm run diff -- [önceki-yedek] [sonraki-yedek|live]
 * Varsayılan: en son yedek ile canlı durum (salt okuma). "Önceki düzenlemeden sonra ne bozuldu" sorusunun aracı.
 * Örnek: npm run diff -- 2026-12-06_120000_<guildId>.json live
 */
export async function run(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const ctx = createContext();
  const backups = listBackups(ctx.paths);
  const fromRef = args.positional[0] ?? 'latest';
  const toRef = args.positional[1] ?? 'live';
  if (backups.length === 0) {
    log.fail('Karşılaştırılacak yedek yok. Önce: npm run backup');
    return 2;
  }
  const from = loadBackup(ctx.paths, fromRef);
  let to: Snapshot;
  let toLabel: string;
  if (toRef === 'live') {
    log.info('.. canlı durum okunuyor (salt okuma)');
    to = await captureSnapshot(ctx.api);
    toLabel = 'canlı sunucu';
  } else {
    const loaded = loadBackup(ctx.paths, toRef);
    to = loaded.snapshot;
    toLabel = loaded.entry.file;
  }
  const diff = diffSnapshots(from.snapshot, to);
  const text = renderDiff(diff, from.entry.file, toLabel);
  const file = path.join(ctx.paths.reports, `${stamp()}_DIFF.md`);
  writeText(file, text);
  log.plain(text);
  log.info(`Rapor: ${path.relative(PROJECT_ROOT, file)}`);
  return 0;
}
