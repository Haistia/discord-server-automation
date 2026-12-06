import path from 'node:path';
import { analyzeServer } from '../analysis/index.ts';
import { writeBackup } from '../backup/backup.ts';
import { PROJECT_ROOT } from '../config/env.ts';
import { captureSnapshot } from '../inventory/inspector.ts';
import { TOOL_DISPLAY_NAME } from '../meta.ts';
import { renderPermissionsAudit } from '../reports/permissionsAudit.ts';
import { renderServerAudit } from '../reports/serverAudit.ts';
import { buildStructureView } from '../reports/structureView.ts';
import { today, writeJson, writeText } from '../util/fs.ts';
import { log } from '../util/log.ts';
import { createContext, guildIdentityProblems } from './context.ts';

/**
 * npm run audit: salt okunur tam inceleme. Yedek alır ve dört rapor üretir:
 * SERVER_AUDIT.md, PERMISSIONS_AUDIT.md, SERVER_STRUCTURE.json, BACKUP_MANIFEST.md (yedekle birlikte).
 */
export async function run(_argv: string[]): Promise<number> {
  const ctx = createContext();
  log.title(`${TOOL_DISPLAY_NAME}: sunucu denetimi (salt okuma, Discord değişmez)`);
  const snapshot = await captureSnapshot(ctx.api, { onProgress: (m) => log.info(`.. ${m}`) });
  for (const p of guildIdentityProblems(ctx.config, snapshot)) log.warn(p);
  const backup = writeBackup(snapshot, ctx.paths, 'audit');
  const analysis = analyzeServer(snapshot);

  const day = today();
  const files = {
    audit: path.join(ctx.paths.reports, `${day}_SERVER_AUDIT.md`),
    perms: path.join(ctx.paths.reports, `${day}_PERMISSIONS_AUDIT.md`),
    structure: path.join(ctx.paths.reports, `${day}_SERVER_STRUCTURE.json`),
  };
  writeText(files.audit, renderServerAudit(snapshot, analysis));
  writeText(files.perms, renderPermissionsAudit(snapshot, analysis));
  writeJson(files.structure, buildStructureView(snapshot, analysis));
  ctx.logger.write({
    kind: 'audit',
    action: 'audit',
    result: 'ok',
    target: { type: 'guild', id: snapshot.guild.id, name: snapshot.guild.name },
    message: `${analysis.findings.length} bulgu, yedek ${backup.file}`,
  });

  const s = analysis.summary;
  log.blank();
  log.ok(`${s.categories} kategori, ${s.channels} kanal (${s.textChannels} metin, ${s.voiceChannels} ses), ${s.roles} rol (${s.managedRoles} yönetilen), ${s.bots} bot`);
  const sev = s.findingsBySeverity;
  log.info(`Bulgular: kritik ${sev.critical}, yüksek ${sev.high}, orta ${sev.medium}, düşük ${sev.low}, bilgi ${sev.info}`);
  for (const f of analysis.findings.filter((x) => x.severity === 'critical' || x.severity === 'high').slice(0, 10)) log.warn(`[${f.severity}] ${f.title}`);
  log.info(`Türkçeleştirme önerisi: ${analysis.naming.filter((n) => n.changed).length} ad`);
  const missing = analysis.coverage.filter((c) => c.status === 'missing').map((c) => c.area);
  if (missing.length) log.info(`Eksik alanlar: ${missing.join(', ')}`);
  if (snapshot.unavailable.length) log.warn(`Okunamayan bölümler: ${snapshot.unavailable.map((u) => u.section).join(', ')}`);
  log.blank();
  for (const f of [...Object.values(files), path.join(ctx.paths.reports, 'BACKUP_MANIFEST.md')]) log.info(`Rapor: ${path.relative(PROJECT_ROOT, f)}`);
  log.info(`Yedek: data/backups/${backup.file}`);
  return 0;
}
