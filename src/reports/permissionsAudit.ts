import { isCategory } from '../discord/channelTypes.ts';
import { bitsToNames, CRITICAL_BITS, labelOf } from '../discord/permissions.ts';
import { SEVERITY_ORDER, SEVERITY_TR, withRoleRanks, type FindingArea, type ServerAnalysis } from '../analysis/index.ts';
import {
  channelViewers,
  everyoneRole,
  INTENT_TR,
  managedKind,
  overwriteDiff,
  permissionLabels,
  shortPermissions,
  unmanageableRoles,
  type UnmanageableRole,
} from '../analysis/permissionsAudit.ts';
import { isDecorativeName, templateLeftovers } from '../analysis/naming.ts';
import { capList, displayChannel } from '../analysis/structure.ts';
import type { ChannelInfo, Snapshot } from '../inventory/types.ts';
import { code, esc, finalizeMarkdown, limitsSection, mdTable, reportHeader, summarySection, yesNo } from './serverAudit.ts';

/**
 * PERMISSIONS_AUDIT.md: botun yetkisi ve rol hiyerarşisi, tehlikeli yetkili roller, @everyone,
 * kanal izin kuralları, gizli kanalları kimin gördüğü, eşitlenmemiş kanallar ve webhook'lar.
 * Etkin yetki hesabı analysis/permissionsAudit.ts (o da discord/permissions.ts) ile yapılır.
 */

const PERMISSION_AREAS: ReadonlySet<FindingArea> = new Set<FindingArea>(['security', 'hierarchy', 'permissions', 'roles', 'bots']);
const CRITICAL_NAMES: ReadonlySet<string> = new Set(bitsToNames(CRITICAL_BITS));
/** "Botun yönetemediği roller" tablosunda en fazla satır; kalanı nedenleriyle tek satırda özetlenir. */
const UNMANAGEABLE_ROWS = 15;

function channelCell(c: ChannelInfo): string {
  return isCategory(c.type) ? `**${esc(c.name)}** (kategori)` : esc(displayChannel(c));
}

