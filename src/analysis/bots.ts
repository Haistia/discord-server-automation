import { bitsToNames, CRITICAL_BITS } from '../discord/permissions.ts';
import type { IntegrationInfo, RoleInfo, Snapshot } from '../inventory/types.ts';
import type { BotProfile, Finding } from './index.ts';
import { asciiFold, plainText } from './naming.ts';
import { permissionLabels, roleTarget } from './permissionsAudit.ts';

/** Sunucuyu yedekten ya da şablondan baştan kurabilen botların amacı. */
const BACKUP_PURPOSE = 'yedekleme / şablon';

/**
 * Sunucudaki botlar: entegrasyonlardan (uygulama + bot kullanıcısı) ve tags.botId taşıyan managed
 * rollerden profil çıkarılır. Tanınmış botlar YALNIZ adla tanınır; uygulama ID'si uydurulmaz ya da sabitlenmez.
 */

export interface KnownBot {
  name: string;
  /** Küçük harf, yalnız harf ve rakam: uygulama ya da bot adının içinde aranır. */
  match: string;
  purposes: readonly string[];
}

export const KNOWN_BOTS: readonly KnownBot[] = [
  { name: 'carl-bot', match: 'carlbot', purposes: ['reaction role', 'moderasyon', 'automod', 'log', 'karşılama'] },
  { name: 'Dyno', match: 'dyno', purposes: ['moderasyon', 'automod', 'log', 'karşılama'] },
  { name: 'MEE6', match: 'mee6', purposes: ['seviye', 'moderasyon', 'karşılama', 'reaction role'] },
  { name: 'Raid-Helper', match: 'raidhelper', purposes: ['etkinlik/raid kaydı'] },
  { name: 'Sesh', match: 'sesh', purposes: ['etkinlik/raid kaydı'] },
  { name: 'Apollo', match: 'apollo', purposes: ['etkinlik/raid kaydı'] },
  { name: 'YAGPDB', match: 'yagpdb', purposes: ['moderasyon', 'automod', 'reaction role', 'log', 'karşılama'] },
  { name: 'ProBot', match: 'probot', purposes: ['moderasyon', 'karşılama', 'seviye', 'log', 'reaction role'] },
  { name: 'Ticket Tool', match: 'tickettool', purposes: ['ticket'] },
  { name: 'Arcane', match: 'arcane', purposes: ['seviye', 'moderasyon', 'automod', 'reaction role'] },
  { name: 'Statbot', match: 'statbot', purposes: ['istatistik'] },
  { name: 'Wick', match: 'wick', purposes: ['automod', 'moderasyon', 'güvenlik (anti-nuke)'] },
  { name: 'Zira', match: 'zira', purposes: ['reaction role'] },
  { name: 'Tatsu', match: 'tatsu', purposes: ['seviye'] },
  { name: 'Dank Memer', match: 'dankmemer', purposes: ['eğlence ve ekonomi'] },
  { name: 'Xenon', match: 'xenon', purposes: [BACKUP_PURPOSE] },
];

/** İki bot aynı işi yapıyorsa çift mesaj ve birbirini bozan işlemler görülür. */
const OVERLAP_PURPOSES = ['moderasyon', 'automod', 'karşılama', 'reaction role', 'seviye', 'etkinlik/raid kaydı'] as const;

const SELF_PURPOSE = 'sunucu yapılandırması (bu araç)';
const CRITICAL_NAMES: ReadonlySet<string> = new Set(bitsToNames(CRITICAL_BITS));

/** Süslü yazıyla (𝐗𝐞𝐧𝐨𝐧 gibi) yazılmış bot adı da düz okunuşuyla eşleşir. */
function matchKey(name: string): string {
  return asciiFold(plainText(name).toLowerCase()).replace(/[^a-z0-9]/gu, '');
}

export function recognizeBot(...names: (string | null | undefined)[]): KnownBot | null {
  const keys = names.filter((n): n is string => Boolean(n)).map(matchKey);
  return KNOWN_BOTS.find((b) => keys.some((k) => k.includes(b.match))) ?? null;
}

function union(lists: readonly (readonly string[])[]): string[] {
  return [...new Set(lists.flat())];
}

function buildProfile(
  snapshot: Snapshot,
  base: Pick<BotProfile, 'name' | 'applicationId' | 'botUserId' | 'source'>,
  roles: readonly RoleInfo[],
  extraNames: readonly (string | null)[],
): BotProfile {
  const isSelf = base.botUserId !== null && base.botUserId === snapshot.bot.userId;
  const known = isSelf ? null : recognizeBot(base.name, ...extraNames);
  return {
    ...base,
    knownAs: known?.name ?? null,
    likelyPurposes: isSelf ? [SELF_PURPOSE] : [...(known?.purposes ?? [])],
    managedRoleIds: roles.map((r) => r.id),
    managedRolePermissions: union(roles.map((r) => r.permissionNames)),
    dangerousPermissions: union(roles.map((r) => r.dangerousPermissions)),
    isSelf,
  };
}

