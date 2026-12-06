import { HTTPError, REST, RESTEvents, Routes } from 'discord.js';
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
  RateLimitData,
  RequestData,
  RESTAPIPartialCurrentUserGuild,
  RESTGetAPIChannelMessagesPinsResult,
  RESTGetAPIGatewayBotResult,
  RESTOptions,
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
import { TOOL_NAME, TOOL_VERSION } from '../meta.ts';
import type { DiscordApi } from './api.ts';
import { CircuitOpenError, GuildGuardError, ReadOnlyError, UncertainWriteError } from './errors.ts';

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

/**
 * Yanıtı kaybolsa da yeniden gönderilmesi zararsız istekler (aynı istek aynı sonucu verir).
 * POST (oluşturma, mesaj gönderme) ikinci kez gönderilirse çift kayıt oluşur; DELETE'in ikinci
 * denemesi ilki başarılıysa yanıltıcı "bulunamadı" hatası verir. Bu ikisi asla kendiliğinden tekrarlanmaz.
 */
const RETRYABLE: ReadonlySet<Method> = new Set<Method>(['get', 'patch', 'put']);
const MAX_RETRIES = 2;

function networkErrorCode(err: Error): string | null {
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

/** discord.js'in kendi ölçütü: zaman aşımı, ECONNRESET ya da 5xx (istek Discord'a ulaşmış olabilir). */
function isTransient(err: unknown): boolean {
  if (err instanceof HTTPError) return err.status >= 500 && err.status < 600;
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError') return true;
  return networkErrorCode(err) === 'ECONNRESET' || err.message.includes('ECONNRESET');
}

/** İstek gönderildikten sonra kopan bağlantılar da sonucu belirsiz bırakır. */
function isAmbiguous(err: unknown): boolean {
  if (isTransient(err)) return true;
  if (!(err instanceof Error)) return false;
  const code = networkErrorCode(err);
  return code === 'UND_ERR_SOCKET' || code === 'EPIPE';
}

export interface RestApiOptions {
  token: string;
  guildId: string;
  maxRateLimitWaitMs: number;
  /** Testlerde gerçek ağ yerine sahte fetch vermek için. */
  makeRequest?: RESTOptions['makeRequest'];
  /** Rate limit olduğunda bilgi (CLI kısa bir satır basar). */
  onRateLimit?: (info: RateLimitNotice) => void;
  /** 401/403 sayısı bu eşiğe ulaşınca tüm istekler durur. */
  authFailureLimit?: number;
  restOverrides?: Partial<RESTOptions>;
}

export interface RestStats {
  responses: number;
  /** Önleyici bekleme + gerçek 429 yanıtları toplamı. */
  rateLimited: number;
  rateLimitWaitMs: number;
  authFailures: number;
}

export interface RateLimitNotice {
  route: string;
  retryAfterMs: number;
  global: boolean;
  /** preemptive: kütüphane kova dolduğu için bekletiyor; response: Discord 429 döndü. */
  source: 'preemptive' | 'response';
}

export class DiscordRestApi implements DiscordApi {
  readonly guildId: string;
  readonly stats: RestStats = { responses: 0, rateLimited: 0, rateLimitWaitMs: 0, authFailures: 0 };
  private readonly rest: REST;
  private writes = false;
  private readonly authFailureLimit: number;
  /** channelId -> guild_id (null: sunucuya ait olmayan kanal, ör. DM) */
  private readonly knownChannels = new Map<string, string | null>();

  constructor(options: RestApiOptions) {
    this.guildId = options.guildId;
    this.authFailureLimit = options.authFailureLimit ?? 15;
    const maxWait = options.maxRateLimitWaitMs;
    this.rest = new REST({
      version: '10',
      timeout: 15_000,
      // Uzun beklemelerde sessizce dakikalarca asılı kalmak yerine RateLimitError fırlat.
      rejectOnRateLimit: (data: RateLimitData) => Math.max(data.retryAfter, data.sublimitTimeout) > maxWait,
      userAgentAppendix: `${TOOL_NAME}/${TOOL_VERSION}`,
      ...(options.makeRequest ? { makeRequest: options.makeRequest } : {}),
      ...options.restOverrides,
      // Kütüphane her yöntemi (POST dahil) zaman aşımı, ECONNRESET ve 5xx sonrası yeniden gönderir.
      // Tekrar denemeyi yöntem bazında bu sınıf yapar (call); 429 beklemesi kütüphanede kalır.
      retries: 0,
    }).setToken(options.token);

    this.rest.on(RESTEvents.RateLimited, (info: RateLimitData) => {
      this.stats.rateLimited++;
      this.stats.rateLimitWaitMs += info.retryAfter;
      options.onRateLimit?.({ route: info.route, retryAfterMs: info.retryAfter, global: info.global, source: 'preemptive' });
    });
    this.rest.on(RESTEvents.Response, (request, response) => {
      this.stats.responses++;
      if (response.status === 401 || response.status === 403) this.stats.authFailures++;
      if (response.status === 429) {
        const seconds = Number(response.headers.get('retry-after') ?? '0');
        const ms = Number.isFinite(seconds) ? Math.round(seconds * 1000) : 0;
        this.stats.rateLimited++;
        this.stats.rateLimitWaitMs += ms;
        options.onRateLimit?.({
          route: request.route,
          retryAfterMs: ms,
          global: response.headers.get('x-ratelimit-global') === 'true',
          source: 'response',
        });
      }
    });
  }

  get writesUnlocked(): boolean {
    return this.writes;
  }

  unlockWrites(_reason: string): void {
    this.writes = true;
  }

  lockWrites(): void {
    this.writes = false;
  }

  // ---------------------------------------------------------------- iç yardımcılar

  private checkCircuit(): void {
    if (this.stats.authFailures >= this.authFailureLimit) {
      throw new CircuitOpenError(
        `${this.stats.authFailures} adet 401/403 yanıtı alındı; Discord'un geçersiz istek sınırına yaklaşmamak için istekler durduruldu.`,
      );
    }
  }

  private assertWritable(action: string): void {
    if (!this.writes) {
      throw new ReadOnlyError(
        `Salt okunur oturum: "${action}" engellendi. Yazma yalnız onaylanmış bir plan uygulanırken açılır.`,
      );
    }
  }

  /** Tek istek; yalnız tekrarı zararsız yöntemler geçici hatada en fazla MAX_RETRIES kez yeniden denenir. */
  private async call<T>(method: Method, route: `/${string}`, options: RequestData): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      this.checkCircuit();
      try {
        return (await this.rest[method](route, options)) as T;
      } catch (err) {
        if (attempt < MAX_RETRIES && RETRYABLE.has(method) && isTransient(err)) continue;
        throw err;
      }
    }
  }

  private get<T>(route: `/${string}`, query?: URLSearchParams, auth = true): Promise<T> {
    return this.call<T>('get', route, { ...(query ? { query } : {}), auth });
  }

  private async write<T>(action: string, method: Exclude<Method, 'get'>, route: `/${string}`, body?: unknown, reason?: string): Promise<T> {
    this.assertWritable(action);
    const options = { ...(body !== undefined ? { body } : {}), ...(reason ? { reason } : {}) };
    try {
      return await this.call<T>(method, route, options);
    } catch (err) {
      // İstek gitmiş ama yanıt gelmemiş olabilir: çağırana (ve kayda) sonucun belirsiz olduğu söylenir.
      if (isAmbiguous(err)) throw new UncertainWriteError(action, method, err);
      throw err;
    }
  }

  /** Kanal (ve dolayısıyla mesaj/pin) bu sunucuya ait değilse işlemi engeller. */
  private async assertChannelInGuild(channelId: string): Promise<void> {
    let owner = this.knownChannels.get(channelId);
    if (owner === undefined) {
      const channel = await this.get<APIChannel>(Routes.channel(channelId));
      owner = 'guild_id' in channel && typeof channel.guild_id === 'string' ? channel.guild_id : null;
      this.knownChannels.set(channelId, owner);
    }
    if (owner !== this.guildId) {
      throw new GuildGuardError(`Kanal ${channelId} yapılandırılan sunucuya ait değil; işlem engellendi.`);
    }
  }

  private async assertWebhookInGuild(webhookId: string): Promise<void> {
    const hook = await this.get<APIWebhook>(Routes.webhook(webhookId));
    if (hook.guild_id !== this.guildId) {
      throw new GuildGuardError(`Webhook ${webhookId} yapılandırılan sunucuya ait değil; işlem engellendi.`);
    }
  }

  // ---------------------------------------------------------------- kimlik

  getGateway(): Promise<{ url: string }> {
    return this.get(Routes.gateway(), undefined, false);
  }

  getGatewayBot(): Promise<RESTGetAPIGatewayBotResult> {
    return this.get(Routes.gatewayBot());
  }

  getCurrentUser(): Promise<APIUser> {
    return this.get(Routes.user('@me'));
  }

  getCurrentApplication(): Promise<APIApplication> {
    return this.get(Routes.currentApplication());
  }

  getCurrentUserGuilds(): Promise<RESTAPIPartialCurrentUserGuild[]> {
    return this.get(Routes.userGuilds(), new URLSearchParams({ limit: '200' }));
  }

  // ---------------------------------------------------------------- okuma

  getGuild(): Promise<APIGuild> {
    return this.get(Routes.guild(this.guildId), new URLSearchParams({ with_counts: 'true' }));
  }

  async getChannels(): Promise<APIChannel[]> {
    const channels = await this.get<APIChannel[]>(Routes.guildChannels(this.guildId));
    for (const c of channels) this.knownChannels.set(c.id, this.guildId);
    return channels;
  }

  async getChannel(channelId: string): Promise<APIChannel> {
    await this.assertChannelInGuild(channelId);
    return this.get(Routes.channel(channelId));
  }

  getRoles(): Promise<APIRole[]> {
    return this.get(Routes.guildRoles(this.guildId));
  }

  getMember(userId: string): Promise<APIGuildMember> {
    return this.get(Routes.guildMember(this.guildId, userId));
  }

  getRoleMemberCounts(): Promise<Record<string, number>> {
    return this.get(Routes.guildRoleMemberCounts(this.guildId));
  }

  getIntegrations(): Promise<APIGuildIntegration[]> {
    return this.get(Routes.guildIntegrations(this.guildId));
  }

  getWebhooks(): Promise<APIWebhook[]> {
    return this.get(Routes.guildWebhooks(this.guildId));
  }

  getEmojis(): Promise<APIEmoji[]> {
    return this.get(Routes.guildEmojis(this.guildId));
  }

  getStickers(): Promise<APISticker[]> {
    return this.get(Routes.guildStickers(this.guildId));
  }

  getScheduledEvents(): Promise<APIGuildScheduledEvent[]> {
    return this.get(Routes.guildScheduledEvents(this.guildId));
  }

  getAutoModRules(): Promise<APIAutoModerationRule[]> {
    return this.get(Routes.guildAutoModerationRules(this.guildId));
  }

  getOnboarding(): Promise<APIGuildOnboarding> {
    return this.get(Routes.guildOnboarding(this.guildId));
  }

  getWelcomeScreen(): Promise<APIGuildWelcomeScreen> {
    return this.get(Routes.guildWelcomeScreen(this.guildId));
  }

  async getPins(channelId: string, max = 250): Promise<APIMessagePin[]> {
    await this.assertChannelInGuild(channelId);
    const items: APIMessagePin[] = [];
    let before: string | undefined;
    while (items.length < max) {
      const query = new URLSearchParams({ limit: '50' });
      if (before) query.set('before', before);
      const page = await this.get<RESTGetAPIChannelMessagesPinsResult>(Routes.channelMessagesPins(channelId), query);
      items.push(...page.items);
      const last = page.items.at(-1);
      if (!page.has_more || !last) break;
      before = last.pinned_at;
    }
    return items.slice(0, max);
  }

  async getMessage(channelId: string, messageId: string): Promise<APIMessage> {
    await this.assertChannelInGuild(channelId);
    return this.get(Routes.channelMessage(channelId, messageId));
  }

  async getRecentMessages(channelId: string, limit: number): Promise<APIMessage[]> {
    await this.assertChannelInGuild(channelId);
    const n = Math.max(1, Math.min(100, Math.floor(limit)));
    return this.get(Routes.channelMessages(channelId), new URLSearchParams({ limit: String(n) }));
  }

  // ---------------------------------------------------------------- yazma

  async createChannel(body: RESTPostAPIGuildChannelJSONBody, reason: string): Promise<APIChannel> {
    const channel = await this.write<APIChannel>('kanal oluştur', 'post', Routes.guildChannels(this.guildId), body, reason);
    this.knownChannels.set(channel.id, this.guildId);
    return channel;
  }

  async modifyChannel(channelId: string, body: RESTPatchAPIChannelJSONBody, reason: string): Promise<APIChannel> {
    this.assertWritable('kanal düzenle');
    await this.assertChannelInGuild(channelId);
    return this.write('kanal düzenle', 'patch', Routes.channel(channelId), body, reason);
  }

  async deleteChannel(channelId: string, reason: string): Promise<APIChannel> {
    this.assertWritable('kanal sil');
    await this.assertChannelInGuild(channelId);
    return this.write('kanal sil', 'delete', Routes.channel(channelId), undefined, reason);
  }

  async setChannelOverwrite(
    channelId: string,
    overwriteId: string,
    body: RESTPutAPIChannelPermissionJSONBody,
    reason: string,
  ): Promise<void> {
    this.assertWritable('kanal izni ayarla');
    await this.assertChannelInGuild(channelId);
    await this.write('kanal izni ayarla', 'put', Routes.channelPermission(channelId, overwriteId), body, reason);
  }

  async deleteChannelOverwrite(channelId: string, overwriteId: string, reason: string): Promise<void> {
    this.assertWritable('kanal iznini kaldır');
    await this.assertChannelInGuild(channelId);
    await this.write('kanal iznini kaldır', 'delete', Routes.channelPermission(channelId, overwriteId), undefined, reason);
  }

  async setChannelPositions(body: RESTPatchAPIGuildChannelPositionsJSONBody, reason: string): Promise<void> {
    this.assertWritable('kanal sırası');
    for (const item of body) await this.assertChannelInGuild(item.id);
    await this.write('kanal sırası', 'patch', Routes.guildChannels(this.guildId), body, reason);
  }

  createRole(body: RESTPostAPIGuildRoleJSONBody, reason: string): Promise<APIRole> {
    return this.write('rol oluştur', 'post', Routes.guildRoles(this.guildId), body, reason);
  }

  modifyRole(roleId: string, body: RESTPatchAPIGuildRoleJSONBody, reason: string): Promise<APIRole> {
    return this.write('rol düzenle', 'patch', Routes.guildRole(this.guildId, roleId), body, reason);
  }

  setRolePositions(body: RESTPatchAPIGuildRolePositionsJSONBody, reason: string): Promise<APIRole[]> {
    return this.write('rol sırası', 'patch', Routes.guildRoles(this.guildId), body, reason);
  }

  async deleteRole(roleId: string, reason: string): Promise<void> {
    await this.write('rol sil', 'delete', Routes.guildRole(this.guildId, roleId), undefined, reason);
  }

  async createMessage(channelId: string, body: RESTPostAPIChannelMessageJSONBody): Promise<APIMessage> {
    this.assertWritable('mesaj gönder');
    await this.assertChannelInGuild(channelId);
    // Varsayılan: hiçbir bahsetme (ping) çalışmaz. Toplu ping kazara atılamaz. Açıkça undefined
    // verilen alan da varsayılanı ezmez (JSON'da alan düşer ve Discord tüm pingleri çalıştırır).
    const safeBody = { ...body, allowed_mentions: body.allowed_mentions ?? { parse: [] } };
    return this.write('mesaj gönder', 'post', Routes.channelMessages(channelId), safeBody);
  }

  async editMessage(channelId: string, messageId: string, body: RESTPatchAPIChannelMessageJSONBody): Promise<APIMessage> {
    this.assertWritable('mesaj düzenle');
    await this.assertChannelInGuild(channelId);
    const safeBody = { ...body, allowed_mentions: body.allowed_mentions ?? { parse: [] } };
    return this.write('mesaj düzenle', 'patch', Routes.channelMessage(channelId, messageId), safeBody);
  }

  async deleteMessage(channelId: string, messageId: string, reason: string): Promise<void> {
    this.assertWritable('mesaj sil');
    await this.assertChannelInGuild(channelId);
    await this.write('mesaj sil', 'delete', Routes.channelMessage(channelId, messageId), undefined, reason);
  }

  async pinMessage(channelId: string, messageId: string, reason: string): Promise<void> {
    this.assertWritable('mesaj sabitle');
    await this.assertChannelInGuild(channelId);
    await this.write('mesaj sabitle', 'put', Routes.channelMessagesPin(channelId, messageId), undefined, reason);
  }

  async unpinMessage(channelId: string, messageId: string, reason: string): Promise<void> {
    this.assertWritable('sabitlemeyi kaldır');
    await this.assertChannelInGuild(channelId);
    await this.write('sabitlemeyi kaldır', 'delete', Routes.channelMessagesPin(channelId, messageId), undefined, reason);
  }

  async createWebhook(channelId: string, body: RESTPostAPIChannelWebhookJSONBody, reason: string): Promise<APIWebhook> {
    this.assertWritable('webhook oluştur');
    await this.assertChannelInGuild(channelId);
    return this.write('webhook oluştur', 'post', Routes.channelWebhooks(channelId), body, reason);
  }

  async modifyWebhook(webhookId: string, body: RESTPatchAPIWebhookJSONBody, reason: string): Promise<APIWebhook> {
    this.assertWritable('webhook düzenle');
    await this.assertWebhookInGuild(webhookId);
    if (body.channel_id) await this.assertChannelInGuild(body.channel_id);
    return this.write('webhook düzenle', 'patch', Routes.webhook(webhookId), body, reason);
  }

  async deleteWebhook(webhookId: string, reason: string): Promise<void> {
    this.assertWritable('webhook sil');
    await this.assertWebhookInGuild(webhookId);
    await this.write('webhook sil', 'delete', Routes.webhook(webhookId), undefined, reason);
  }

  modifyGuild(body: RESTPatchAPIGuildJSONBody, reason: string): Promise<APIGuild> {
    return this.write('sunucu ayarı', 'patch', Routes.guild(this.guildId), body, reason);
  }

  modifyOnboarding(body: RESTPutAPIGuildOnboardingJSONBody, reason: string): Promise<APIGuildOnboarding> {
    return this.write('onboarding', 'put', Routes.guildOnboarding(this.guildId), body, reason);
  }

  modifyWelcomeScreen(body: RESTPatchAPIGuildWelcomeScreenJSONBody, reason: string): Promise<APIGuildWelcomeScreen> {
    return this.write('karşılama ekranı', 'patch', Routes.guildWelcomeScreen(this.guildId), body, reason);
  }
}