function botSection(snapshot: Snapshot): string[] {
  const bot = snapshot.bot;
  const perms = bot.isAdministrator
    ? 'Yönetici (Administrator). Yönetici tüm kanal kısıtlamalarını aşar ama rol hiyerarşisini aşmaz.'
    : permissionLabels(bot.permissionNames) || 'yok';
  const lines = [
    '## Bot yetkisi ve hiyerarşi',
    '',
    `- Bot: **${esc(bot.username)}** (kullanıcı ID ${code(bot.userId)}, uygulama ID ${code(bot.applicationId)})`,
    `- Sunucu düzeyinde yetki: ${esc(perms)}`,
    `- En yüksek rol: ${bot.highestRole ? `${esc(bot.highestRole.name)} (hiyerarşide sıra ${bot.highestRole.rank}/${snapshot.roles.length}, Discord konum değeri ${bot.highestRole.position})` : 'yok'}`,
    `- Ayrıcalıklı intent'ler: Message Content ${INTENT_TR[bot.privilegedIntents.messageContent]}, Guild Members ${INTENT_TR[bot.privilegedIntents.guildMembers]}, Presence ${INTENT_TR[bot.privilegedIntents.presence]}`,
    `- Herkese açık bot (başkaları davet edebilir): ${yesNo(bot.publicBot)}`,
    '',
    '### Botun yönetemediği roller',
    '',
  ];
  const all = unmanageableRoles(snapshot);
  if (all.length === 0) return [...lines, 'Bot @everyone dışındaki tüm rolleri yönetebiliyor.', ''];
  // Uzun listede önce önemli roller (üyesi olan, managed ya da tehlikeli yetkili), sonra anlamlı adlı roller;
  // ayraç ve şablon kalıntısı roller en sona kalır. Tablo yine hiyerarşi sırasındadır.
  const leftoverIds = new Set(templateLeftovers(snapshot).roles.map((r) => r.id));
  const important = (u: UnmanageableRole): boolean => (u.role.memberCount ?? 1) > 0 || u.role.managed || u.role.dangerousPermissions.length > 0;
  const junk = (u: UnmanageableRole): boolean => leftoverIds.has(u.role.id) || isDecorativeName(u.role.name);
  const shown =
    all.length <= UNMANAGEABLE_ROWS
      ? all
      : [...all.filter(important), ...all.filter((u) => !important(u) && !junk(u)), ...all.filter((u) => !important(u) && junk(u))]
          .slice(0, UNMANAGEABLE_ROWS)
          .sort((a, b) => a.role.rank - b.role.rank);
  const rest = all.filter((u) => !shown.includes(u));
  const rows = shown.map(({ role, reason }) => [
    String(role.rank),
    esc(role.name),
    role.memberCount === null ? '?' : String(role.memberCount),
    esc(reason),
  ]);
  const tied = all.filter((u) => u.tied).length;
  const restReasons = [...new Map(rest.map((u) => [u.reason, rest.filter((x) => x.reason === u.reason).length])).entries()]
    .map(([reason, n]) => `${reason}: ${n}`)
    .join('; ');
  return [
    ...lines,
    'Bot bu rolleri düzenleyemez, üyelere veremez ve bu rollere sahip üyeleri yönetemez. Hiyerarşiyi yalnız sunucu sahibi (ya da botun üstünde rolü olan biri) değiştirebilir.',
    '',
    ...(tied > 0
      ? [
          `Not: ${tied} rolün Discord konum değeri botun rolüyle aynı (${snapshot.bot.highestRole?.position ?? '?'}); bot yalnız bu eşitlik yüzünden onların altında. Açıklama ve çözüm ${code('hierarchy.roles-above-bot')} bulgusunda.`,
          '',
        ]
      : []),
    ...mdTable(['Sıra', 'Rol', 'Üye', 'Neden'], rows),
    ...(rest.length > 0
      ? [`Tabloda ${shown.length} rol var (üyesi olan, managed ya da tehlikeli yetkili roller önce seçildi); kalan ${rest.length} rol de yönetilemiyor. Nedenleri: ${esc(restReasons)}.`, '']
      : []),
  ];
}

function dangerousRolesSection(snapshot: Snapshot): string[] {
  const roles = snapshot.roles.filter((r) => r.dangerousPermissions.length > 0);
  const lines = ['## Tehlikeli yetkili roller', ''];
  if (roles.length === 0) return [...lines, 'Kritik ya da moderasyon yetkisi taşıyan rol yok.', ''];
  const rows = roles.map((r) => {
    const critical = r.dangerousPermissions.filter((n) => CRITICAL_NAMES.has(n));
    const elevated = r.dangerousPermissions.filter((n) => !CRITICAL_NAMES.has(n));
    return [
      r.isEveryone ? '-' : String(r.rank),
      esc(r.name),
      r.memberCount === null ? (r.isEveryone ? 'herkes' : '?') : String(r.memberCount),
      r.managed ? managedKind(r) : 'hayır',
      esc(permissionLabels(critical) || '-'),
      esc(permissionLabels(elevated) || '-'),
    ];
  });
  return [
    ...lines,
    'Kritik: tek başına sunucuyu ele geçirmeye ya da toplu zarara yeten yetkiler. Diğer: moderasyon ve yönetim yetkileri.',
    '',
    ...mdTable(['Sıra', 'Rol', 'Üye', 'Managed', 'Kritik yetkiler', 'Diğer tehlikeli yetkiler'], rows),
  ];
}

