import { ApplicationFlags, ChannelType, OverwriteType } from 'discord.js';
import type {
  APIApplication,
  APIAutoModerationRule,
  APIChannel,
  APIGuild,
  APIGuildIntegration,
  APIGuildMember,
  APIGuildOnboarding,
  APIGuildScheduledEvent,
  APIGuildWelcomeScreen,
  APIMessagePin,
  APIRole,
  APIUser,
  APIWebhook,
} from 'discord.js';
import type { DiscordApi } from '../discord/api.ts';
import { isCategory, isPinScanChannel, typeName } from '../discord/channelTypes.ts';
import { describeError } from '../discord/errors.ts';
import {
  ALL_PERMISSIONS,
  basePermissions,
  bitsToNames,
  channelPermissions,
  DANGEROUS_BITS,
  has,
  P,
  parseBits,
} from '../discord/permissions.ts';
import { TOOL_NAME, TOOL_VERSION } from '../meta.ts';
import { isoLocal } from '../util/fs.ts';
import { registerSecret } from '../util/redact.ts';
import { compareRoleHierarchy, sortChannelsForDisplay } from './tree.ts';
import type {
  AutoModRuleInfo,
  BotInfo,
  ChannelInfo,
  GuildInfo,
  IntegrationInfo,
  IntentState,
  OnboardingInfo,
  PermissionOverwriteInfo,
  PinInfo,
  RoleInfo,
  ScheduledEventInfo,
  Snapshot,
  UnavailableSection,
  WebhookInfo,
  WelcomeScreenInfo,
} from './types.ts';

export interface CaptureOptions {
  /** Sabitlenmiş mesaj metaverisi taransın mı (varsayılan: evet). */
  includePins?: boolean;
  /** Kanal başına en fazla kaç sabit okunur. */
  maxPinsPerChannel?: number;
  /**
   * Rol üye sayıları okunsun mu (varsayılan: evet). Bu uç noktanın Discord sınırı çok sıkı (çağrı başına
   * yaklaşık 1,5 dakika bekleme); apply ve doğrulama sayılara ihtiyaç duymadığı için kapatır.
   */
  includeMemberCounts?: boolean;
  onProgress?: (message: string) => void;
}

function hex(n: number | null | undefined): string | null {
  if (n === null || n === undefined) return null;
  return `#${n.toString(16).padStart(6, '0')}`;
}

function intentState(flags: number, full: number, limited: number): IntentState {
  if ((flags & full) === full) return 'enabled';
  if ((flags & limited) === limited) return 'limited';
  return 'disabled';
}

/** Kanal birleşim tipinden alan okumak için gevşek erişim. */
type Loose = Record<string, unknown>;
function str(obj: Loose, key: string): string | null {
  const v = obj[key];
  return typeof v === 'string' ? v : null;
}
function num(obj: Loose, key: string): number | null {
  const v = obj[key];
  return typeof v === 'number' ? v : null;
}

interface RawOverwrite {
  id: string;
  type: number;
  allow: string;
  deny: string;
}

function overwritesOf(channel: APIChannel): RawOverwrite[] {
  const list = (channel as unknown as Loose)['permission_overwrites'];
  return Array.isArray(list) ? (list as RawOverwrite[]) : [];
}

function sameOverwrites(a: RawOverwrite[], b: RawOverwrite[]): boolean {
  if (a.length !== b.length) return false;
  const key = (o: RawOverwrite): string => `${o.id}:${o.type}:${o.allow}:${o.deny}`;
  const set = new Set(a.map(key));
  return b.every((o) => set.has(key(o)));
}

