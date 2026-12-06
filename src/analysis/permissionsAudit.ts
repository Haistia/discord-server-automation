import { isCategory, isVoiceLike } from '../discord/channelTypes.ts';
import {
  bitsToNames,
  CRITICAL_BITS,
  DANGEROUS_BITS,
  has,
  labelOf,
  overwriteChange,
  P,
  parseBits,
  PERMISSION_TR,
  rolePermissionsInChannel,
  type OverwriteLike,
} from '../discord/permissions.ts';
import type { ChannelInfo, IntentState, PermissionOverwriteInfo, RoleInfo, Snapshot } from '../inventory/types.ts';
import type { Finding, FindingTarget } from './index.ts';
import { foldKey, isDecorativeName, templateLeftovers } from './naming.ts';
import { capList, channelTarget, displayChannel, isStaffChannel, listChannels } from './structure.ts';

/**
 * Yetki, rol hiyerarşisi ve güvenlik denetimi. Etkin yetki hesabı src/discord/permissions.ts
 * fonksiyonlarıyla yapılır; burada yeniden yazılmaz. Rapor da aynı yardımcıları kullanır.
 */

// ------------------------------------------------------------------ ortak yardımcılar

export function roleTarget(r: Pick<RoleInfo, 'id' | 'name'>): FindingTarget {
  return { type: 'role', id: r.id, name: r.name };
}

export function everyoneRole(snapshot: Snapshot): RoleInfo | undefined {
  return snapshot.roles.find((r) => r.isEveryone);
}

/** Kısa Türkçe yetki adları (tablolar için): "Mesaj Gönder, Tepki Ekle" */
export function shortPermissions(names: readonly string[]): string {
  return names.map((n) => PERMISSION_TR[n] ?? n).join(', ');
}

/** Türkçe ve API adıyla etiketler: "Yönetici (Administrator), ..." */
export function permissionLabels(names: readonly string[]): string {
  return names.map(labelOf).join(', ');
}

export function toOverwriteLike(o: PermissionOverwriteInfo): OverwriteLike {
  return { id: o.id, type: o.type === 'member' ? 1 : 0, allow: o.allow, deny: o.deny };
}

export function managedKind(r: RoleInfo): string {
  if (r.tags?.botId) return 'bot rolü';
  if (r.tags?.premiumSubscriber) return 'boost rolü';
  if (r.tags?.integrationId) return 'entegrasyon rolü';
  return 'managed rol';
}

export const INTENT_TR: Record<IntentState, string> = { enabled: 'açık', limited: 'sınırlı açık', disabled: 'kapalı' };

/** Botun en yüksek rolüyle aynı seviyede ya da üstündeki roller (botun kendi rolleri ve @everyone hariç). */
export function rolesAboveBot(snapshot: Snapshot): RoleInfo[] {
  const botRank = snapshot.bot.highestRole?.rank ?? Number.MAX_SAFE_INTEGER;
  const own = new Set(snapshot.bot.roleIds);
  return snapshot.roles.filter((r) => !r.isEveryone && !own.has(r.id) && r.rank < botRank);
}

export interface UnmanageableRole {
  role: RoleInfo;
  reason: string;
  /** Rol botun rolüyle aynı Discord konum değerinde ve yalnız eşitlik kuralı yüzünden üstte. */
  tied: boolean;
}

/** Eşit konum değerinin açıklaması: raporlarda bir kez yazılır, satır satır tekrarlanmaz. */
export const TIE_RULE_TR =
  "Discord, konum değeri eşit olan rollerde daha eski (ID'si küçük) rolü üstte sayar. Rol listesinde botun rolünü bir kez sürüklemek sıraları yeniden numaralar.";

/** Botun düzenleyemediği roller ve nedeni (hiyerarşi, managed, eksik yetki). Neden kısadır; eşitlik kuralı TIE_RULE_TR ile bir kez anlatılır. */
export function unmanageableRoles(snapshot: Snapshot): UnmanageableRole[] {
  const top = snapshot.bot.highestRole;
  const botRank = top?.rank ?? Number.MAX_SAFE_INTEGER;
  const own = new Set(snapshot.bot.roleIds);
  const canManageRoles = snapshot.bot.isAdministrator || snapshot.bot.permissionNames.includes('ManageRoles');
  return snapshot.roles
    .filter((r) => !r.isEveryone && !r.botCanManage)
    .map((role) => {
      const reasons: string[] = [];
      let tied = false;
      if (own.has(role.id)) reasons.push('botun kendi rolü');
      else if (role.rank < botRank && top && role.position === top.position) {
        reasons.push('hiyerarşide botun üstünde (konum değeri eşit)');
        tied = true;
      } else if (role.rank < botRank) reasons.push('hiyerarşide botun üstünde');
      if (role.managed) reasons.push(`${managedKind(role)}: Discord ya da entegrasyon yönetir`);
      if (!canManageRoles) reasons.push('botta Rolleri Yönet yetkisi yok');
      return { role, reason: reasons.join(', ') || 'bilinmeyen neden', tied };
    });
}

export interface ChannelViewers {
  roles: { role: RoleInfo; viaAdmin: boolean }[];
  /** Kanalı görme izni veren üye bazlı kural sayısı (kullanıcı adları tutulmaz). */
  memberRules: number;
}

