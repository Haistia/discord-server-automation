import path from 'node:path';
import { writeBackup } from '../backup/backup.ts';
import { PROJECT_ROOT } from '../config/env.ts';
import { captureSnapshot } from '../inventory/inspector.ts';
import { TOOL_DISPLAY_NAME } from '../meta.ts';
import { log } from '../util/log.ts';
import { createContext, guildIdentityProblems } from './context.ts';

/** npm run backup: salt okunur anlık görüntü + tarihli JSON yedek. */
export async function run(_argv: string[]): Promise<number> {
  const ctx = createContext();
  log.title(`${TOOL_DISPLAY_NAME}: yedek alınıyor (salt okuma)`);
  const snapshot = await captureSnapshot(ctx.api, { onProgress: (m) => log.info(`.. ${m}`) });
  for (const p of guildIdentityProblems(ctx.config, snapshot)) log.warn(p);
  const entry = writeBackup(snapshot, ctx.paths, 'manual');
  ctx.logger.write({ kind: 'backup', action: 'backup', result: 'ok', target: { type: 'guild', id: snapshot.guild.id, name: snapshot.guild.name }, message: entry.file });
  log.ok(`Yedek: ${path.relative(PROJECT_ROOT, path.join(ctx.paths.backups, entry.file))}`);
  log.info(`${entry.counts.categories} kategori, ${entry.counts.channels} kanal, ${entry.counts.roles} rol, ${entry.counts.overwrites} izin kaydı, ${entry.counts.pinnedMessages} sabit mesaj, sha256 ${entry.sha256.slice(0, 12)}`);
  if (snapshot.unavailable.length) log.warn(`Okunamayan bölümler: ${snapshot.unavailable.map((u) => u.section).join(', ')}`);
  return 0;
}
