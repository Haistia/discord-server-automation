import { withRoleRanks } from '../analysis/index.ts';
import { bitsToNames, labelOf, parseBits } from '../discord/permissions.ts';
import type { ChannelInfo, PermissionOverwriteInfo, RoleInfo, Snapshot } from './types.ts';

/**
 * İki anlık görüntü arasındaki yapılandırma farkı: "önceki düzenlemeden sonra ne değişti / ne bozuldu".
 * Sık değişen alanlar (son mesaj, üye sayıları) karşılaştırılmaz.
 */

export interface ObjectChange {
  id: string;
  name: string;
  changes: string[];
}

export interface SnapshotDiff {
  from: string;
  to: string;
  guild: string[];
  channelsAdded: { id: string; name: string; typeName: string }[];
  channelsRemoved: { id: string; name: string; typeName: string }[];
  channelsChanged: ObjectChange[];
  rolesAdded: { id: string; name: string }[];
  rolesRemoved: { id: string; name: string }[];
  rolesChanged: ObjectChange[];
  /** İzin değişikliği olan kanal sayısı (raporda öne çıkarılır). */
  permissionChanges: number;
  empty: boolean;
}

const q = (v: unknown): string => (v === null || v === undefined || v === '' ? '(boş)' : JSON.stringify(v));

function permDiff(label: string, before: string, after: string): string[] {
  const b = parseBits(before);
  const a = parseBits(after);
  const added = bitsToNames(a & ~b);
  const removed = bitsToNames(b & ~a);
  const out: string[] = [];
  if (added.length) out.push(`${label} eklendi: ${added.map(labelOf).join(', ')}`);
  if (removed.length) out.push(`${label} kaldırıldı: ${removed.map(labelOf).join(', ')}`);
  return out;
}

function overwriteName(o: PermissionOverwriteInfo): string {
  return o.type === 'role' ? (o.targetName ?? `rol ${o.id}`) : `üye ${o.id}`;
}

function overwriteChanges(before: PermissionOverwriteInfo[], after: PermissionOverwriteInfo[]): string[] {
  const out: string[] = [];
  const bMap = new Map(before.map((o) => [o.id, o]));
  const aMap = new Map(after.map((o) => [o.id, o]));
  for (const [id, o] of aMap) {
    const prev = bMap.get(id);
    if (!prev) {
      out.push(`izin kuralı eklendi (${overwriteName(o)}): izin ${o.allowNames.join(', ') || '-'}, engel ${o.denyNames.join(', ') || '-'}`);
      continue;
    }
    const lines = [...permDiff(`${overwriteName(o)} izni`, prev.allow, o.allow), ...permDiff(`${overwriteName(o)} engeli`, prev.deny, o.deny)];
    out.push(...lines);
  }
  for (const [id, o] of bMap) {
    if (!aMap.has(id)) out.push(`izin kuralı kaldırıldı (${overwriteName(o)}): izin ${o.allowNames.join(', ') || '-'}, engel ${o.denyNames.join(', ') || '-'}`);
  }
  return out;
}

function channelChanges(a: ChannelInfo, b: ChannelInfo): string[] {
  const out: string[] = [];
  if (a.name !== b.name) out.push(`ad: ${q(a.name)} -> ${q(b.name)}`);
  if (a.parentId !== b.parentId) out.push(`kategori: ${q(a.parentName)} -> ${q(b.parentName)}`);
  if (a.position !== b.position) out.push(`sıra: ${a.position} -> ${b.position}`);
  if (a.topic !== b.topic) out.push(`konu: ${q(a.topic)} -> ${q(b.topic)}`);
  if (a.nsfw !== b.nsfw) out.push(`yaş sınırı (nsfw): ${a.nsfw} -> ${b.nsfw}`);
  if (a.rateLimitPerUser !== b.rateLimitPerUser) out.push(`yavaş mod: ${q(a.rateLimitPerUser)} -> ${q(b.rateLimitPerUser)}`);
  if (a.bitrate !== b.bitrate) out.push(`bitrate: ${q(a.bitrate)} -> ${q(b.bitrate)}`);
  if (a.userLimit !== b.userLimit) out.push(`kişi sınırı: ${q(a.userLimit)} -> ${q(b.userLimit)}`);
  if (a.permissionsSynced !== b.permissionsSynced && b.permissionsSynced !== null) {
    out.push(b.permissionsSynced ? 'izinler artık kategoriyle eşit' : 'izinler artık kategoriyle EŞİT DEĞİL');
  }
  if (a.everyoneCanView !== b.everyoneCanView) out.push(b.everyoneCanView ? '@everyone artık bu kanalı GÖREBİLİYOR' : '@everyone artık bu kanalı göremiyor');
  out.push(...overwriteChanges(a.permissionOverwrites, b.permissionOverwrites));
  return out;
}