/** Kanalı kimler görebilir: her rol yalnız kendisi + @everyone ile değerlendirilir. */
export function channelViewers(snapshot: Snapshot, channel: ChannelInfo): ChannelViewers {
  const overwrites = channel.permissionOverwrites.map(toOverwriteLike);
  const roles = snapshot.roles
    .filter((r) => !r.isEveryone)
    .flatMap((role) => {
      const perms = rolePermissionsInChannel({ roleId: role.id, everyoneRoleId: snapshot.guild.id, roles: snapshot.roles, overwrites });
      return has(perms, P.ViewChannel) ? [{ role, viaAdmin: has(parseBits(role.permissions), P.Administrator) }] : [];
    });
  const memberRules = channel.permissionOverwrites.filter((o) => o.type === 'member' && has(parseBits(o.allow), P.ViewChannel)).length;
  return { roles, memberRules };
}

function overwriteWho(o: PermissionOverwriteInfo): string {
  return o.type === 'member' ? 'üyeye özel kural' : (o.targetName ?? `silinmiş rol ${o.id}`);
}

function ruleText(allowNames: readonly string[], denyNames: readonly string[]): string {
  const parts: string[] = [];
  if (allowNames.length > 0) parts.push(`izin: ${shortPermissions(allowNames)}`);
  if (denyNames.length > 0) parts.push(`ret: ${shortPermissions(denyNames)}`);
  return parts.length > 0 ? parts.join('; ') : 'boş kural';
}

/** Eşitlenmemiş bir kanalın izinlerinin kategorisine göre farkı (kısa, Türkçe satırlar). */
export function overwriteDiff(snapshot: Snapshot, channel: ChannelInfo): string[] {
  const parent = channel.parentId ? snapshot.channels.find((c) => c.id === channel.parentId) : undefined;
  if (!parent) return [];
  const key = (o: PermissionOverwriteInfo): string => `${o.type}:${o.id}`;
  const inParent = new Map(parent.permissionOverwrites.map((o) => [key(o), o]));
  const inChannel = new Set(channel.permissionOverwrites.map(key));
  const lines: string[] = [];
  for (const o of channel.permissionOverwrites) {
    const p = inParent.get(key(o));
    if (!p) {
      lines.push(`${overwriteWho(o)}: yalnız kanalda (${ruleText(o.allowNames, o.denyNames)})`);
      continue;
    }
    const d = overwriteChange(p, o);
    const parts: string[] = [];
    if (d.newlyAllowed !== 0n) parts.push(`kanalda ayrıca izinli: ${shortPermissions(bitsToNames(d.newlyAllowed))}`);
    if (d.noLongerAllowed !== 0n) parts.push(`kategoride izinli, kanalda değil: ${shortPermissions(bitsToNames(d.noLongerAllowed))}`);
    if (d.newlyDenied !== 0n) parts.push(`kanalda ayrıca reddedilmiş: ${shortPermissions(bitsToNames(d.newlyDenied))}`);
    if (d.noLongerDenied !== 0n) parts.push(`kategoride reddedilmiş, kanalda değil: ${shortPermissions(bitsToNames(d.noLongerDenied))}`);
    if (parts.length > 0) lines.push(`${overwriteWho(o)}: ${parts.join('; ')}`);
  }
  for (const p of parent.permissionOverwrites) {
    if (!inChannel.has(key(p))) lines.push(`${overwriteWho(p)}: yalnız kategoride (${ruleText(p.allowNames, p.denyNames)})`);
  }
  return lines;
}

/** @everyone'ın görebildiği ama yazamadığı (kanal kuralıyla Mesaj Gönder reddedilmiş) metin kanalları. */
export function readOnlyChannels(snapshot: Snapshot): ChannelInfo[] {
  return snapshot.channels.filter(
    (c) =>
      !isCategory(c.type) &&
      !isVoiceLike(c.type) &&
      c.everyoneCanView &&
      c.permissionOverwrites.some((o) => o.type === 'role' && o.id === snapshot.guild.id && has(parseBits(o.deny), P.SendMessages)),
  );
}

/** Eş anlamlıları ve yazım farklarını yok sayan rol adı anahtarı: "🛡️ Officer" = "officer", "Üye" = "Member". */
const ROLE_SYNONYMS: Record<string, string> = {
  member: 'member', members: 'member', uye: 'member', uyeler: 'member',
  raid: 'raid', raids: 'raid', raider: 'raid', raiders: 'raid', raidci: 'raid', raidciler: 'raid',
  officer: 'officer', officers: 'officer', subay: 'officer', subaylar: 'officer',
};

export function roleNameKey(name: string): string {
  const flat = foldKey(name).replace(/[^a-z0-9]/gu, '');
  return ROLE_SYNONYMS[flat] ?? flat;
}

const LEGACY_MUTE = /^(mute|muted|silenced|susturulmus|susturuldu|susturulan|susturma|sessiz)$/u;

const RISK_NOTES: Record<string, string> = {
  Administrator: 'her şeyi yapabilir',
  ManageGuild: 'sunucu ayarlarını değiştirebilir',
  ManageRoles: 'rolleri ve izinleri değiştirebilir',
  ManageChannels: 'kanalları silebilir ya da değiştirebilir',
  ManageWebhooks: 'webhook açıp kanallara sahte mesaj attırabilir',
  BanMembers: 'üyeleri yasaklayabilir',
  KickMembers: 'üyeleri atabilir',
  ManageMessages: 'başkalarının mesajlarını silebilir',
  ModerateMembers: 'üyelere zaman aşımı uygulayabilir',
};