export async function captureSnapshot(api: DiscordApi, options: CaptureOptions = {}): Promise<Snapshot> {
  const progress = options.onProgress ?? (() => undefined);
  const unavailable: UnavailableSection[] = [];
  const optional = async <T>(section: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      unavailable.push({ section, reason: describeError(err) });
      return null;
    }
  };

  progress('bot kimliği okunuyor');
  const [user, app]: [APIUser, APIApplication] = await Promise.all([api.getCurrentUser(), api.getCurrentApplication()]);
  progress('sunucu, kanal ve rol yapısı okunuyor');
  const guild: APIGuild = await api.getGuild();
  const channelsRaw: APIChannel[] = await api.getChannels();
  const rolesRaw: APIRole[] = guild.roles?.length ? guild.roles : await api.getRoles();
  const botMember: APIGuildMember = await api.getMember(user.id);
  const ownerMember = await optional('sahip rolleri', () => api.getMember(guild.owner_id));

  progress('rol üye sayıları, entegrasyonlar, webhook ve otomasyon ayarları okunuyor');
  const counts = options.includeMemberCounts === false ? null : await optional('rol üye sayıları', () => api.getRoleMemberCounts());
  const integrationsRaw = await optional('entegrasyonlar', () => api.getIntegrations());
  const webhooksRaw = await optional('webhooklar', () => api.getWebhooks());
  // Gelen webhook'ların tokenları yalnız maskeleme listesine girer; hiçbir yere yazılmaz.
  for (const w of webhooksRaw ?? []) {
    const token = (w as { token?: unknown }).token;
    if (typeof token === 'string') registerSecret(token);
  }
  const eventsRaw = await optional('planlı etkinlikler', () => api.getScheduledEvents());
  const automodRaw = await optional('otomatik moderasyon', () => api.getAutoModRules());
  const onboardingRaw = await optional('onboarding', () => api.getOnboarding());
  const isCommunity = guild.features.includes('COMMUNITY' as never);
  const welcomeRaw = isCommunity ? await optional('karşılama ekranı', () => api.getWelcomeScreen()) : null;

  // ---------------------------------------------------------------- roller ve bot yetkisi
  const everyoneRoleId = guild.id;
  const roleById = new Map(rolesRaw.map((r) => [r.id, r]));
  const botRoleIds = botMember.roles;
  // Discord'un gerçek sırası: position azalan, eşitlikte eski (küçük ID) rol üstte. @everyone hep en altta.
  const ordered = rolesRaw
    .slice()
    .sort((a, b) => (a.id === everyoneRoleId ? 1 : b.id === everyoneRoleId ? -1 : compareRoleHierarchy(a, b)));
  const rankOf = new Map(ordered.map((r, i) => [r.id, i + 1]));
  const botRoles = botRoleIds.map((id) => roleById.get(id)).filter((r): r is APIRole => Boolean(r));
  const highest = botRoles.reduce<APIRole | null>((best, r) => (!best || compareRoleHierarchy(r, best) < 0 ? r : best), null);
  const botHighestRank = highest ? (rankOf.get(highest.id) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
  const botBase = basePermissions({ everyoneRoleId, roles: rolesRaw, memberRoleIds: botRoleIds, isOwner: guild.owner_id === user.id });
  const botIsAdmin = has(botBase, P.Administrator) || botBase === ALL_PERMISSIONS;

  const roles: RoleInfo[] = ordered
    .map((r) => {
      const rank = rankOf.get(r.id) ?? 0;
      const bits = parseBits(r.permissions);
      const isEveryone = r.id === everyoneRoleId;
      const tags = r.tags
        ? {
            botId: r.tags.bot_id ?? null,
            integrationId: r.tags.integration_id ?? null,
            premiumSubscriber: 'premium_subscriber' in r.tags,
            availableForPurchase: 'available_for_purchase' in r.tags,
            guildConnections: 'guild_connections' in r.tags,
            subscriptionListingId: r.tags.subscription_listing_id ?? null,
          }
        : null;
      const colors = (r as APIRole & { colors?: { primary_color: number; secondary_color: number | null; tertiary_color: number | null } }).colors;
      return {
        id: r.id,
        name: r.name,
        colorHex: hex(colors?.primary_color ?? r.color) ?? '#000000',
        secondaryColorHex: hex(colors?.secondary_color),
        tertiaryColorHex: hex(colors?.tertiary_color),
        position: r.position,
        rank,
        hoist: r.hoist,
        mentionable: r.mentionable,
        managed: r.managed,
        isEveryone,
        permissions: bits.toString(),
        permissionNames: bitsToNames(bits),
        dangerousPermissions: bitsToNames(bits & DANGEROUS_BITS),
        icon: r.icon ?? null,
        unicodeEmoji: r.unicode_emoji ?? null,
        flags: r.flags ?? 0,
        tags,
        memberCount: counts && !isEveryone ? (counts[r.id] ?? 0) : null,
        botCanManage: !r.managed && !isEveryone && rank > botHighestRank && (botIsAdmin || has(botBase, P.ManageRoles)),
      };
    });

  // ---------------------------------------------------------------- kanallar
  const channelById = new Map(channelsRaw.map((c) => [c.id, c]));
  const toOverwriteInfo = (o: RawOverwrite): PermissionOverwriteInfo => {
    const allow = parseBits(o.allow);
    const deny = parseBits(o.deny);
    const isRole = o.type === OverwriteType.Role;
    return {
      id: o.id,
      type: isRole ? 'role' : 'member',
      targetName: isRole ? (o.id === everyoneRoleId ? '@everyone' : (roleById.get(o.id)?.name ?? null)) : null,
      allow: allow.toString(),
      deny: deny.toString(),
      allowNames: bitsToNames(allow),
      denyNames: bitsToNames(deny),
    };
  };

  const everyonePerms = basePermissions({ everyoneRoleId, roles: rolesRaw, memberRoleIds: [], isOwner: false });
  const channels: ChannelInfo[] = channelsRaw.map((c) => {
    const loose = c as unknown as Loose;
    const overwrites = overwritesOf(c);
    const parentId = str(loose, 'parent_id');
    const parent = parentId ? channelById.get(parentId) : undefined;
    const botPerms = channelPermissions({ base: botBase, everyoneRoleId, memberRoleIds: botRoleIds, memberId: user.id, overwrites });
    const evPerms = channelPermissions({ base: everyonePerms, everyoneRoleId, memberRoleIds: [], overwrites });
    const tagsRaw = loose['available_tags'];
    return {
      id: c.id,
      name: str(loose, 'name') ?? '',
      type: c.type,
      typeName: typeName(c.type),
      parentId,
      parentName: parent ? (str(parent as unknown as Loose, 'name') ?? null) : null,
      position: num(loose, 'position') ?? 0,
      topic: str(loose, 'topic'),
      nsfw: loose['nsfw'] === true,
      rateLimitPerUser: num(loose, 'rate_limit_per_user'),
      bitrate: num(loose, 'bitrate'),
      userLimit: num(loose, 'user_limit'),
      rtcRegion: str(loose, 'rtc_region'),
      flags: num(loose, 'flags') ?? 0,
      lastMessageId: str(loose, 'last_message_id'),
      defaultAutoArchiveDuration: num(loose, 'default_auto_archive_duration'),
      availableTags: Array.isArray(tagsRaw)
        ? (tagsRaw as { id: string; name: string; emoji_name?: string | null }[]).map((t) => ({ id: t.id, name: t.name, emoji: t.emoji_name ?? null }))
        : null,
      permissionOverwrites: overwrites.map(toOverwriteInfo),
      permissionsSynced: parent ? sameOverwrites(overwrites, overwritesOf(parent)) : null,
      everyoneCanView: has(evPerms, P.ViewChannel),
      botPermissions: botPerms.toString(),
      botCanView: has(botPerms, P.ViewChannel),
      botCanManage: has(botPerms, P.ViewChannel) && has(botPerms, P.ManageChannels),
    };
  });

  // ---------------------------------------------------------------- sabitlenmiş mesajlar
  const pins: Record<string, PinInfo[]> = {};
  const messageContentState = intentState(app.flags ?? 0, ApplicationFlags.GatewayMessageContent, ApplicationFlags.GatewayMessageContentLimited);
  if (options.includePins !== false) {
    const targets = channels.filter((c) => isPinScanChannel(c.type) && c.botCanView && has(parseBits(c.botPermissions), P.ReadMessageHistory));
    progress(`${targets.length} kanalda sabitlenmiş mesaj metaverisi okunuyor`);
    for (const ch of targets) {
      const list = await optional(`sabitler #${ch.name}`, () => api.getPins(ch.id, options.maxPinsPerChannel ?? 100));
      if (!list) continue;
      pins[ch.id] = list.map((p: APIMessagePin) => {
        const m = p.message;
        const self = m.author.id === user.id;
        return {
          messageId: m.id,
          pinnedAt: p.pinned_at,
          authorId: m.author.id,
          authorIsBot: m.author.bot === true,
          authorIsSelf: self,
          createdAt: m.timestamp,
          editedAt: m.edited_timestamp ?? null,
          contentLength: m.content.length,
          contentReadable: self || messageContentState !== 'disabled',
          embeds: m.embeds.length,
          attachments: m.attachments.length,
          content: self ? m.content : null,
        };
      });
    }
  }

  // ---------------------------------------------------------------- bot bilgisi
  const flags = app.flags ?? 0;
  const bot: BotInfo = {
    userId: user.id,
    username: user.username,
    applicationId: app.id,
    applicationName: app.name,
    roleIds: botRoleIds,
    highestRole: highest ? { id: highest.id, name: highest.name, position: highest.position, rank: botHighestRank } : null,
    permissions: botBase.toString(),
    permissionNames: botIsAdmin ? ['Administrator'] : bitsToNames(botBase),
    isAdministrator: botIsAdmin,
    privilegedIntents: {
      presence: intentState(flags, ApplicationFlags.GatewayPresence, ApplicationFlags.GatewayPresenceLimited),
      guildMembers: intentState(flags, ApplicationFlags.GatewayGuildMembers, ApplicationFlags.GatewayGuildMembersLimited),
      messageContent: messageContentState,
    },
    publicBot: typeof app.bot_public === 'boolean' ? app.bot_public : null,
  };

  const guildInfo: GuildInfo = {
    id: guild.id,
    name: guild.name,
    description: guild.description ?? null,
    ownerId: guild.owner_id,
    features: [...guild.features].map(String).sort(),
    isCommunity,
    preferredLocale: guild.preferred_locale,
    verificationLevel: guild.verification_level,
    explicitContentFilter: guild.explicit_content_filter,
    defaultMessageNotifications: guild.default_message_notifications,
    mfaLevel: guild.mfa_level,
    nsfwLevel: guild.nsfw_level,
    premiumTier: guild.premium_tier,
    premiumSubscriptionCount: guild.premium_subscription_count ?? null,
    approximateMemberCount: guild.approximate_member_count ?? null,
    approximatePresenceCount: guild.approximate_presence_count ?? null,
    systemChannelId: guild.system_channel_id,
    systemChannelFlags: guild.system_channel_flags,
    rulesChannelId: guild.rules_channel_id,
    publicUpdatesChannelId: guild.public_updates_channel_id,
    safetyAlertsChannelId: guild.safety_alerts_channel_id ?? null,
    afkChannelId: guild.afk_channel_id,
    afkTimeout: guild.afk_timeout,
    vanityUrlCode: guild.vanity_url_code,
    hasIcon: Boolean(guild.icon),
    hasBanner: Boolean(guild.banner),
    hasSplash: Boolean(guild.splash),
  };

  const channelName = (id: string | null | undefined): string | null => (id ? (channels.find((c) => c.id === id)?.name ?? null) : null);

  return {
    schemaVersion: 1,
    capturedAt: isoLocal(),
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    guild: guildInfo,
    bot,
    owner: { userId: guild.owner_id, roleIds: ownerMember ? ownerMember.roles : null },
    roles,
    channels: sortChannelsForDisplay(channels),
    integrations: integrationsRaw ? integrationsRaw.map((i) => toIntegration(i, roles)) : null,
    webhooks: webhooksRaw ? webhooksRaw.map((w) => toWebhook(w, channelName)) : null,
    emojis: (guild.emojis ?? []).map((e) => ({
      id: e.id ?? '',
      name: e.name ?? null,
      animated: e.animated === true,
      managed: e.managed === true,
      available: e.available !== false,
      roleRestricted: Array.isArray(e.roles) && e.roles.length > 0,
    })),
    stickers: (guild.stickers ?? []).map((s) => ({ id: s.id, name: s.name, formatType: s.format_type, available: s.available !== false })),
    scheduledEvents: eventsRaw ? eventsRaw.map(toEvent) : null,
    autoModRules: automodRaw ? automodRaw.map(toAutoMod) : null,
    onboarding: onboardingRaw ? toOnboarding(onboardingRaw) : null,
    welcomeScreen: welcomeRaw ? toWelcome(welcomeRaw) : null,
    pins,
    unavailable,
  };
}