function everyoneSection(snapshot: Snapshot): string[] {
  const everyone = everyoneRole(snapshot);
  const lines = ['## @everyone temel yetkileri', ''];
  if (!everyone) return [...lines, '@everyone rolü okunamadı.', ''];
  const dangerous = new Set(everyone.dangerousPermissions);
  return [
    ...lines,
    'Sunucudaki herkesin, hiçbir rolü olmasa da sahip olduğu yetkiler. Kanal kuralları bunları kanal bazında değiştirebilir.',
    '',
    ...(everyone.permissionNames.length > 0
      ? everyone.permissionNames.map((n) => `- ${esc(labelOf(n))}${dangerous.has(n) ? ' **(tehlikeli)**' : ''}`)
      : ['- Hiç yetki yok.']),
    '',
  ];
}

function overwritesSection(snapshot: Snapshot): string[] {
  const rows: string[][] = [];
  for (const c of snapshot.channels) {
    for (const o of c.permissionOverwrites) {
      rows.push([
        channelCell(c),
        esc(c.parentName ?? '-'),
        isCategory(c.type) ? '-' : yesNo(c.permissionsSynced),
        esc(o.type === 'member' ? 'üyeye özel kural' : (o.targetName ?? `silinmiş rol ${o.id}`)),
        esc(shortPermissions(o.allowNames) || '-'),
        esc(shortPermissions(o.denyNames) || '-'),
      ]);
    }
  }
  const lines = ['## Kanal izin kuralları', ''];
  if (rows.length === 0) return [...lines, 'Hiçbir kanalda izin kuralı (overwrite) yok; tüm kanallar rol yetkileriyle çalışıyor.', ''];
  return [
    ...lines,
    'İzin kuralı (overwrite) olan her kanal ve kategori. Üyeye özel kurallarda kullanıcı adı tutulmaz.',
    '',
    ...mdTable(['Kanal', 'Kategori', 'Eşitli', 'Hedef', 'İzin verilen', 'Reddedilen'], rows),
  ];
}

function privateSection(snapshot: Snapshot): string[] {
  const hidden = snapshot.channels.filter((c) => !c.everyoneCanView);
  const lines = ['## Gizli kanallar ve kimler görebilir', ''];
  if (hidden.length === 0) return [...lines, '@everyone tüm kanalları görebiliyor; gizli kanal yok.', ''];
  const rows = hidden.map((c) => {
    const v = channelViewers(snapshot, c);
    const roles = esc(capList(v.roles.map((x) => `${x.role.name}${x.viaAdmin ? ' (Yönetici)' : ''}`), 'rol')) || 'hiçbir rol';
    const notes: string[] = [];
    if (c.permissionsSynced === true) notes.push('kategoriyle eşitli');
    if (c.permissionsSynced === false) notes.push('kategoriyle eşitlenmemiş');
    if (v.memberRules > 0) notes.push(`${v.memberRules} üyeye özel izin`);
    if (!c.botCanView) notes.push('bot göremiyor');
    return [channelCell(c), c.typeName, roles, esc(notes.join(', ') || '-')];
  });
  return [
    ...lines,
    "@everyone'ın göremediği kanallar. Her rol tek başına (yalnız o rol ve @everyone) değerlendirildi; birden çok rolü olan üyelerin yetkileri birleşir. Sunucu sahibi her kanalı görür.",
    '',
    ...mdTable(['Kanal', 'Tür', 'Görebilen roller', 'Not'], rows),
  ];
}

function unsyncedSection(snapshot: Snapshot): string[] {
  const unsynced = snapshot.channels.filter((c) => c.permissionsSynced === false);
  const lines = ['## Kategoriyle eşitlenmemiş kanallar', ''];
  if (unsynced.length === 0) return [...lines, 'Kategorisi olan tüm kanallar kategorileriyle eşitli.', ''];
  const rows = unsynced.map((c) => [channelCell(c), esc(c.parentName ?? '-'), esc(overwriteDiff(snapshot, c).join('; ') || 'kural biçimi farklı')]);
  return [
    ...lines,
    'Eşitlenmemiş kanal, kategorisine sonradan eklenen izinleri almaz. Fark, kanalın kategorisine göre durumudur.',
    '',
    ...mdTable(['Kanal', 'Kategori', 'Fark'], rows),
  ];
}