function riskLine(names: readonly string[]): string {
  const notes = names.map((n) => RISK_NOTES[n]).filter((x): x is string => Boolean(x));
  return notes.length > 0 ? ` Bu yetkilere sahip biri ${notes.join(', ')}.` : '';
}

function mentionNote(names: readonly string[]): string {
  return names.includes('MentionEveryone')
    ? ' @everyone ve @here ile tüm üyelere bildirim gönderme, spam ve baskın saldırılarında ilk kötüye kullanılan yetkidir.'
    : '';
}

function memberText(r: RoleInfo): string {
  return r.memberCount === null ? 'Üye sayısı okunamadı.' : `Rolde ${r.memberCount} üye var.`;
}

// ------------------------------------------------------------------ hiyerarşi

function hierarchyFindings(snapshot: Snapshot): Finding[] {
  const out: Finding[] = [];
  const bot = snapshot.bot;
  const botTarget: FindingTarget = { type: 'bot', id: bot.userId, name: bot.username };
  const botRole = bot.highestRole;

  if (!botRole) {
    out.push({
      id: 'hierarchy.bot-without-role',
      severity: 'high',
      area: 'hierarchy',
      title: 'Botun hiçbir rolü yok',
      detail: 'Bot yalnız @everyone yetkileriyle çalışıyor; hiçbir rolü düzenleyemez ve izin işlerinin çoğunu yapamaz.',
      targets: [botTarget],
      recommendation: 'Botu gerekli yetkilerle yeniden davet et ya da bota bir rol ver ve bu rolü yönetmesi gereken rollerin üstüne taşı.',
      needsOwner: true,
    });
  }

  const above = rolesAboveBot(snapshot);
  if (botRole && above.length > 0) {
    const ownerRoleIds = new Set(snapshot.owner.roleIds ?? []);
    const ownerRoles = above.filter((r) => !r.managed && ownerRoleIds.has(r.id));
    const otherBots = above.filter((r) => r.managed);
    const others = above.filter((r) => !r.managed && !ownerRoleIds.has(r.id));
    // Ayraç (• ─── •) ve şablon kalıntısı rollerin adları örnek olarak yazılmaz; sayıları "ve N rol daha" içinde kalır.
    const leftoverIds = new Set(templateLeftovers(snapshot).roles.map((r) => r.id));
    const notable = (list: readonly RoleInfo[]): RoleInfo[] => list.filter((r) => !leftoverIds.has(r.id) && !isDecorativeName(r.name));
    const LIMIT = 12;
    const describe = (r: RoleInfo): string => {
      const notes = [`sıra ${r.rank}`];
      if (r.managed) notes.push(managedKind(r));
      if (ownerRoleIds.has(r.id)) notes.push('sahibin rolü');
      return `${r.name} (${notes.join(', ')})`;
    };
    const shownAbove = notable(above).slice(0, LIMIT);
    const restAbove = above.length - shownAbove.length;
    const skipped = above.length - notable(above).length;
    const aboveText =
      shownAbove.length === 0
        ? `${above.length} rol, hepsi ayraç ya da şablon kalıntısı`
        : `${shownAbove.map(describe).join(', ')}` +
          (restAbove > 0 ? ` ve ${restAbove} rol daha${skipped > 0 ? ` (${skipped} ayraç ya da şablon kalıntısı rol dahil)` : ''}` : '');
    const tied = above.filter((r) => r.position === botRole.position).length;
    const tieNote =
      tied > 0
        ? ` Bu rollerden ${tied} tanesinin Discord konum değeri botun rolüyle aynı (${botRole.position}); bot yalnız bu eşitlik yüzünden onların altında kalıyor. ${TIE_RULE_TR} Bu durum genelde sunucu şablonla ya da yedekten kurulduğunda olur.`
        : '';
    const examples = notable(others);
    const rec = [
      `Sunucu Ayarları > Roller ekranında "${botRole.name}" rolünü sürükleyip yönetmesi gereken rollerin üstüne taşı` +
        (examples.length > 0 ? ` (ör. ${capList(examples.map((r) => r.name), 'rol', 8)}).` : '.'),
    ];
    if (ownerRoles.length > 0) rec.push(`Sahibin rolü (${capList(ownerRoles.map((r) => r.name), 'rol', 4)}) en üstte kalabilir; bu güvenlik açısından doğru.`);
    if (otherBots.length > 0) rec.push(`Diğer bot rolleri (${capList(otherBots.map((r) => r.name), 'rol', 4)}) için sıra, hangi botun hangi rolü yöneteceğine göre seçilmeli.`);
    rec.push('Bunu sunucu sahibi yapmalı: bot kendi rolünü yukarı taşıyamaz.');
    out.push({
      id: 'hierarchy.roles-above-bot',
      severity: others.length > 0 ? 'medium' : 'low',
      area: 'hierarchy',
      title: `Rol hiyerarşisinde botun üstünde ${above.length} rol var`,
      detail:
        `Botun en yüksek rolü "${botRole.name}", hiyerarşide sıra ${botRole.rank}/${snapshot.roles.length}. Üstündeki roller: ${aboveText}.${tieNote} ` +
        'Bot bu rolleri düzenleyemez, üyelere veremez ya da üyelerden alamaz; bu rollere sahip üyeleri de yönetemez. ' +
        'Yönetici (Administrator) yetkisi rol hiyerarşisini aşmaz.',
      // Hedef listesinde de önce anlamlı roller: rapor ilk 8 hedefi yazar.
      targets: [...notable(above), ...above.filter((r) => !notable(above).includes(r))].map(roleTarget),
      recommendation: rec.join(' '),
      needsOwner: true,
    });
  }

  if (!bot.isAdministrator && !bot.permissionNames.includes('ManageRoles')) {
    out.push({
      id: 'hierarchy.bot-cannot-manage-roles',
      severity: 'medium',
      area: 'hierarchy',
      title: 'Botta Rolleri Yönet yetkisi yok',
      detail: 'Bot rol oluşturamaz, rolleri düzenleyemez ve kanal izin kurallarını değiştiremez.',
      targets: [botTarget],
      recommendation: 'Botun rolüne Rolleri Yönet (ManageRoles) yetkisini ver.',
      needsOwner: true,
    });
  }
  return out;
}