function roleChanges(a: RoleInfo, b: RoleInfo): string[] {
  const out: string[] = [];
  if (a.name !== b.name) out.push(`ad: ${q(a.name)} -> ${q(b.name)}`);
  if (a.colorHex !== b.colorHex) out.push(`renk: ${a.colorHex} -> ${b.colorHex}`);
  if (a.hoist !== b.hoist) out.push(`ayrı göster: ${a.hoist} -> ${b.hoist}`);
  if (a.mentionable !== b.mentionable) out.push(`bahsedilebilir: ${a.mentionable} -> ${b.mentionable}`);
  if (a.rank !== b.rank) out.push(`hiyerarşi sırası: ${a.rank} -> ${b.rank}`);
  out.push(...permDiff('yetki', a.permissions, b.permissions));
  return out;
}

export function diffSnapshots(fromInput: Snapshot, toInput: Snapshot): SnapshotDiff {
  // rank alanı eklenmeden önce alınmış yedeklerde sıra yeniden hesaplanır (yanlış "sıra değişti" satırı çıkmasın).
  const from = withRoleRanks(fromInput);
  const to = withRoleRanks(toInput);
  const guild: string[] = [];
  const g1 = from.guild;
  const g2 = to.guild;
  const gField = (label: string, x: unknown, y: unknown): void => {
    if (JSON.stringify(x) !== JSON.stringify(y)) guild.push(`${label}: ${q(x)} -> ${q(y)}`);
  };
  gField('ad', g1.name, g2.name);
  gField('açıklama', g1.description, g2.description);
  gField('doğrulama seviyesi', g1.verificationLevel, g2.verificationLevel);
  gField('içerik filtresi', g1.explicitContentFilter, g2.explicitContentFilter);
  gField('varsayılan bildirim', g1.defaultMessageNotifications, g2.defaultMessageNotifications);
  gField('moderasyon 2FA', g1.mfaLevel, g2.mfaLevel);
  gField('dil', g1.preferredLocale, g2.preferredLocale);
  gField('sistem kanalı', g1.systemChannelId, g2.systemChannelId);
  gField('kurallar kanalı', g1.rulesChannelId, g2.rulesChannelId);
  gField('topluluk güncellemeleri kanalı', g1.publicUpdatesChannelId, g2.publicUpdatesChannelId);
  gField('AFK kanalı', g1.afkChannelId, g2.afkChannelId);
  gField('özellikler', g1.features, g2.features);
  gField('onboarding açık', from.onboarding?.enabled ?? null, to.onboarding?.enabled ?? null);
  gField('botun en yüksek rolü (sıra)', from.bot.highestRole?.rank ?? null, to.bot.highestRole?.rank ?? null);

  const c1 = new Map(from.channels.map((c) => [c.id, c]));
  const c2 = new Map(to.channels.map((c) => [c.id, c]));
  const channelsAdded = to.channels.filter((c) => !c1.has(c.id)).map((c) => ({ id: c.id, name: c.name, typeName: c.typeName }));
  const channelsRemoved = from.channels.filter((c) => !c2.has(c.id)).map((c) => ({ id: c.id, name: c.name, typeName: c.typeName }));
  const channelsChanged: ObjectChange[] = [];
  let permissionChanges = 0;
  for (const [id, a] of c1) {
    const b = c2.get(id);
    if (!b) continue;
    const changes = channelChanges(a, b);
    if (changes.length) {
      channelsChanged.push({ id, name: b.name, changes });
      if (changes.some((x) => x.includes('izin') || x.includes('@everyone') || x.includes('kategoriyle'))) permissionChanges++;
    }
  }

  const r1 = new Map(from.roles.map((r) => [r.id, r]));
  const r2 = new Map(to.roles.map((r) => [r.id, r]));
  const rolesAdded = to.roles.filter((r) => !r1.has(r.id)).map((r) => ({ id: r.id, name: r.name }));
  const rolesRemoved = from.roles.filter((r) => !r2.has(r.id)).map((r) => ({ id: r.id, name: r.name }));
  const rolesChanged: ObjectChange[] = [];
  for (const [id, a] of r1) {
    const b = r2.get(id);
    if (!b) continue;
    const changes = roleChanges(a, b);
    if (changes.length) rolesChanged.push({ id, name: b.name, changes });
  }

  const empty =
    guild.length + channelsAdded.length + channelsRemoved.length + channelsChanged.length + rolesAdded.length + rolesRemoved.length + rolesChanged.length === 0;
  return {
    from: from.capturedAt,
    to: to.capturedAt,
    guild,
    channelsAdded,
    channelsRemoved,
    channelsChanged,
    rolesAdded,
    rolesRemoved,
    rolesChanged,
    permissionChanges,
    empty,
  };
}

