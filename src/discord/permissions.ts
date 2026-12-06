import { PermissionFlagsBits } from 'discord.js';

/**
 * Yetki bitleri ve etkin yetki hesabı. Kaynak: discord.js PermissionFlagsBits
 * (kütüphane güncellendikçe yeni bitler otomatik gelir; bilinmeyen bit UNKNOWN_BIT_n olarak raporlanır).
 */

/** ManageEmojisAndStickers, ManageGuildExpressions ile aynı bittir (eski ad). */
const DEPRECATED_ALIASES = new Set(['ManageEmojisAndStickers']);

export const PERMISSIONS: ReadonlyArray<{ name: string; bit: bigint }> = Object.entries(PermissionFlagsBits)
  .filter(([name]) => !DEPRECATED_ALIASES.has(name))
  .map(([name, bit]) => ({ name, bit }));

export const PERMISSION_NAMES: readonly string[] = PERMISSIONS.map((p) => p.name);

const BY_NAME = new Map<string, bigint>(PERMISSIONS.map((p) => [p.name, p.bit]));
BY_NAME.set('ManageEmojisAndStickers', PermissionFlagsBits.ManageGuildExpressions);

export const ALL_PERMISSIONS: bigint = PERMISSIONS.reduce((acc, p) => acc | p.bit, 0n);

export const P = PermissionFlagsBits;

/** Discord arayüzündeki Türkçe karşılıklar (raporlarda API adıyla birlikte gösterilir). */
export const PERMISSION_TR: Record<string, string> = {
  Administrator: 'Yönetici',
  ManageGuild: 'Sunucuyu Yönet',
  ManageRoles: 'Rolleri Yönet',
  ManageChannels: 'Kanalları Yönet',
  ManageWebhooks: "Webhook'ları Yönet",
  ManageGuildExpressions: 'İfadeleri Yönet',
  CreateGuildExpressions: 'İfade Oluştur',
  ManageEvents: 'Etkinlikleri Yönet',
  CreateEvents: 'Etkinlik Oluştur',
  ManageThreads: 'Alt Başlıkları Yönet',
  ManageMessages: 'Mesajları Yönet',
  ManageNicknames: 'Takma Adları Yönet',
  KickMembers: 'Üyeleri At',
  BanMembers: 'Üyeleri Yasakla',
  ModerateMembers: 'Üyelere Zaman Aşımı Uygula',
  ViewAuditLog: 'Denetim Kaydını Görüntüle',
  ViewGuildInsights: 'Sunucu Analizlerini Görüntüle',
  ViewCreatorMonetizationAnalytics: 'İçerik Üreticisi Gelir Analizleri',
  MentionEveryone: '@everyone, @here ve Tüm Rollerden Bahset',
  PinMessages: 'Mesaj Sabitle',
  BypassSlowmode: 'Yavaş Modu Atla',
  CreateInstantInvite: 'Davet Oluştur',
  ChangeNickname: 'Takma Ad Değiştir',
  ViewChannel: 'Kanalı Görüntüle',
  SendMessages: 'Mesaj Gönder',
  SendMessagesInThreads: 'Alt Başlıklarda Mesaj Gönder',
  CreatePublicThreads: 'Herkese Açık Alt Başlık Oluştur',
  CreatePrivateThreads: 'Özel Alt Başlık Oluştur',
  SendTTSMessages: 'Metin Okuma Mesajı Gönder',
  EmbedLinks: 'Bağlantı Yerleştir',
  AttachFiles: 'Dosya Ekle',
  ReadMessageHistory: 'Mesaj Geçmişini Oku',
  AddReactions: 'Tepki Ekle',
  UseExternalEmojis: 'Harici Emoji Kullan',
  UseExternalStickers: 'Harici Çıkartma Kullan',
  UseApplicationCommands: 'Uygulama Komutlarını Kullan',
  SendVoiceMessages: 'Sesli Mesaj Gönder',
  SendPolls: 'Anket Oluştur',
  UseExternalApps: 'Harici Uygulamaları Kullan',
  Connect: 'Bağlan',
  Speak: 'Konuş',
  Stream: 'Video / Yayın',
  UseEmbeddedActivities: 'Etkinlikleri Kullan',
  UseSoundboard: 'Ses Panelini Kullan',
  UseExternalSounds: 'Harici Sesleri Kullan',
  UseVAD: 'Ses Eylemini Kullan',
  PrioritySpeaker: 'Öncelikli Konuşmacı',
  MuteMembers: 'Üyeleri Sustur',
  DeafenMembers: 'Üyeleri Sağırlaştır',
  MoveMembers: 'Üyeleri Taşı',
  SetVoiceChannelStatus: 'Ses Kanalı Durumu Belirle',
  RequestToSpeak: 'Konuşma İsteği',
};