// ------------------------------------------------------------------ güvenlik

const VERIFICATION_TR: Record<number, string> = {
  0: 'Yok',
  1: 'Düşük (doğrulanmış e-posta)',
  2: 'Orta (5 dakikadan eski hesap)',
  3: 'Yüksek (10 dakikadan uzun üyelik)',
  4: 'Çok yüksek (doğrulanmış telefon)',
};

export function verificationLabel(level: number): string {
  return VERIFICATION_TR[level] ?? `seviye ${level}`;
}

const CONTENT_FILTER_TR: Record<number, string> = {
  0: 'Kapalı',
  1: 'Rolü olmayan üyeler taranır',
  2: 'Tüm üyeler taranır',
};

export function contentFilterLabel(level: number): string {
  return CONTENT_FILTER_TR[level] ?? `seviye ${level}`;
}

function securityFindings(snapshot: Snapshot): Finding[] {
  const out: Finding[] = [];
  const g = snapshot.guild;
  const guildTarget: FindingTarget = { type: 'guild', id: g.id, name: g.name };
  const everyone = everyoneRole(snapshot);

  if (everyone) {
    const bits = parseBits(everyone.permissions) & DANGEROUS_BITS;
    if (bits !== 0n) {
      const names = bitsToNames(bits);
      out.push({
        id: 'security.everyone-dangerous',
        severity: (bits & CRITICAL_BITS) !== 0n ? 'critical' : 'high',
        area: 'security',
        title: '@everyone rolünde tehlikeli yetki var',
        detail: `Sunucudaki herkes şu yetkilere sahip: ${permissionLabels(names)}.${mentionNote(names)}${riskLine(names)}`,
        targets: [roleTarget(everyone)],
        recommendation:
          'Bu yetkileri @everyone rolünden kaldır (Sunucu Ayarları > Roller > @everyone ya da plan ile role.update). Gerekiyorsa yalnız yetkili rollere ver.',
        needsOwner: false,
      });
    }
  }

  const ownerRoleIds = new Set(snapshot.owner.roleIds ?? []);
  for (const r of snapshot.roles) {
    if (r.isEveryone || r.managed) continue;
    const bits = parseBits(r.permissions);
    if (has(bits, P.Administrator)) {
      const ownerHolds = ownerRoleIds.has(r.id);
      const ownerOnly = ownerHolds && r.memberCount !== null && r.memberCount <= 1;
      // Kimsede olmayan rol bugün risk taşımaz; risk, rol birine verildiği an başlar.
      const unassigned = !ownerHolds && r.memberCount === 0;
      out.push({
        id: `security.admin-role:${r.id}`,
        severity: ownerOnly || unassigned ? 'low' : ownerHolds && r.memberCount === null ? 'medium' : 'high',
        area: 'security',
        title: unassigned ? `Kimsede olmayan Yönetici yetkili rol: ${r.name}` : `Yönetici yetkili rol: ${r.name}`,
        detail: ownerOnly
          ? `${r.name} rolü Yönetici (Administrator) yetkisi veriyor; tüm izinleri ve kanal kısıtlamalarını aşar. Rol yalnız sunucu sahibinde; ` +
            'sahip zaten tam yetkili olduğundan şu an ek risk yok, ama rol başka birine verilirse o kişi sunucuyu tamamen yönetir.'
          : unassigned
            ? `${r.name} rolü Yönetici (Administrator) yetkisi veriyor; tüm izinleri ve kanal kısıtlamalarını aşar. Rol şu an hiçbir üyede yok, ` +
              'bu yüzden bugün ek risk yok; ama rol birine verildiği an o kişi sunucuyu tamamen yönetir.'
            : `${r.name} rolü Yönetici (Administrator) yetkisi veriyor; tüm izinleri ve kanal kısıtlamalarını aşar. ${memberText(r)}` +
              `${ownerHolds ? ' Rol sahipte de var.' : ''} Bu üyelerden birinin hesabı ele geçirilirse sunucu tamamen ele geçirilir.`,
        targets: [roleTarget(r)],
        recommendation: ownerOnly
          ? 'Bu rolü kimseye vermeden önce iki kez düşün; yardımcı yöneticiler için Yönetici yerine yalnız gereken yetkileri veren ayrı bir rol aç.'
          : unassigned
            ? 'Kullanılmayacaksa rolü sil ya da Yönetici yetkisini kaldır; yardımcı yöneticiler için yalnız gereken yetkileri veren bir rol kullan. Yetki azaltma bir plan ile yapılabilir; plan "admin-access-reduction" onayı ister.'
            : 'Yönetici yerine yalnız gereken yetkileri ver (ör. Mesajları Yönet, Üyelere Zaman Aşımı Uygula). Yetki azaltma bir plan ile yapılabilir; plan "admin-access-reduction" onayı ister.',
        needsOwner: true,
      });
      continue;
    }
    const critical = bits & CRITICAL_BITS;
    if (critical !== 0n) {
      const names = bitsToNames(critical);
      out.push({
        id: `security.critical-role:${r.id}`,
        severity: 'medium',
        area: 'security',
        title: `Kritik yetkili rol: ${r.name}`,
        detail: `${r.name} rolünde kritik yetki var: ${permissionLabels(names)}. ${memberText(r)}${riskLine(names)} Hesabı ele geçirilen tek bir rol sahibi bile toplu zarar verebilir.`,
        targets: [roleTarget(r)],
        recommendation: 'Yetkiyi yalnız gerçekten ihtiyaç duyan ve güvendiğin kişilere bırak; moderasyon için 2FA zorunluluğu bu riski azaltır.',
        needsOwner: false,
      });
    }
  }

  for (const c of snapshot.channels) {
    const ow = c.permissionOverwrites.find((o) => o.type === 'role' && o.id === g.id);
    if (!ow) continue;
    const bits = parseBits(ow.allow) & DANGEROUS_BITS;
    if (bits === 0n) continue;
    const names = bitsToNames(bits);
    const cat = isCategory(c.type);
    out.push({
      id: `security.everyone-overwrite:${c.id}`,
      severity: (bits & CRITICAL_BITS) !== 0n ? 'critical' : 'high',
      area: 'security',
      title: `${displayChannel(c)} ${cat ? 'kategorisinde' : 'kanalında'} @everyone için tehlikeli izin`,
      detail:
        `${cat ? 'Kategori' : 'Kanal'} izinlerinde @everyone için şu yetkiler açıkça verilmiş: ${permissionLabels(names)}. ` +
        `Sunucudaki herkes ${cat ? 'bu kategoride (eşitli kanallar dahil)' : 'bu kanalda'} bu yetkileri kullanabilir.${mentionNote(names)}`,
      targets: everyone ? [channelTarget(c), roleTarget(everyone)] : [channelTarget(c)],
      recommendation: 'Kanal Ayarları > İzinler > @everyone altında bu yetkileri nötr (/) ya da kapalı (X) yap. Plan ile: overwrite.set (allow listesinden çıkar).',
      needsOwner: false,
    });
  }

  for (const cat of snapshot.channels.filter((c) => isCategory(c.type) && !c.everyoneCanView)) {
    const leaks = snapshot.channels.filter((c) => c.parentId === cat.id && c.permissionsSynced === false && c.everyoneCanView);
    for (const ch of leaks) {
      out.push({
        id: `security.private-category-leak:${ch.id}`,
        severity: 'high',
        area: 'security',
        title: `Gizli ${cat.name} kategorisindeki ${displayChannel(ch)} herkese açık`,
        detail:
          `${cat.name} kategorisini @everyone göremiyor, ama ${displayChannel(ch)} kategoriyle eşitlenmemiş ve @everyone tarafından görülebiliyor. ` +
          'Kategori gizli olduğu için kanalın da gizli olduğu sanılıyor olabilir; kanalda yazılanları sunucudaki herkes okuyabilir.',
        targets: [channelTarget(ch), channelTarget(cat)],
        recommendation:
          'Kanalı kategoriyle eşitle (Kanal Ayarları > İzinler > Kategoriyle eşitle) ya da @everyone için Kanalı Görüntüle iznini kapat ' +
          '(plan ile overwrite.set, deny: ViewChannel). Kanalın herkese açık olması isteniyorsa onu gizli kategoriden çıkar.',
        needsOwner: false,
      });
    }
  }

  // Yetkili kanalları (adında ya da kategorisinin adında officer, admin, mod, yetkili ...) @everyone'a açık.
  // Gizli kategorideki sızıntılar yukarıda ayrıca raporlandığı için burada sayılmaz.
  const hiddenCategoryIds = new Set(snapshot.channels.filter((c) => isCategory(c.type) && !c.everyoneCanView).map((c) => c.id));
  const staffPublic = snapshot.channels.filter(
    (c) => c.everyoneCanView && isStaffChannel(snapshot, c) && (c.parentId === null || !hiddenCategoryIds.has(c.parentId)),
  );
  if (staffPublic.length > 0) {
    const staffCategories = staffPublic.filter((c) => isCategory(c.type));
    const staffChannels = staffPublic.filter((c) => !isCategory(c.type));
    const where = [
      staffCategories.length > 0 ? `Kategori: ${listChannels(staffCategories)}.` : '',
      staffChannels.length > 0 ? `Kanal: ${listChannels(staffChannels)}.` : '',
    ].filter(Boolean);
    out.push({
      id: 'security.staff-channels-public',
      severity: 'medium',
      area: 'security',
      title: staffChannels.length > 0 ? `Yetkili kanalları herkese açık (${staffChannels.length} kanal)` : 'Yetkili kategorisi herkese açık',
      detail:
        `@everyone, adından yetkililere ayrıldığı anlaşılan şu yerleri görebiliyor. ${where.join(' ')} ` +
        'Sunucuya katılan herkes buradaki yazışmaları ve kayıtları okuyabilir.',
      targets: staffPublic.map(channelTarget),
      recommendation:
        'Bu kanallar yetkililere özelse kategoride @everyone için Kanalı Görüntüle iznini kapat ve yetkili rolüne aç (plan ile overwrite.set); ' +
        'kanallar kategoriyle eşitliyse kategori ayarı yeter. Kimin göreceğine (ör. officer rolü) sen karar ver. Bilerek herkese açıksa sorun yok.',
      needsOwner: false,
    });
  }

  if (snapshot.webhooks && snapshot.webhooks.length > 0) {
    const hooks = snapshot.webhooks;
    const incoming = hooks.filter((w) => w.type === 1);
    const list = capList(
      hooks.map((w) => `${w.name ?? 'adsız'} (${w.channelName ? `#${w.channelName}` : 'kanal bilinmiyor'}, ${w.typeName})`),
      'webhook',
    );
    out.push({
      id: 'security.webhooks',
      severity: incoming.length > 0 ? 'low' : 'info',
      area: 'security',
      title: `${hooks.length} webhook var`,
      detail:
        `Webhook'lar: ${list}. Gelen (incoming) webhook adresini bilen herkes, hesap gerekmeden o kanala mesaj gönderebilir. ` +
        "Bu rapor webhook adreslerini ve tokenlarını içermez.",
      targets: hooks.map((w) => ({ type: 'webhook' as const, id: w.id, name: w.name })),
      recommendation:
        "Kullanılmayan webhook'ları sil (Kanal Ayarları > Entegrasyonlar > Webhook'lar). Adresi paylaşılmış ya da sızmış olabilecek webhook'u silip yeniden oluştur.",
      needsOwner: false,
    });
  }

  if (g.verificationLevel <= 1) {
    out.push({
      id: 'security.verification-level',
      severity: 'low',
      area: 'security',
      title: `Doğrulama seviyesi zayıf: ${verificationLabel(g.verificationLevel)}`,
      detail: 'Yeni açılmış ve sahte hesaplar sunucuya girer girmez yazabiliyor; baskın (raid) ve spam hesaplarına karşı koruma zayıf.',
      targets: [guildTarget],
      recommendation: 'En az Orta seviyeye çıkar: hesap 5 dakikadan eski olmalı (plan ile guild.update, verificationLevel: 2).',
      needsOwner: false,
    });
  }

  if (g.explicitContentFilter === 0) {
    out.push({
      id: 'security.explicit-content-filter',
      severity: 'low',
      area: 'security',
      title: 'Müstehcen içerik filtresi kapalı',
      detail: 'Discord gönderilen görselleri müstehcen içerik için taramıyor. Topluluk özelliğini açmak için de bu filtre gerekir.',
      targets: [guildTarget],
      recommendation: '"Tüm üyeler" seçeneğini aç (plan ile guild.update, explicitContentFilter: 2).',
      needsOwner: false,
    });
  }

  if (g.mfaLevel === 0) {
    out.push({
      id: 'security.mfa-disabled',
      severity: 'info',
      area: 'security',
      title: 'Moderasyon için iki adımlı doğrulama (2FA) zorunlu değil',
      detail:
        'Yasaklama, mesaj silme gibi moderasyon yetkisi olanların hesabında 2FA açık olmak zorunda değil. ' +
        'Bir yetkilinin şifresi çalınırsa saldırgan bu yetkileri hemen kullanabilir.',
      targets: [guildTarget],
      recommendation:
        'Sunucu Ayarları > Güvenlik Ayarları altında "Moderasyon için 2FA gerekli" seçeneğini aç. Bunu yalnız kendi hesabında 2FA açık olan sunucu sahibi yapabilir; bot yapamaz.',
      needsOwner: true,
    });
  }

  const intents = snapshot.bot.privilegedIntents;
  const anyOn = intents.messageContent !== 'disabled' || intents.guildMembers !== 'disabled' || intents.presence !== 'disabled';
  out.push({
    id: 'security.privileged-intents',
    severity: 'info',
    area: 'security',
    title: `Ayrıcalıklı intent'ler: Message Content ${INTENT_TR[intents.messageContent]}, Guild Members ${INTENT_TR[intents.guildMembers]}, Presence ${INTENT_TR[intents.presence]}`,
    detail:
      'Message Content açılırsa bot başkalarının mesaj içeriklerini okuyabilir; Guild Members açılırsa tam üye listesini ve katılma olaylarını alabilir. ' +
      'Kanal, rol, izin ve botun kendi mesajlarıyla ilgili yapılandırma işi için ikisi de gerekmez.',
    targets: [{ type: 'bot', id: snapshot.bot.userId, name: snapshot.bot.username }],
    recommendation: anyOn
      ? 'Gerekmeyen intent varsa kapat (Developer Portal > Bot > Privileged Gateway Intents); gereksiz veri erişimi risktir.'
      : 'Kapalı kalmaları önerilir. Bir gün gerekirse Developer Portal > Bot > Privileged Gateway Intents altından açılır.',
    needsOwner: false,
  });
  return out;
}

// ------------------------------------------------------------------ kanal izinleri

function channelPermissionFindings(snapshot: Snapshot): Finding[] {
  const out: Finding[] = [];
  const list = (channels: readonly ChannelInfo[]): string => listChannels(channels);

  const blind = snapshot.channels.filter((c) => !c.botCanView);
  if (blind.length > 0) {
    out.push({
      id: 'permissions.bot-cannot-view',
      severity: 'medium',
      area: 'permissions',
      title: `Botun göremediği ${blind.length} kanal var`,
      detail: `Bot şu kanalları göremiyor: ${list(blind)}. Bu kanallarda işlem yapamaz; yedekte izinleri eksik kalabilir, sabitlenmiş mesajları okunamaz.`,
      targets: blind.map(channelTarget),
      recommendation: 'Bota bu kanallarda Kanalı Görüntüle izni ver (botun rolü için kanal kuralı) ya da bu kanalların bilerek kapalı olduğunu not et.',
      needsOwner: true,
    });
  }

  const noManage = snapshot.channels.filter((c) => c.botCanView && !c.botCanManage);
  if (noManage.length > 0) {
    out.push({
      id: 'permissions.bot-cannot-manage',
      severity: 'low',
      area: 'permissions',
      title: `Botun yönetemediği ${noManage.length} kanal var`,
      detail: `Bot şu kanalları görüyor ama düzenleyemiyor (Kanalları Yönet yok): ${list(noManage)}.`,
      targets: noManage.map(channelTarget),
      recommendation: 'Bu kanallarda değişiklik planlanıyorsa botun rolüne Kanalları Yönet iznini ver.',
      needsOwner: true,
    });
  }

  const readOnly = new Set(readOnlyChannels(snapshot).map((c) => c.id));
  const hiddenCats = new Set(snapshot.channels.filter((c) => isCategory(c.type) && !c.everyoneCanView).map((c) => c.id));
  for (const c of snapshot.channels) {
    if (c.permissionsSynced !== false) continue;
    const diff = overwriteDiff(snapshot, c);
    const leak = c.parentId !== null && hiddenCats.has(c.parentId) && c.everyoneCanView;
    const note = leak
      ? ' Bu fark gizli kategorideki kanalı herkese açıyor; ayrıca yüksek önemli bulgu olarak listelendi.'
      : readOnly.has(c.id)
        ? ' Kanal salt okunur bir bilgi kanalı; fark büyük olasılıkla bilerek yapılmış.'
        : '';
    out.push({
      id: `permissions.unsynced:${c.id}`,
      severity: 'info',
      area: 'permissions',
      title: `${displayChannel(c)} kategoriyle eşitlenmemiş`,
      detail: `${c.parentName ?? 'Kategori'} kategorisine göre fark: ${diff.length > 0 ? diff.join('; ') : 'kural biçimi farklı'}.${note}`,
      targets: [channelTarget(c)],
      recommendation: leak
        ? 'Kanalı kategoriyle eşitle ya da @everyone için Kanalı Görüntüle iznini kapat.'
        : 'Fark bilerek yapıldıysa sorun yok. Değilse Kanal Ayarları > İzinler > Kategoriyle eşitle; kategoriye sonradan eklenen kurallar eşitlenmemiş kanala otomatik geçmez.',
      needsOwner: false,
    });
  }

  const ro = snapshot.channels.filter((c) => readOnly.has(c.id));
  if (ro.length > 0) {
    out.push({
      id: 'permissions.read-only-channels',
      severity: 'info',
      area: 'permissions',
      title: `Salt okunur bilgi kanalları (${ro.length})`,
      detail: `@everyone şu kanalları görüyor ama yazamıyor: ${list(ro)}. Bilgi, kural ve duyuru kanalları için doğru bir düzen.`,
      targets: ro.map(channelTarget),
      recommendation: 'Değişiklik gerekmez. Yeni bilgi kanalı açarken aynı düzeni kullan (@everyone için Mesaj Gönder kapalı).',
      needsOwner: false,
    });
  }
  return out;
}

// ------------------------------------------------------------------ roller

function roleFindings(snapshot: Snapshot): Finding[] {
  const out: Finding[] = [];
  const roles = snapshot.roles.filter((r) => !r.isEveryone);

  const groups = new Map<string, RoleInfo[]>();
  for (const r of roles) {
    const key = roleNameKey(r.name);
    if (!key) continue;
    const list = groups.get(key);
    if (list) list.push(r);
    else groups.set(key, [r]);
  }
  for (const [key, list] of groups) {
    if (list.length < 2) continue;
    const names = list.map((r) => `${r.name} (${r.memberCount ?? '?'} üye)`).join(', ');
    out.push({
      id: `roles.duplicate-names:${key}`,
      severity: 'low',
      area: 'roles',
      title: `Benzer adlı roller: ${list.map((r) => r.name).join(', ')}`,
      detail: `Büyük/küçük harf, boşluk, emoji ve eş anlamlılar (Member/Üye, Raider/Raid, Officer/Subay) yok sayıldığında aynı olan roller: ${names}. Aynı amaçlı iki rol üyeleri ve yetkilileri karıştırır.`,
      targets: list.map(roleTarget),
      recommendation: 'Birini seç, üyeleri ona taşı ve diğerini sil (rol silme ayrı onay ister).',
      needsOwner: false,
    });
  }

  // Üyesi olmayan roller tek bulguda toplanır (şablonla kurulan sunucularda onlarca olabilir).
  // Şablon kalıntısı roller burada sayılmaz; structure.template-leftovers onları ayrıca listeler.
  const leftoverIds = new Set(templateLeftovers(snapshot).roles.map((r) => r.id));
  const empty = roles.filter((r) => !r.managed && r.memberCount === 0 && !leftoverIds.has(r.id));
  if (empty.length > 0) {
    const decorative = empty.filter((r) => isDecorativeName(r.name));
    const named = empty.filter((r) => !isDecorativeName(r.name));
    const usage = (r: RoleInfo): number => snapshot.channels.filter((c) => c.permissionOverwrites.some((o) => o.type === 'role' && o.id === r.id)).length;
    const used = empty.map((r) => ({ r, n: usage(r) })).filter((x) => x.n > 0);
    const decorativeNames = [...new Map(decorative.map((r) => [r.name, decorative.filter((d) => d.name === r.name).length])).entries()].map(
      ([name, n]) => (n > 1 ? `${name} (${n} tane)` : name),
    );
    const parts = [
      named.length > 0 ? `Hiç üyesi olmayan roller (hiyerarşi sırasıyla): ${capList(named.map((r) => r.name), 'rol', 15)}.` : '',
      decorative.length > 0
        ? `${decorative.length} ayraç ya da simge rolü de boş: ${capList(decorativeNames, 'ad', 6)}; ayraç rolleri üyelere verilmedikçe profilde görünmez.`
        : '',
      used.length > 0
        ? `Kanal izin kurallarında geçenler: ${capList(used.map(({ r, n }) => `${r.name} (${n} kanal)`), 'rol', 8)}.`
        : 'Hiçbiri kanal izin kurallarında geçmiyor.',
      'Her rolün üye sayısı sunucu denetim raporunun Roller tablosunda.',
    ].filter(Boolean);
    out.push({
      id: 'roles.empty',
      severity: 'low',
      area: 'roles',
      title: `Üyesi olmayan ${empty.length} rol`,
      detail: parts.join(' '),
      targets: [...named, ...decorative].map(roleTarget),
      recommendation:
        'Üyelerin kendi seçeceği roller (ör. sınıf, meslek) rol seçimi ya da Onboarding ile dağıtılınca dolar; bunlar bırakılabilir. ' +
        'Kullanılmayacak rolleri silmek için ayrı bir silme planı hazırla (rol silme geri alınamaz, plan yüksek riskli sayar); silmeden önce kanal izin kurallarındaki kullanımını kontrol et.',
      needsOwner: false,
    });
  }

  for (const r of roles) {
    if (r.managed) continue;
    if (LEGACY_MUTE.test(foldKey(r.name).replace(/[^a-z0-9]/gu, ''))) {
      out.push({
        id: `roles.legacy-muted:${r.id}`,
        severity: 'low',
        area: 'roles',
        title: `Eski tip susturma rolü: ${r.name}`,
        detail:
          "Discord'un yerleşik zaman aşımı (Timeout) özelliği bu rolün yerini aldı. Susturma rolü her kanalda ayrı izin kuralı ister; " +
          'yeni açılan bir kanalda unutulursa işe yaramaz.',
        targets: [roleTarget(r)],
        recommendation: 'Moderatörler zaman aşımı kullansın (Üyelere Zaman Aşımı Uygula yetkisi). Rol kullanılmıyorsa sil.',
        needsOwner: false,
      });
    }
  }

  const plain = roles.filter((r) => !r.managed && r.colorHex.toLowerCase() === '#000000');
  if (plain.length >= 3) {
    out.push({
      id: 'roles.default-color',
      severity: 'info',
      area: 'roles',
      title: `Renksiz roller (${plain.length})`,
      detail: `Varsayılan renkte (#000000) kalan roller: ${capList(plain.map((r) => r.name), 'rol', 15)}. Üye listesinde ve sohbette ayırt edilmiyorlar.`,
      targets: plain.map(roleTarget),
      recommendation: 'Görünür (hoist) ya da önemli rollere ayırt edici bir renk ver (plan ile role.update).',
      needsOwner: false,
    });
  }

  const mentionable = roles.filter((r) => r.mentionable && !r.managed);
  if (mentionable.length > 0) {
    out.push({
      id: 'roles.mentionable',
      severity: 'info',
      area: 'roles',
      title: `Herkesin etiketleyebildiği roller (${mentionable.length})`,
      detail: `Sunucudaki herkes şu rolleri etiketleyip rol sahiplerine bildirim gönderebilir: ${capList(mentionable.map((r) => r.name), 'rol', 15)}.`,
      targets: mentionable.map(roleTarget),
      recommendation:
        'Herkesin etiketlemesi gerekmeyen rollerde "Herkes bu rolden bahsedebilir" seçeneğini kapat; @everyone ve @here yetkisi olan yetkililer bu rolleri yine etiketleyebilir.',
      needsOwner: false,
    });
  }
  return out;
}

/** Hiyerarşi, güvenlik, kanal izinleri ve rol bulguları. */
export function permissionFindings(snapshot: Snapshot): Finding[] {
  return [...hierarchyFindings(snapshot), ...securityFindings(snapshot), ...channelPermissionFindings(snapshot), ...roleFindings(snapshot)];
}