function webhooksSection(snapshot: Snapshot): string[] {
  const lines = ["## Webhook'lar", ''];
  if (snapshot.webhooks === null) return [...lines, 'Webhook listesi okunamadı (Okunamayanlar bölümüne bak).', ''];
  if (snapshot.webhooks.length === 0) return [...lines, 'Webhook yok.', ''];
  const rows = snapshot.webhooks.map((w) => [
    esc(w.name ?? 'adsız'),
    w.channelName ? esc(`#${w.channelName}`) : '?',
    esc(w.typeName),
    w.applicationId ? code(w.applicationId) : '-',
    w.sourceGuildName ? esc(w.sourceGuildName) : '-',
  ]);
  return [
    ...lines,
    'Gelen (incoming) webhook adresini bilen herkes, hesap gerekmeden o kanala mesaj gönderebilir. Webhook adresleri ve tokenları bilerek toplanmaz ve bu rapora yazılmaz.',
    '',
    ...mdTable(['Ad', 'Kanal', 'Tür', 'Uygulama', 'Kaynak sunucu'], rows),
  ];
}

function risksSection(analysis: ServerAnalysis): string[] {
  const findings = analysis.findings.filter((f) => PERMISSION_AREAS.has(f.area));
  const lines = ['## Riskler ve öneriler', ''];
  if (findings.length === 0) return [...lines, 'İzinlerle ilgili bulgu yok.', ''];
  for (const sev of SEVERITY_ORDER) {
    const group = findings.filter((f) => f.severity === sev);
    if (group.length === 0) continue;
    lines.push(`### ${SEVERITY_TR[sev]} (${group.length})`, '');
    for (const f of group) {
      lines.push(
        `- **${esc(f.title)}** (${code(f.id)}${f.needsOwner ? ', sunucu sahibi gerekli' : ''})`,
        `  - ${esc(f.detail)}`,
        `  - Öneri: ${esc(f.recommendation)}`,
      );
    }
    lines.push('');
  }
  return lines;
}

/** PERMISSIONS_AUDIT.md içeriği. Eski yedeklerde eksik olan rol sırası analizdeki kuralla tamamlanır. */
export function renderPermissionsAudit(input: Snapshot, analysis: ServerAnalysis): string {
  const snapshot = withRoleRanks(input);
  const findings = analysis.findings.filter((f) => PERMISSION_AREAS.has(f.area));
  const dangerous = snapshot.roles.filter((r) => r.dangerousPermissions.length > 0).length;
  const withRules = snapshot.channels.filter((c) => c.permissionOverwrites.length > 0).length;
  const unsynced = snapshot.channels.filter((c) => c.permissionsSynced === false).length;
  const hidden = snapshot.channels.filter((c) => !c.everyoneCanView).length;
  const lines = [
    ...reportHeader('İzin Denetimi', snapshot, analysis),
    ...summarySection(
      [
        `${analysis.summary.roles} rol (@everyone hariç); tehlikeli yetki taşıyan rol: ${dangerous} (@everyone dahil)`,
        `Botun yönetemediği rol: ${unmanageableRoles(snapshot).length}`,
        `İzin kuralı olan kanal ve kategori: ${withRules}; kategoriyle eşitlenmemiş kanal: ${unsynced}`,
        `@everyone'ın göremediği kanal ve kategori: ${hidden}`,
        `Webhook: ${snapshot.webhooks === null ? 'okunamadı' : snapshot.webhooks.length}`,
      ],
      findings,
    ),
    ...botSection(snapshot),
    ...dangerousRolesSection(snapshot),
    ...everyoneSection(snapshot),
    ...overwritesSection(snapshot),
    ...privateSection(snapshot),
    ...unsyncedSection(snapshot),
    ...webhooksSection(snapshot),
    ...risksSection(analysis),
    ...limitsSection(snapshot),
  ];
  return finalizeMarkdown(lines);
}