export function renderDiff(d: SnapshotDiff, fromLabel: string, toLabel: string): string {
  const lines: string[] = [`# Yapılandırma farkı`, '', `- Önce: ${fromLabel} (${d.from})`, `- Sonra: ${toLabel} (${d.to})`, ''];
  if (d.empty) return [...lines, 'Fark yok: kanal, rol, izin ve sunucu ayarları aynı.', ''].join('\n');
  lines.push(
    `Özet: ${d.channelsChanged.length} kanal değişti (${d.permissionChanges} tanesinde izin değişikliği), ` +
      `${d.channelsAdded.length} kanal eklendi, ${d.channelsRemoved.length} kanal silindi, ` +
      `${d.rolesChanged.length} rol değişti, ${d.rolesAdded.length} rol eklendi, ${d.rolesRemoved.length} rol silindi.`,
    '',
  );
  if (d.guild.length) lines.push('## Sunucu ayarları', '', ...d.guild.map((x) => `- ${x}`), '');
  if (d.channelsRemoved.length) lines.push('## Silinen kanallar', '', ...d.channelsRemoved.map((c) => `- ${c.name} (${c.typeName}, ${c.id})`), '');
  if (d.channelsAdded.length) lines.push('## Eklenen kanallar', '', ...d.channelsAdded.map((c) => `- ${c.name} (${c.typeName}, ${c.id})`), '');
  if (d.channelsChanged.length) {
    lines.push('## Değişen kanallar', '');
    for (const c of d.channelsChanged) lines.push(`- **${c.name}** (${c.id})`, ...c.changes.map((x) => `  - ${x}`));
    lines.push('');
  }
  if (d.rolesRemoved.length) lines.push('## Silinen roller', '', ...d.rolesRemoved.map((r) => `- ${r.name} (${r.id})`), '');
  if (d.rolesAdded.length) lines.push('## Eklenen roller', '', ...d.rolesAdded.map((r) => `- ${r.name} (${r.id})`), '');
  if (d.rolesChanged.length) {
    lines.push('## Değişen roller', '');
    for (const r of d.rolesChanged) lines.push(`- **${r.name}** (${r.id})`, ...r.changes.map((x) => `  - ${x}`));
    lines.push('');
  }
  return lines.join('\n');
}