function toIntegration(i: APIGuildIntegration, roles: RoleInfo[]): IntegrationInfo {
  const botUser = i.application?.bot ?? null;
  const managedRoleIds = roles
    .filter((r) => r.tags && ((botUser && r.tags.botId === botUser.id) || r.tags.integrationId === i.id))
    .map((r) => r.id);
  return {
    id: i.id,
    name: i.name,
    type: String(i.type),
    enabled: i.enabled !== false,
    applicationId: i.application?.id ?? null,
    applicationName: i.application?.name ?? null,
    botUserId: botUser?.id ?? null,
    botUsername: botUser?.username ?? null,
    scopes: (i.scopes ?? []).map(String),
    managedRoleIds,
  };
}

const WEBHOOK_TYPE_TR: Record<number, string> = { 1: 'gelen (incoming)', 2: 'kanal takibi', 3: 'uygulama' };

function toWebhook(w: APIWebhook, channelName: (id: string | null | undefined) => string | null): WebhookInfo {
  return {
    id: w.id,
    type: w.type,
    typeName: WEBHOOK_TYPE_TR[w.type] ?? `tür ${w.type}`,
    name: w.name ?? null,
    channelId: w.channel_id ?? null,
    channelName: channelName(w.channel_id),
    applicationId: w.application_id ?? null,
    sourceGuildName: w.source_guild?.name ?? null,
  };
}

