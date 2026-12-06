import type {
  APIApplication,
  APIAutoModerationRule,
  APIChannel,
  APIEmoji,
  APIGuild,
  APIGuildIntegration,
  APIGuildMember,
  APIGuildOnboarding,
  APIGuildScheduledEvent,
  APIGuildWelcomeScreen,
  APIMessage,
  APIMessagePin,
  APIRole,
  APISticker,
  APIUser,
  APIWebhook,
  RESTAPIPartialCurrentUserGuild,
  RESTGetAPIGatewayBotResult,
  RESTPatchAPIChannelJSONBody,
  RESTPatchAPIChannelMessageJSONBody,
  RESTPatchAPIGuildChannelPositionsJSONBody,
  RESTPatchAPIGuildJSONBody,
  RESTPatchAPIGuildRoleJSONBody,
  RESTPatchAPIGuildRolePositionsJSONBody,
  RESTPatchAPIGuildWelcomeScreenJSONBody,
  RESTPatchAPIWebhookJSONBody,
  RESTPostAPIChannelMessageJSONBody,
  RESTPostAPIChannelWebhookJSONBody,
  RESTPostAPIGuildChannelJSONBody,
  RESTPostAPIGuildRoleJSONBody,
  RESTPutAPIChannelPermissionJSONBody,
  RESTPutAPIGuildOnboardingJSONBody,
} from 'discord.js';
import { TOOL_NAME } from '../meta.ts';

/**
 * Aracın Discord'a eriştiği tek yüzey. Gerçek uygulama: DiscordRestApi
 * (src/discord/rest.ts). Testler: FakeDiscordApi (tests/fakes/fakeApi.ts).
 *
 * Kurallar:
 * - Sunucu kapsamlı her çağrı yalnız `guildId` ile yapılır (başka sunucu ID'si alınmaz).
 * - Kanal, mesaj ve webhook çağrılarında hedefin bu sunucuya ait olduğu doğrulanır
 *   (aksi halde GuildGuardError).
 * - Yazma metotları `unlockWrites()` çağrılmadan ReadOnlyError fırlatır.
 * - `reason` Discord denetim kaydına (X-Audit-Log-Reason) yazılır.
 */
export interface DiscordApi {
  readonly guildId: string;
  readonly writesUnlocked: boolean;
  /** Yalnız executor çağırır; kimlik ve onay kontrollerinden sonra. */
  unlockWrites(reason: string): void;
  lockWrites(): void;

  // Kimlik ve bağlantı
  getGateway(): Promise<{ url: string }>;
  getGatewayBot(): Promise<RESTGetAPIGatewayBotResult>;
  getCurrentUser(): Promise<APIUser>;
  getCurrentApplication(): Promise<APIApplication>;
  getCurrentUserGuilds(): Promise<RESTAPIPartialCurrentUserGuild[]>;

  // Okuma (sunucu kapsamlı)
  getGuild(): Promise<APIGuild>;
  getChannels(): Promise<APIChannel[]>;
  getChannel(channelId: string): Promise<APIChannel>;
  getRoles(): Promise<APIRole[]>;
  getMember(userId: string): Promise<APIGuildMember>;
  getRoleMemberCounts(): Promise<Record<string, number>>;
  getIntegrations(): Promise<APIGuildIntegration[]>;
  getWebhooks(): Promise<APIWebhook[]>;
  getEmojis(): Promise<APIEmoji[]>;
  getStickers(): Promise<APISticker[]>;
  getScheduledEvents(): Promise<APIGuildScheduledEvent[]>;
  getAutoModRules(): Promise<APIAutoModerationRule[]>;
  getOnboarding(): Promise<APIGuildOnboarding>;
  getWelcomeScreen(): Promise<APIGuildWelcomeScreen>;
  getPins(channelId: string, max?: number): Promise<APIMessagePin[]>;
  getMessage(channelId: string, messageId: string): Promise<APIMessage>;
  /** Kanalın son mesajları (en yeni önce). Yalnız idempotency ve doğrulama için, küçük limitle. */
  getRecentMessages(channelId: string, limit: number): Promise<APIMessage[]>;

  // Yazma
  createChannel(body: RESTPostAPIGuildChannelJSONBody, reason: string): Promise<APIChannel>;
  modifyChannel(channelId: string, body: RESTPatchAPIChannelJSONBody, reason: string): Promise<APIChannel>;
  deleteChannel(channelId: string, reason: string): Promise<APIChannel>;
  setChannelOverwrite(
    channelId: string,
    overwriteId: string,
    body: RESTPutAPIChannelPermissionJSONBody,
    reason: string,
  ): Promise<void>;
  deleteChannelOverwrite(channelId: string, overwriteId: string, reason: string): Promise<void>;
  setChannelPositions(body: RESTPatchAPIGuildChannelPositionsJSONBody, reason: string): Promise<void>;
  createRole(body: RESTPostAPIGuildRoleJSONBody, reason: string): Promise<APIRole>;
  modifyRole(roleId: string, body: RESTPatchAPIGuildRoleJSONBody, reason: string): Promise<APIRole>;
  setRolePositions(body: RESTPatchAPIGuildRolePositionsJSONBody, reason: string): Promise<APIRole[]>;
  deleteRole(roleId: string, reason: string): Promise<void>;
  createMessage(channelId: string, body: RESTPostAPIChannelMessageJSONBody): Promise<APIMessage>;
  editMessage(channelId: string, messageId: string, body: RESTPatchAPIChannelMessageJSONBody): Promise<APIMessage>;
  deleteMessage(channelId: string, messageId: string, reason: string): Promise<void>;
  pinMessage(channelId: string, messageId: string, reason: string): Promise<void>;
  unpinMessage(channelId: string, messageId: string, reason: string): Promise<void>;
  createWebhook(channelId: string, body: RESTPostAPIChannelWebhookJSONBody, reason: string): Promise<APIWebhook>;
  modifyWebhook(webhookId: string, body: RESTPatchAPIWebhookJSONBody, reason: string): Promise<APIWebhook>;
  deleteWebhook(webhookId: string, reason: string): Promise<void>;
  modifyGuild(body: RESTPatchAPIGuildJSONBody, reason: string): Promise<APIGuild>;
  modifyOnboarding(body: RESTPutAPIGuildOnboardingJSONBody, reason: string): Promise<APIGuildOnboarding>;
  modifyWelcomeScreen(body: RESTPatchAPIGuildWelcomeScreenJSONBody, reason: string): Promise<APIGuildWelcomeScreen>;
}

/** Denetim kaydı gerekçesi en fazla 512 karakter olabilir. */
export function auditReason(text: string): string {
  const full = `${TOOL_NAME}: ${text}`;
  return full.length > 512 ? `${full.slice(0, 509)}...` : full;
}