function isBotIntegration(i: IntegrationInfo): boolean {
  return i.botUserId !== null || (i.type === 'discord' && i.applicationId !== null);
}

export function profileBots(snapshot: Snapshot): BotProfile[] {
  const roleById = new Map(snapshot.roles.map((r) => [r.id, r]));
  const profiles: BotProfile[] = [];
  const coveredRoles = new Set<string>();
  const coveredBots = new Set<string>();

  for (const i of snapshot.integrations ?? []) {
    if (!isBotIntegration(i)) continue;
    const ids = new Set(i.managedRoleIds);
    for (const r of snapshot.roles) if (r.managed && i.botUserId && r.tags?.botId === i.botUserId) ids.add(r.id);
    const roles = [...ids].map((id) => roleById.get(id)).filter((r): r is RoleInfo => Boolean(r));
    roles.forEach((r) => coveredRoles.add(r.id));
    if (i.botUserId) coveredBots.add(i.botUserId);
    profiles.push(
      buildProfile(
        snapshot,
        { name: i.applicationName ?? i.botUsername ?? i.name, applicationId: i.applicationId, botUserId: i.botUserId, source: 'integration' },
        roles,
        [i.botUsername, i.name],
      ),
    );
  }

  for (const r of snapshot.roles) {
    const botId = r.tags?.botId;
    if (!r.managed || !botId || coveredRoles.has(r.id) || coveredBots.has(botId)) continue;
    coveredBots.add(botId);
    const roles = snapshot.roles.filter((x) => x.managed && x.tags?.botId === botId);
    roles.forEach((x) => coveredRoles.add(x.id));
    profiles.push(buildProfile(snapshot, { name: r.name, applicationId: null, botUserId: botId, source: 'managed-role' }, roles, []));
  }
  return profiles;
}

function botKey(b: BotProfile): string {
  return b.applicationId ?? b.botUserId ?? matchKey(b.name);
}

function botTargets(bots: readonly BotProfile[]): Finding['targets'] {
  return bots.map((b) => ({ type: 'bot' as const, id: b.botUserId ?? b.applicationId, name: b.name }));
}

const PURPOSE_SLUG: Record<(typeof OVERLAP_PURPOSES)[number], string> = {
  moderasyon: 'moderation',
  automod: 'automod',
  karşılama: 'welcome',
  'reaction role': 'reaction-role',
  seviye: 'leveling',
  'etkinlik/raid kaydı': 'event-signup',
};

