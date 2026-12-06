import { ChannelType } from 'discord.js';

export const CHANNEL_TYPE_TR: Record<number, string> = {
  [ChannelType.GuildText]: 'metin',
  [ChannelType.GuildVoice]: 'ses',
  [ChannelType.GuildCategory]: 'kategori',
  [ChannelType.GuildAnnouncement]: 'duyuru',
  [ChannelType.GuildStageVoice]: 'sahne',
  [ChannelType.GuildForum]: 'forum',
  [ChannelType.GuildMedia]: 'medya',
  [ChannelType.GuildDirectory]: 'dizin',
  [ChannelType.AnnouncementThread]: 'duyuru alt başlığı',
  [ChannelType.PublicThread]: 'alt başlık',
  [ChannelType.PrivateThread]: 'özel alt başlık',
};

/** Plan dosyasındaki kanal türü adları. */
export const PLAN_CHANNEL_TYPES = {
  text: ChannelType.GuildText,
  voice: ChannelType.GuildVoice,
  category: ChannelType.GuildCategory,
  announcement: ChannelType.GuildAnnouncement,
  forum: ChannelType.GuildForum,
  stage: ChannelType.GuildStageVoice,
  media: ChannelType.GuildMedia,
} as const;

export type PlanChannelType = keyof typeof PLAN_CHANNEL_TYPES;

export function typeName(type: number): string {
  return CHANNEL_TYPE_TR[type] ?? `tür ${type}`;
}

/** Doğrudan mesaj ve sabitleme olan kanallar. */
export function isMessageChannel(type: number): boolean {
  return type === ChannelType.GuildText || type === ChannelType.GuildAnnouncement || type === ChannelType.GuildVoice;
}

/** Sabitlenmiş mesaj taraması yapılacak kanallar (ses kanalı sohbetleri hariç). */
export function isPinScanChannel(type: number): boolean {
  return type === ChannelType.GuildText || type === ChannelType.GuildAnnouncement;
}

export function isVoiceLike(type: number): boolean {
  return type === ChannelType.GuildVoice || type === ChannelType.GuildStageVoice;
}

export function isCategory(type: number): boolean {
  return type === ChannelType.GuildCategory;
}

/**
 * Discord metin tabanlı kanal adlarını küçültür ve boşlukları tireye çevirir.
 * Ses, sahne ve kategori adları olduğu gibi kalır.
 */
export function discordNormalizesName(type: number): boolean {
  return (
    type === ChannelType.GuildText ||
    type === ChannelType.GuildAnnouncement ||
    type === ChannelType.GuildForum ||
    type === ChannelType.GuildMedia
  );
}

/**
 * Discord'un yapacağı dönüşümün yerel taklidi: küçük harf, boşluk yerine tire.
 * Türkçe büyük İ, yerel ayarsız küçültmede "i" + birleşik nokta olur; önce düz "i"ye çevrilir.
 * ASCII büyük I ise İngilizce kabul edilip "i" olur (Türkçe "ı" gerekiyorsa adı küçük harfle yaz).
 */
export function normalizeChannelName(name: string, type: number): string {
  const trimmed = name.trim();
  if (!discordNormalizesName(type)) return trimmed;
  return trimmed.replace(/İ/g, 'i').toLowerCase().replace(/\s+/g, '-');
}
