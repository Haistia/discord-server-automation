import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { AppPaths } from '../config/env.ts';
import type { Snapshot } from '../inventory/types.ts';
import { ensureDir, readJson, readText, sha256, stamp, writeJson, writeText } from '../util/fs.ts';
import { redactDeep } from '../util/redact.ts';

/**
 * Yedekler data/backups/ altında tarihli JSON olarak durur. index.json makine için,
 * data/reports/BACKUP_MANIFEST.md insan için güncel listedir.
 */

export interface BackupEntry {
  file: string;
  createdAt: string;
  reason: string;
  sha256: string;
  bytes: number;
  guildId: string;
  guildName: string;
  counts: {
    categories: number;
    channels: number;
    roles: number;
    overwrites: number;
    webhooks: number | null;
    integrations: number | null;
    pinnedMessages: number;
  };
  unavailable: string[];
}

function indexFile(paths: AppPaths): string {
  return path.join(paths.backups, 'index.json');
}

export function listBackups(paths: AppPaths): BackupEntry[] {
  const file = indexFile(paths);
  if (!existsSync(file)) return [];
  return readJson<BackupEntry[]>(file);
}

function countsOf(s: Snapshot): BackupEntry['counts'] {
  return {
    categories: s.channels.filter((c) => c.type === 4).length,
    channels: s.channels.filter((c) => c.type !== 4).length,
    roles: s.roles.length,
    overwrites: s.channels.reduce((n, c) => n + c.permissionOverwrites.length, 0),
    webhooks: s.webhooks?.length ?? null,
    integrations: s.integrations?.length ?? null,
    pinnedMessages: Object.values(s.pins).reduce((n, list) => n + list.length, 0),
  };
}

/** Yedeği yazar. Gizli bilgi taraması writeJson içinde yapılır; bulunursa yazma reddedilir. */
export function writeBackup(snapshot: Snapshot, paths: AppPaths, reason: string, now: Date = new Date()): BackupEntry {
  ensureDir(paths.backups);
  const clean = redactDeep(snapshot);
  const fileName = `${stamp(now)}_${snapshot.guild.id}.json`;
  const full = path.join(paths.backups, fileName);
  const text = writeJson(full, clean);
  const entry: BackupEntry = {
    file: fileName,
    createdAt: snapshot.capturedAt,
    reason,
    sha256: sha256(text),
    bytes: Buffer.byteLength(text, 'utf8'),
    guildId: snapshot.guild.id,
    guildName: snapshot.guild.name,
    counts: countsOf(snapshot),
    unavailable: snapshot.unavailable.map((u) => u.section),
  };
  const entries = listBackups(paths).filter((e) => e.file !== fileName);
  entries.push(entry);
  writeJson(indexFile(paths), entries);
  writeText(path.join(paths.reports, 'BACKUP_MANIFEST.md'), renderBackupManifest(entries));
  return entry;
}

export class BackupIntegrityError extends Error {
  override name = 'BackupIntegrityError';
}

/** Yedek dosya adı: klasör ayırıcısı, ".." öneki ya da Windows akış adı (":") içeremez. */
const BACKUP_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/;

/** "latest" ya da dosya adı ile yedeği yükler ve özetini (sha256) doğrular. */
export function loadBackup(paths: AppPaths, ref = 'latest'): { entry: BackupEntry; snapshot: Snapshot } {
  const entries = listBackups(paths);
  const entry = ref === 'latest' ? entries.at(-1) : entries.find((e) => e.file === ref || e.file === path.basename(ref));
  if (!entry) throw new BackupIntegrityError(ref === 'latest' ? 'Hiç yedek yok. Önce `npm run backup` çalıştır.' : `Yedek bulunamadı: ${ref}`);
  // index.json elle değiştirilmişse kayıt data/backups dışını gösterebilir.
  if (typeof entry.file !== 'string' || !BACKUP_FILE.test(entry.file) || entry.file === 'index.json') {
    throw new BackupIntegrityError(`Yedek kaydı geçersiz dosya adı içeriyor (data/backups dışına çıkamaz): ${String(entry.file)}`);
  }
  const full = path.join(paths.backups, entry.file);
  if (!existsSync(full)) throw new BackupIntegrityError(`Yedek dosyası eksik: ${entry.file}`);
  const text = readText(full);
  if (sha256(text) !== entry.sha256) {
    throw new BackupIntegrityError(`Yedek dosyası değişmiş (sha256 uyuşmuyor): ${entry.file}`);
  }
  return { entry, snapshot: JSON.parse(text) as Snapshot };
}