export function botFindings(snapshot: Snapshot, bots: readonly BotProfile[]): Finding[] {
  const out: Finding[] = [];
  const others = bots.filter((b) => !b.isSelf);

  for (const purpose of OVERLAP_PURPOSES) {
    const same = others.filter((b) => b.likelyPurposes.includes(purpose));
    if (same.length < 2) continue;
    out.push({
      id: `bots.overlap:${PURPOSE_SLUG[purpose]}`,
      severity: 'low',
      area: 'bots',
      title: `Aynı işi yapan ${same.length} bot olabilir: ${purpose}`,
      detail: `${same.map((b) => b.name).join(', ')} botlarının hepsi ${purpose} için kullanılabiliyor. İkisi birden açıksa çift karşılama mesajı, çift uyarı ya da birbirini geri alan işlemler görülür.`,
      targets: botTargets(same),
      recommendation: 'Bu işi tek bota bırak; diğer botun panelinden ilgili modülü kapat. Kullanılmayan botu sunucudan çıkarmak en temizi.',
      needsOwner: true,
    });
  }

  for (const b of others) {
    const roles = b.managedRoleIds.map((id) => snapshot.roles.find((r) => r.id === id)).filter((r): r is RoleInfo => Boolean(r));
    if (b.dangerousPermissions.includes('Administrator')) {
      const backup = b.likelyPurposes.includes(BACKUP_PURPOSE);
      out.push({
        id: `bots.administrator:${botKey(b)}`,
        severity: 'medium',
        area: 'bots',
        title: `${b.name} botu Yönetici yetkisiyle çalışıyor`,
        detail:
          `${b.name} botunun rolünde Yönetici (Administrator) var. Botun hesabı ya da paneli ele geçirilirse sunucu tamamen ele geçirilir.` +
          (backup
            ? ` ${b.name} bir yedekleme ve şablon botu: yedek ya da şablon yüklerken kanalları ve rolleri silip yeniden kurabildiği için Yönetici ister; sunucu şablonla kurulduysa büyük olasılıkla kurulum için eklendi.`
            : ''),
        targets: [...botTargets([b]), ...roles.map(roleTarget)],
        recommendation: backup
          ? `Şablon kurulumu bittiyse ve ${b.name} ile düzenli yedek almıyorsan botu sunucudan çıkar; sunucu yapısının yedeğini bu araç da alıyor (npm run backup). Tutacaksan paneline yalnız sen eriş. Bunu sunucu sahibi yapmalı.`
          : 'Botun rolünden Yönetici yetkisini kaldırıp yalnız kullandığı özelliklerin gerektirdiği yetkileri ver. Bunu botun üstünde rolü olan biri (sahip) yapmalı.',
        needsOwner: true,
      });
      continue;
    }
    const critical = b.dangerousPermissions.filter((n) => CRITICAL_NAMES.has(n));
    if (critical.length > 0) {
      const why: string[] = [];
      if (critical.includes('ManageRoles') && b.likelyPurposes.includes('reaction role')) why.push('Rolleri Yönet reaction role için gerekir');
      if (critical.includes('BanMembers') && b.likelyPurposes.includes('moderasyon')) why.push('Üyeleri Yasakla moderasyon için gerekir');
      out.push({
        id: `bots.critical-permissions:${botKey(b)}`,
        severity: 'low',
        area: 'bots',
        title: `${b.name} botunda kritik yetkiler var`,
        detail:
          `${b.name} rolünde kritik yetkiler: ${permissionLabels(critical)}.${why.length > 0 ? ` ${why.join('; ')}.` : ''} ` +
          'Botun paneline erişimi olan herkes bu yetkileri bot üzerinden kullanabilir.',
        targets: [...botTargets([b]), ...roles.map(roleTarget)],
        recommendation: 'Kullanmadığın özelliklerin yetkilerini botun rolünden kaldır; botun paneline yalnız güvendiğin yetkilileri ekle.',
        needsOwner: true,
      });
    }
  }

  const unknown = others.filter((b) => b.knownAs === null);
  if (unknown.length > 0) {
    out.push({
      id: 'bots.unrecognized',
      severity: 'info',
      area: 'bots',
      title: `Tanınmayan ${unknown.length} bot`,
      detail: `Şu botların amacı adlarından çıkarılamadı: ${unknown.map((b) => b.name).join(', ')}.`,
      targets: botTargets(unknown),
      recommendation: 'Her botun ne işe yaradığını not et; kullanılmayan botu sunucudan çıkar.',
      needsOwner: true,
    });
  }

  if (snapshot.bot.isAdministrator) {
    out.push({
      id: 'bots.self-administrator',
      severity: 'info',
      area: 'bots',
      title: `${snapshot.bot.username} Yönetici yetkisiyle çalışıyor`,
      detail:
        'Bu araç Yönetici yetkisiyle çalışıyor: tüm kanal kısıtlamalarını aşar, bu yüzden gizli kanalları da görüp düzenleyebilir. ' +
        'Bot tokenı sızarsa sunucu tamamen ele geçirilebilir; token güvenliği bu yüzden kritik.',
      targets: [{ type: 'bot', id: snapshot.bot.userId, name: snapshot.bot.username }],
      recommendation:
        'Tokenı yalnız .env dosyasında tut. Kurulum bitince Yönetici yerine Kanalları Yönet, Rolleri Yönet, Webhook\'ları Yönet, Sunucuyu Yönet ve Mesajları Yönet ile çalıştırmayı düşünebilirsin; ' +
        'bu durumda bot gizli kanallar için ayrıca izin ister.',
      needsOwner: true,
    });
  }

  // Yönetici olmayan ve Rolleri Yönet'i de olmayan bir reaction role botu rol veremez.
  for (const b of others) {
    if (!b.likelyPurposes.includes('reaction role')) continue;
    const perms = b.managedRolePermissions;
    if (!perms.includes('ManageRoles') && !perms.includes('Administrator') && b.managedRoleIds.length > 0) {
      out.push({
        id: `bots.reaction-role-without-manage-roles:${botKey(b)}`,
        severity: 'low',
        area: 'bots',
        title: `${b.name} rol veremez: Rolleri Yönet yok`,
        detail: `${b.name} reaction role için kullanılabilen bir bot ama rolünde Rolleri Yönet yetkisi yok; rol seçim mesajları çalışmaz.`,
        targets: botTargets([b]),
        recommendation: 'Reaction role kullanılacaksa botun rolüne Rolleri Yönet ver ve rolü, vereceği rollerin üstüne taşı.',
        needsOwner: true,
      });
    }
  }
  return out;
}