/** Tek başına sunucuyu ele geçirmeye ya da toplu zarara yeten yetkiler. */
export const CRITICAL_BITS: bigint =
  P.Administrator | P.ManageGuild | P.ManageRoles | P.ManageWebhooks | P.BanMembers;

/** Moderasyon / yönetim yetkileri: self-role ile asla verilmez, eklenmesi yüksek risklidir. */
export const ELEVATED_BITS: bigint =
  P.ManageChannels |
  P.KickMembers |
  P.ModerateMembers |
  P.ManageMessages |
  P.MentionEveryone |
  P.ManageGuildExpressions |
  P.ManageEvents |
  P.ManageThreads |
  P.ViewAuditLog |
  P.ManageNicknames |
  P.MuteMembers |
  P.DeafenMembers |
  P.MoveMembers |
  P.PinMessages |
  P.BypassSlowmode |
  P.ViewGuildInsights |
  P.ViewCreatorMonetizationAnalytics;

export const DANGEROUS_BITS: bigint = CRITICAL_BITS | ELEVATED_BITS;

export type PermissionTier = 'critical' | 'elevated' | 'normal';

export function parseBits(value: string | number | bigint | null | undefined): bigint {
  if (value === null || value === undefined || value === '') return 0n;
  if (typeof value === 'bigint') return value;
  return BigInt(value);
}

export function bitsToNames(bits: bigint): string[] {
  const names: string[] = [];
  let rest = bits;
  for (const p of PERMISSIONS) {
    if ((bits & p.bit) === p.bit) {
      names.push(p.name);
      rest &= ~p.bit;
    }
  }
  for (let i = 0n; rest > 0n && i < 64n; i++) {
    if (rest & (1n << i)) {
      names.push(`UNKNOWN_BIT_${i}`);
      rest &= ~(1n << i);
    }
  }
  return names;
}

export class UnknownPermissionError extends Error {
  override name = 'UnknownPermissionError';
}

export function namesToBits(names: readonly string[]): bigint {
  let bits = 0n;
  for (const name of names) {
    const bit = BY_NAME.get(name);
    if (bit === undefined) {
      const lower = name.toLowerCase();
      const hint = PERMISSION_NAMES.find((n) => n.toLowerCase() === lower);
      throw new UnknownPermissionError(`Bilinmeyen yetki adı: "${name}"${hint ? ` (bunu mu demek istedin: ${hint})` : ''}`);
    }
    bits |= bit;
  }
  return bits;
}

export function isKnownPermission(name: string): boolean {
  return BY_NAME.has(name);
}

export function has(bits: bigint, bit: bigint): boolean {
  return (bits & bit) === bit;
}

export function diffBits(before: bigint, after: bigint): { added: bigint; removed: bigint } {
  return { added: after & ~before, removed: before & ~after };
}

export function tierOf(bits: bigint): PermissionTier {
  if (bits & CRITICAL_BITS) return 'critical';
  if (bits & ELEVATED_BITS) return 'elevated';
  return 'normal';
}

/** "Yönetici (Administrator)" biçiminde etiket. */
export function labelOf(name: string): string {
  const tr = PERMISSION_TR[name];
  return tr ? `${tr} (${name})` : name;
}

// ------------------------------------------------------------------ etkin yetki hesabı