/** index.json'da olmayan (elle kopyalanmış) yedek dosyaları. */
export function strayBackupFiles(paths: AppPaths): string[] {
  if (!existsSync(paths.backups)) return [];
  const known = new Set(listBackups(paths).map((e) => e.file));
  return readdirSync(paths.backups).filter(
    (f) => f.endsWith('.json') && f !== 'index.json' && !known.has(f) && statSync(path.join(paths.backups, f)).isFile(),
  );
}

export function renderBackupManifest(entries: BackupEntry[]): string {
  const rows = entries
    .slice()
    .reverse()
    .map(
      (e) =>
        `| ${e.createdAt.replace('T', ' ').slice(0, 19)} | \`${e.file}\` | ${e.reason} | ${e.counts.categories} / ${e.counts.channels} | ${e.counts.roles} | ${e.counts.overwrites} | ${e.counts.pinnedMessages} | ${(e.bytes / 1024).toFixed(1)} KB | \`${e.sha256.slice(0, 12)}\` |`,
    );
  return [
    '# Yedek Manifestosu',
    '',
    'Araç her `backup`, `audit` ve her `apply` öncesinde sunucu yapılandırmasının tarihli bir JSON yedeğini alır.',
    'Bu dosya otomatik üretilir; elle düzenleme.',
    '',
    `Toplam yedek: **${entries.length}**. Dosyalar: \`data/backups/\` (git dışı, yalnız bu bilgisayarda).`,
    '',
    '| Zaman | Dosya | Neden | Kategori / Kanal | Rol | İzin kaydı | Sabit mesaj | Boyut | sha256 |',
    '|---|---|---|---|---|---|---|---|---|',
    ...rows,
    '',
    '## Yedekte ne var',
    '',
    '- Sunucu ayarları (doğrulama seviyesi, sistem/kurallar kanalı, özellikler)',
    '- Tüm kategori ve kanallar: ad, tür, sıra, konu, yavaş mod, izin üzerine yazmaları (allow/deny)',
    '- Tüm roller: ad, renk, sıra, yetkiler, managed bilgisi, üye sayısı',
    '- Entegrasyonlar (botlar), webhook\'lar (tokensız), emoji ve çıkartma listesi, planlı etkinlikler',
    '- Otomatik moderasyon kuralları (yalnız sayılar ve türler), onboarding ve karşılama ekranı',
    '- Sabitlenmiş mesajların metaverisi (yazar, tarih, uzunluk); içerik yalnız botun kendi mesajları için',
    '',
    '## Yedekte bilerek olmayanlar',
    '',
    '- Bot tokenı, webhook tokenları ve URL\'leri, davet bağlantıları',
    '- Üye listesi, kullanıcı adları (sunucu sahibi dahil, yalnız ID), yasak listesi',
    '- Mesaj geçmişi ve başkalarının mesaj içerikleri',
    '',
    '## Geri yükleme sınırları',
    '',
    'Yedek, yeniden adlandırma, taşıma, izin ve rol ayarlarının geri alınması için yeterlidir (`npm run rollback`).',
    'Silinmiş bir kanal ya da rol aynı ayarlarla yeniden kurulabilir, ancak **ID\'si değişir ve mesaj geçmişi geri gelmez**.',
    '',
  ].join('\n');
}