function toEvent(e: APIGuildScheduledEvent): ScheduledEventInfo {
  return {
    id: e.id,
    name: e.name,
    status: e.status,
    entityType: e.entity_type,
    channelId: e.channel_id ?? null,
    scheduledStartTime: e.scheduled_start_time,
    scheduledEndTime: e.scheduled_end_time ?? null,
    recurring: Boolean((e).recurrence_rule),
    userCount: e.user_count ?? null,
  };
}

function toAutoMod(r: APIAutoModerationRule): AutoModRuleInfo {
  const meta = r.trigger_metadata ?? {};
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    eventType: r.event_type,
    triggerType: r.trigger_type,
    actionTypes: r.actions.map((a) => a.type),
    exemptRoleIds: r.exempt_roles,
    exemptChannelIds: r.exempt_channels,
    keywordCount: meta.keyword_filter?.length ?? 0,
    regexCount: meta.regex_patterns?.length ?? 0,
    presetCount: meta.presets?.length ?? 0,
    allowListCount: meta.allow_list?.length ?? 0,
  };
}

function toOnboarding(o: APIGuildOnboarding): OnboardingInfo {
  return {
    enabled: o.enabled,
    mode: o.mode,
    defaultChannelIds: o.default_channel_ids,
    prompts: o.prompts.map((p) => ({
      id: p.id,
      type: p.type,
      title: p.title,
      singleSelect: p.single_select,
      required: p.required,
      inOnboarding: p.in_onboarding,
      options: p.options.map((opt) => ({
        id: opt.id,
        title: opt.title,
        description: opt.description ?? null,
        roleIds: opt.role_ids,
        channelIds: opt.channel_ids,
        emoji: opt.emoji ? (opt.emoji.name ?? opt.emoji.id ?? null) : null,
      })),
    })),
  };
}

function toWelcome(w: APIGuildWelcomeScreen): WelcomeScreenInfo {
  return {
    description: w.description ?? null,
    welcomeChannels: w.welcome_channels.map((c) => ({
      channelId: c.channel_id,
      description: c.description,
      emojiId: c.emoji_id ?? null,
      emojiName: c.emoji_name ?? null,
    })),
  };
}

/** Bir kanalın kategori dahil yolunu döndürür: "SOHBET / #genel" */
export function channelPath(snapshot: Snapshot, channelId: string): string {
  const ch = snapshot.channels.find((c) => c.id === channelId);
  if (!ch) return channelId;
  const prefix = isCategory(ch.type) ? '' : ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice ? '🔊 ' : '#';
  return ch.parentName ? `${ch.parentName} / ${prefix}${ch.name}` : `${prefix}${ch.name}`;
}
