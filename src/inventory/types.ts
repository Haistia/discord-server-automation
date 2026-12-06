/**
 * Sunucu anlık görüntüsü (snapshot). Yedek dosyasının, raporların, planlayıcının ve
 * doğrulamanın ortak veri modeli. Bilinçli olarak içermediği şeyler:
 * token ya da webhook tokenı, üye listesi, kullanıcı adları (sahip dahil), mesaj içerikleri
 * (yalnız botun kendi sabitlenmiş mesajları hariç), davet bağlantıları, yasak listesi.
 */

export type IntentState = 'enabled' | 'limited' | 'disabled';

export interface GuildInfo {
  id: string;
  name: string;
  description: string | null;
  ownerId: string;
  features: string[];
  isCommunity: boolean;
  preferredLocale: string;
  verificationLevel: number;
  explicitContentFilter: number;
  defaultMessageNotifications: number;
  mfaLevel: number;
  nsfwLevel: number;
  premiumTier: number;
  premiumSubscriptionCount: number | null;
  approximateMemberCount: number | null;
  approximatePresenceCount: number | null;
  systemChannelId: string | null;
  systemChannelFlags: number;
  rulesChannelId: string | null;
  publicUpdatesChannelId: string | null;
  safetyAlertsChannelId: string | null;
  afkChannelId: string | null;
  afkTimeout: number;
  vanityUrlCode: string | null;
  hasIcon: boolean;
  hasBanner: boolean;
  hasSplash: boolean;
}

export interface BotInfo {
  userId: string;
  username: string;
  applicationId: string;
  applicationName: string;
  roleIds: string[];
  /** rank: Discord'un gerçek hiyerarşi sırası (1 = en üst). position eşit olabilir; karşılaştırmada rank kullanılır. */
  highestRole: { id: string; name: string; position: number; rank: number } | null;
  /** Sunucu düzeyinde etkin yetki bit dizisi (string). */
  permissions: string;
  permissionNames: string[];
  isAdministrator: boolean;
  privilegedIntents: { presence: IntentState; guildMembers: IntentState; messageContent: IntentState };
  publicBot: boolean | null;
}

export interface OwnerInfo {
  userId: string;
  /** Sahibin rolleri: yetki koruma kuralları için. Kullanıcı adı tutulmaz. */
  roleIds: string[] | null;
}

export interface RoleInfo {
  id: string;
  name: string;
  colorHex: string;
  secondaryColorHex: string | null;
  tertiaryColorHex: string | null;
  /** Discord'un ham position değeri. Şablonla kurulan sunucularda birçok rolde aynı olabilir. */
  position: number;
  /**
   * Gerçek hiyerarşi sırası, 1 = en üst. Discord eşit position'da daha eski (küçük ID) rolü üstte sayar.
   * Yetki ve hiyerarşi karşılaştırmaları her zaman bununla yapılır.
   */
  rank: number;
  hoist: boolean;
  mentionable: boolean;
  managed: boolean;
  isEveryone: boolean;
  permissions: string;
  permissionNames: string[];
  /** Kritik ve yükseltilmiş (moderasyon/yönetim) yetkiler. */
  dangerousPermissions: string[];
  icon: string | null;
  unicodeEmoji: string | null;
  flags: number;
  tags: {
    botId: string | null;
    integrationId: string | null;
    premiumSubscriber: boolean;
    availableForPurchase: boolean;
    guildConnections: boolean;
    subscriptionListingId: string | null;
  } | null;
  /** Rol üye sayısı (resmi member-counts uç noktası). Okunamazsa null. */
  memberCount: number | null;
  /** Bot bu rolü düzenleyebilir mi (hiyerarşi + managed + @everyone kontrolü). */
  botCanManage: boolean;
}

export interface PermissionOverwriteInfo {
  id: string;
  type: 'role' | 'member';
  /** Rol adı; üye hedeflerinde null (kullanıcı adı tutulmaz). */
  targetName: string | null;
  allow: string;
  deny: string;
  allowNames: string[];
  denyNames: string[];
}