export interface OverwriteLike {
  id: string;
  /** 0 = rol, 1 = üye (Discord OverwriteType) */
  type: number;
  allow: string;
  deny: string;
}

export interface RoleLike {
  id: string;
  permissions: string;
}

/** Sunucu düzeyinde temel yetki (Discord'un resmi algoritması). */
export function basePermissions(params: {
  everyoneRoleId: string;
  roles: readonly RoleLike[];
  memberRoleIds: readonly string[];
  isOwner: boolean;
}): bigint {
  if (params.isOwner) return ALL_PERMISSIONS;
  const byId = new Map(params.roles.map((r) => [r.id, parseBits(r.permissions)]));
  let perms = byId.get(params.everyoneRoleId) ?? 0n;
  for (const id of params.memberRoleIds) perms |= byId.get(id) ?? 0n;
  if (has(perms, P.Administrator)) return ALL_PERMISSIONS;
  return perms;
}

/** Kanal düzeyinde etkin yetki: @everyone, roller (toplu), üye sırasıyla uygulanır. */
export function channelPermissions(params: {
  base: bigint;
  everyoneRoleId: string;
  memberRoleIds: readonly string[];
  memberId?: string | null;
  overwrites: readonly OverwriteLike[];
}): bigint {
  if (has(params.base, P.Administrator)) return ALL_PERMISSIONS;
  let perms = params.base;
  const everyone = params.overwrites.find((o) => o.id === params.everyoneRoleId);
  if (everyone) {
    perms &= ~parseBits(everyone.deny);
    perms |= parseBits(everyone.allow);
  }
  let allow = 0n;
  let deny = 0n;
  const roleSet = new Set(params.memberRoleIds);
  for (const o of params.overwrites) {
    if (o.type === 0 && o.id !== params.everyoneRoleId && roleSet.has(o.id)) {
      allow |= parseBits(o.allow);
      deny |= parseBits(o.deny);
    }
  }
  perms &= ~deny;
  perms |= allow;
  if (params.memberId) {
    const member = params.overwrites.find((o) => o.type === 1 && o.id === params.memberId);
    if (member) {
      perms &= ~parseBits(member.deny);
      perms |= parseBits(member.allow);
    }
  }
  return perms;
}

/** Yalnız bu role (ve @everyone'a) sahip varsayımsal bir üyenin kanaldaki yetkisi. */
export function rolePermissionsInChannel(params: {
  roleId: string;
  everyoneRoleId: string;
  roles: readonly RoleLike[];
  overwrites: readonly OverwriteLike[];
}): bigint {
  const memberRoleIds = params.roleId === params.everyoneRoleId ? [] : [params.roleId];
  const base = basePermissions({
    everyoneRoleId: params.everyoneRoleId,
    roles: params.roles,
    memberRoleIds,
    isOwner: false,
  });
  return channelPermissions({ base, everyoneRoleId: params.everyoneRoleId, memberRoleIds, overwrites: params.overwrites });
}

/**
 * Bir izin üzerine yazmasının (overwrite) değişimi yetki GENİŞLETİYOR mu?
 * Genişletme: yeni allow biti eklenmesi ya da mevcut bir deny bitinin kaldırılması.
 */
export function overwriteChange(
  before: { allow: string; deny: string } | null,
  after: { allow: string; deny: string } | null,
): { newlyAllowed: bigint; noLongerDenied: bigint; newlyDenied: bigint; noLongerAllowed: bigint; isExpansion: boolean } {
  const bAllow = parseBits(before?.allow);
  const bDeny = parseBits(before?.deny);
  const aAllow = parseBits(after?.allow);
  const aDeny = parseBits(after?.deny);
  const newlyAllowed = aAllow & ~bAllow;
  const noLongerDenied = bDeny & ~aDeny;
  const newlyDenied = aDeny & ~bDeny;
  const noLongerAllowed = bAllow & ~aAllow;
  return { newlyAllowed, noLongerDenied, newlyDenied, noLongerAllowed, isExpansion: (newlyAllowed | noLongerDenied) !== 0n };
}