export interface ChannelInfo {
  id: string;
  name: string;
  type: number;
  typeName: string;
  parentId: string | null;
  parentName: string | null;
  position: number;
  topic: string | null;
  nsfw: boolean;
  rateLimitPerUser: number | null;
  bitrate: number | null;
  userLimit: number | null;
  rtcRegion: string | null;
  flags: number;
  lastMessageId: string | null;
  defaultAutoArchiveDuration: number | null;
  availableTags: { id: string; name: string; emoji: string | null }[] | null;
  permissionOverwrites: PermissionOverwriteInfo[];
  /** Kategoriyle izinleri birebir aynı mı. Kategorisizse null. */
  permissionsSynced: boolean | null;
  /** @everyone bu kanalı görebiliyor mu (etkin yetki). */
  everyoneCanView: boolean;
  /** Botun bu kanaldaki etkin yetkisi. */
  botPermissions: string;
  botCanView: boolean;
  botCanManage: boolean;
}

export interface IntegrationInfo {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  applicationId: string | null;
  applicationName: string | null;
  botUserId: string | null;
  botUsername: string | null;
  scopes: string[];
  /** Bu uygulamaya ait managed roller (tags.bot_id / integration_id). */
  managedRoleIds: string[];
}

export interface WebhookInfo {
  id: string;
  type: number;
  typeName: string;
  name: string | null;
  channelId: string | null;
  channelName: string | null;
  applicationId: string | null;
  /** Kanal takibi (follow) webhook'larında kaynak sunucu adı. */
  sourceGuildName: string | null;
}

export interface EmojiInfo {
  id: string;
  name: string | null;
  animated: boolean;
  managed: boolean;
  available: boolean;
  roleRestricted: boolean;
}

export interface StickerInfo {
  id: string;
  name: string;
  formatType: number;
  available: boolean;
}

export interface ScheduledEventInfo {
  id: string;
  name: string;
  status: number;
  entityType: number;
  channelId: string | null;
  scheduledStartTime: string;
  scheduledEndTime: string | null;
  recurring: boolean;
  userCount: number | null;
}

export interface AutoModRuleInfo {
  id: string;
  name: string;
  enabled: boolean;
  eventType: number;
  triggerType: number;
  actionTypes: number[];
  exemptRoleIds: string[];
  exemptChannelIds: string[];
  keywordCount: number;
  regexCount: number;
  presetCount: number;
  allowListCount: number;
}

export interface OnboardingInfo {
  enabled: boolean;
  mode: number;
  defaultChannelIds: string[];
  prompts: {
    id: string;
    type: number;
    title: string;
    singleSelect: boolean;
    required: boolean;
    inOnboarding: boolean;
    options: {
      id: string;
      title: string;
      description: string | null;
      roleIds: string[];
      channelIds: string[];
      emoji: string | null;
    }[];
  }[];
}

export interface WelcomeScreenInfo {
  description: string | null;
  welcomeChannels: { channelId: string; description: string; emojiId: string | null; emojiName: string | null }[];
}

export interface PinInfo {
  messageId: string;
  pinnedAt: string;
  authorId: string;
  authorIsBot: boolean;
  authorIsSelf: boolean;
  createdAt: string;
  editedAt: string | null;
  contentLength: number;
  /** İçerik okunabildi mi (botun kendi mesajı ya da Message Content intent açık). */
  contentReadable: boolean;
  embeds: number;
  attachments: number;
  /** Yalnız botun kendi mesajlarında saklanır (düzenleme geri alınabilsin diye). */
  content: string | null;
}

export interface UnavailableSection {
  section: string;
  reason: string;
}

export interface Snapshot {
  schemaVersion: 1;
  capturedAt: string;
  tool: { name: string; version: string };
  guild: GuildInfo;
  bot: BotInfo;
  owner: OwnerInfo;
  roles: RoleInfo[];
  /** Kategoriler dahil tüm sunucu kanalları (alt başlıklar hariç), Discord kenar çubuğu sırasıyla. */
  channels: ChannelInfo[];
  integrations: IntegrationInfo[] | null;
  webhooks: WebhookInfo[] | null;
  emojis: EmojiInfo[];
  stickers: StickerInfo[];
  scheduledEvents: ScheduledEventInfo[] | null;
  autoModRules: AutoModRuleInfo[] | null;
  onboarding: OnboardingInfo | null;
  welcomeScreen: WelcomeScreenInfo | null;
  /** channelId -> sabitlenmiş mesaj metaverisi */
  pins: Record<string, PinInfo[]>;
  /** Okunamayan bölümler ve nedenleri (rapor bunları açıkça gösterir). */
  unavailable: UnavailableSection[];
}
