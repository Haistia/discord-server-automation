import { ChannelType, DiscordAPIError, GuildFeature, GuildOnboardingPromptType } from 'discord.js';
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
import type { DiscordApi } from '../../src/discord/api.ts';
import { GuildGuardError, ReadOnlyError } from '../../src/discord/errors.ts';
import { ALL_PERMISSIONS, has, P, parseBits } from '../../src/discord/permissions.ts';
import { compareRoleHierarchy } from '../../src/inventory/tree.ts';

/**
 * Bellek içi sahte Discord sunucusu. DiscordApi arayüzünü gerçekçi kurallarla uygular:
 * salt okunur kilit, sunucu kilidi, metin kanalı adı normalizasyonu, rol hiyerarşisi,
 * başkasının mesajını düzenleyememe, kategori izin eşitleme. Hata enjekte edilebilir.
 *
 * İstek gövdesi sözleşmesi: her yazma gövdesi JSON'a çevrilebilmeli (REST katmanı JSON.stringify
 * kullanır) ve yalnız Discord v10 belgelerindeki (discord-api-types) alanları taşımalı. Belgelenmemiş
 * bir alan (ör. PATCH /channels/{id} içinde lock_permissions) 400 / 50035 ile reddedilir; böylece
 * yürütücü Discord'un yok saydığı bir alana güvenirse testler bunu yakalar.
 */

export interface FakeOverwrite {
  id: string;
  type: number;
  allow: string;
  deny: string;
}

export interface FakeChannel {
  id: string;
  guild_id: string;
  type: number;
  name: string;
  position: number;
  parent_id: string | null;
  topic?: string | null;
  nsfw?: boolean;
  rate_limit_per_user?: number;
  bitrate?: number;
  user_limit?: number;
  rtc_region?: string | null;
  flags?: number;
  last_message_id?: string | null;
  permission_overwrites: FakeOverwrite[];
}

export interface FakeMessage {
  id: string;
  channel_id: string;
  author: { id: string; username: string; bot?: boolean };
  content: string;
  embeds: unknown[];
  attachments: unknown[];
  timestamp: string;
  edited_timestamp: string | null;
  pinned: boolean;
  pinned_at: string | null;
  type: number;
}

export interface FakeState {
  guild: Omit<APIGuild, 'roles'>;
  roles: APIRole[];
  channels: FakeChannel[];
  /** Başka bir sunucuya ait kanallar (sunucu kilidi testleri için). */
  foreignChannels: FakeChannel[];
  members: Record<string, { roles: string[] }>;
  messages: Record<string, FakeMessage[]>;
  integrations: APIGuildIntegration[];
  webhooks: (APIWebhook & { token?: string })[];
  onboarding: APIGuildOnboarding;
  welcomeScreen: APIGuildWelcomeScreen | null;
  scheduledEvents: APIGuildScheduledEvent[];
  autoModRules: APIAutoModerationRule[];
  roleMemberCounts: Record<string, number>;
  botUser: APIUser;
  app: APIApplication;
  userGuilds: RESTAPIPartialCurrentUserGuild[];
}

const MUTATING = new Set([
  'createChannel',
  'modifyChannel',
  'deleteChannel',
  'setChannelOverwrite',
  'deleteChannelOverwrite',
  'setChannelPositions',
  'createRole',
  'modifyRole',
  'setRolePositions',
  'deleteRole',
  'createMessage',
  'editMessage',
  'deleteMessage',
  'pinMessage',
  'unpinMessage',
  'createWebhook',
  'modifyWebhook',
  'deleteWebhook',
  'modifyGuild',
  'modifyOnboarding',
  'modifyWelcomeScreen',
]);

let idSeq = 1_400_000_000_000_000_000n;
export function nextId(): string {
  idSeq += 1n;
  return idSeq.toString();
}

const clone = <T>(v: T): T => structuredClone(v);

/** Yetki bit dizisi gibi gelen değeri (string | number | bigint) string'e çevirir. */
function bitString(v: unknown): string {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' ? String(v) : '0';
}

/** Discord'un 50035 hatalarındaki alan hataları: { "alan.yolu": { _errors: [{ code, message }] } }. */
export type FormErrors = Record<string, { _errors: { code: string; message: string }[] }>;

export function discordError(status: number, code: number, message: string, method = 'PATCH', path = '/fake', errors?: FormErrors): DiscordAPIError {
  return new DiscordAPIError({ code, message, ...(errors ? { errors } : {}) }, code, status, method, `https://discord.com/api/v10${path}`, {
    body: undefined,
    files: undefined,
  });
}

// ---------------------------------------------------------------- istek gövdesi sözleşmesi

/** Discord v10 alanları (discord-api-types/rest/v10). Listede olmayan alan gönderilirse istek reddedilir. */
const FIELDS = {
  channelCreate: [
    'name', 'type', 'topic', 'bitrate', 'user_limit', 'rate_limit_per_user', 'position', 'permission_overwrites', 'parent_id', 'nsfw',
    'rtc_region', 'video_quality_mode', 'default_auto_archive_duration', 'default_reaction_emoji', 'available_tags', 'default_sort_order',
    'default_forum_layout', 'default_thread_rate_limit_per_user', 'flags',
  ],
  // lock_permissions bu uç noktada yok: yalnız PATCH /guilds/{id}/channels (sıralama) kabul eder.
  channelPatch: [
    'name', 'type', 'position', 'topic', 'nsfw', 'rate_limit_per_user', 'bitrate', 'user_limit', 'permission_overwrites', 'parent_id',
    'rtc_region', 'video_quality_mode', 'default_auto_archive_duration', 'flags', 'available_tags', 'default_reaction_emoji',
    'default_thread_rate_limit_per_user', 'default_sort_order', 'default_forum_layout',
  ],
  overwrite: ['id', 'type', 'allow', 'deny'],
  overwritePut: ['type', 'allow', 'deny'],
  channelPosition: ['id', 'position', 'lock_permissions', 'parent_id'],
  role: ['name', 'permissions', 'color', 'colors', 'hoist', 'icon', 'unicode_emoji', 'mentionable'],
  roleColors: ['primary_color', 'secondary_color', 'tertiary_color'],
  rolePosition: ['id', 'position'],
  messageCreate: ['content', 'nonce', 'tts', 'embeds', 'allowed_mentions', 'message_reference', 'components', 'sticker_ids', 'attachments', 'flags', 'enforce_nonce', 'poll'],
  messageEdit: ['content', 'embeds', 'flags', 'allowed_mentions', 'attachments', 'components'],
  embed: ['title', 'type', 'description', 'url', 'timestamp', 'color', 'footer', 'image', 'thumbnail', 'video', 'provider', 'author', 'fields'],
  embedField: ['name', 'value', 'inline'],
  embedFooter: ['text', 'icon_url'],
  allowedMentions: ['parse', 'roles', 'users', 'replied_user'],
  webhookCreate: ['name', 'avatar'],
  webhookPatch: ['name', 'avatar', 'channel_id'],
  guildPatch: [
    'name', 'region', 'verification_level', 'default_message_notifications', 'explicit_content_filter', 'afk_channel_id', 'afk_timeout', 'icon',
    'owner_id', 'splash', 'discovery_splash', 'banner', 'system_channel_id', 'system_channel_flags', 'rules_channel_id', 'public_updates_channel_id',
    'preferred_locale', 'features', 'description', 'premium_progress_bar_enabled', 'safety_alerts_channel_id',
  ],
  onboarding: ['prompts', 'default_channel_ids', 'enabled', 'mode'],
  onboardingPrompt: ['id', 'title', 'options', 'single_select', 'required', 'in_onboarding', 'type'],
  // Yazarken emoji nesnesi değil emoji_id / emoji_name / emoji_animated kullanılır (Discord belgesi).
  onboardingOption: ['id', 'title', 'description', 'channel_ids', 'role_ids', 'emoji_id', 'emoji_name', 'emoji_animated'],
  welcomeScreen: ['enabled', 'welcome_channels', 'description'],
  welcomeChannel: ['channel_id', 'description', 'emoji_id', 'emoji_name'],
} as const satisfies Record<string, readonly string[]>;

/** API ile açılıp kapatılabilen sunucu özellikleri; diğerleri istekte olsa da olmasa da değişmez. */
const MUTABLE_FEATURES: readonly string[] = ['COMMUNITY', 'DISCOVERABLE', 'INVITES_DISABLED', 'RAID_ALERTS_DISABLED'];

const SNOWFLAKE = /^\d{17,20}$/;

type Json = Record<string, unknown>;

/** 400 / 50035 Invalid Form Body; alan yolu Discord gibi errors altında döner. */
function formError(method: string, route: string, field: string, message: string): DiscordAPIError {
  return discordError(400, 50035, 'Invalid Form Body', method, route, { [field || '(gövde)']: { _errors: [{ code: 'BODY_INVALID', message }] } });
}

/** Gerçek REST katmanı gövdeyi JSON.stringify ile gönderir: bigint gibi değerler istek çıkmadan hata verir. */
function assertJson(body: unknown): void {
  JSON.stringify(body);
}

class BodyChecker {
  readonly method: string;
  readonly route: string;

  constructor(method: string, route: string) {
    this.method = method;
    this.route = route;
  }

  fail(field: string, message: string): never {
    throw formError(this.method, this.route, field, message);
  }

  /** Nesne ve yalnız izinli alanlar. undefined alanlar JSON'a girmediği için sayılmaz. */
  object(value: unknown, allowed: readonly string[], where = ''): Json {
    if (!value || typeof value !== 'object' || Array.isArray(value)) this.fail(where, 'nesne bekleniyordu');
    const obj = value as Json;
    for (const [key, v] of Object.entries(obj)) {
      if (v !== undefined && !allowed.includes(key)) this.fail(where ? `${where}.${key}` : key, 'belgelenmemiş alan');
    }
    return obj;
  }

  list(value: unknown, where: string): unknown[] {
    if (!Array.isArray(value)) this.fail(where, 'dizi bekleniyordu');
    return value as unknown[];
  }

  objects(value: unknown, allowed: readonly string[], where: string): Json[] {
    return this.list(value, where).map((item, i) => this.object(item, allowed, where ? `${where}.${i}` : String(i)));
  }

  /** Yetki bit dizisi: v10'da ondalık sayı içeren string. */
  bits(value: unknown, where: string): void {
    if (value === undefined || value === null) return;
    if (typeof value !== 'string' || !/^\d+$/.test(value)) this.fail(where, 'yetki bit dizisi ondalık string olmalı');
  }

  overwrites(value: unknown, where: string, allowed: readonly string[] = FIELDS.overwrite): void {
    if (value === undefined || value === null) return;
    this.objects(value, allowed, where).forEach((o, i) => this.overwrite(o, `${where}.${i}`));
  }

  overwrite(o: Json, where: string): void {
    const at = (key: string): string => (where ? `${where}.${key}` : key);
    if (o['type'] !== 0 && o['type'] !== 1) this.fail(at('type'), 'type 0 (rol) ya da 1 (üye) olmalı');
    this.bits(o['allow'], at('allow'));
    this.bits(o['deny'], at('deny'));
  }

  embeds(value: unknown): void {
    if (value === undefined || value === null) return;
    this.objects(value, FIELDS.embed, 'embeds').forEach((e, i) => {
      if (e['fields'] !== undefined) this.objects(e['fields'], FIELDS.embedField, `embeds.${i}.fields`);
      if (e['footer'] !== undefined) this.object(e['footer'], FIELDS.embedFooter, `embeds.${i}.footer`);
    });
  }

  allowedMentions(value: unknown): void {
    if (value === undefined || value === null) return;
    const m = this.object(value, FIELDS.allowedMentions, 'allowed_mentions');
    const parse = m['parse'] === undefined ? [] : this.list(m['parse'], 'allowed_mentions.parse');
    for (const p of parse) if (p !== 'roles' && p !== 'users' && p !== 'everyone') this.fail('allowed_mentions.parse', `geçersiz bahsetme türü: ${String(p)}`);
    // Discord: parse içinde "users" varken users listesi (ya da "roles" varken roles listesi) verilemez.
    if (parse.includes('users') && Array.isArray(m['users']) && m['users'].length > 0) this.fail('allowed_mentions.users', 'parse:users ile birlikte kullanılamaz');
    if (parse.includes('roles') && Array.isArray(m['roles']) && m['roles'].length > 0) this.fail('allowed_mentions.roles', 'parse:roles ile birlikte kullanılamaz');
  }
}

function textNormalized(type: number): boolean {
  return [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia].includes(type);
}

function normalizeName(name: string, type: number): string {
  return textNormalized(type) ? name.trim().replace(/İ/g, 'i').toLowerCase().replace(/\s+/g, '-') : name.trim();
}

export interface CallRecord {
  method: string;
  args: unknown[];
}

export class FakeDiscordApi implements DiscordApi {
  readonly guildId: string;
  readonly state: FakeState;
  readonly calls: CallRecord[] = [];
  /**
   * true: kanal sıralamasında lock_permissions belgedeki gibi yalnız kanal BAŞKA bir kategoriye taşınırken
   * izinleri eşitler. false (varsayılan, eski testler için): parent_id verilen her öğede eşitler.
   */
  strictLockPermissions = false;
  private writes = false;
  private failures: { method: string; error: Error; remaining: number; skip: number }[] = [];
  private clock = Date.parse('2026-11-16T12:00:00.000Z');

  constructor(state: FakeState) {
    this.state = state;
    this.guildId = state.guild.id;
  }

  // ---------------------------------------------------------------- test yardımcıları

  /**
   * Bir sonraki `times` çağrıda bu metot verilen hatayı fırlatır. `after` verilirse önce o kadar çağrı
   * başarıyla geçer (ör. bir işlem içindeki ikinci okumayı düşürmek için).
   */
  failNext(method: string, error: Error, times = 1, after = 0): void {
    this.failures.push({ method, error, remaining: times, skip: after });
  }

  get mutationCalls(): CallRecord[] {
    return this.calls.filter((c) => MUTATING.has(c.method));
  }

  channel(id: string): FakeChannel | undefined {
    return this.state.channels.find((c) => c.id === id);
  }

  role(id: string): APIRole | undefined {
    return this.state.roles.find((r) => r.id === id);
  }

  /** Bir kanala dışarıdan (başka bir kullanıcı adına) mesaj ekler. */
  addMessage(channelId: string, authorId: string, content: string, opts: { bot?: boolean; pinned?: boolean } = {}): FakeMessage {
    const msg: FakeMessage = {
      id: nextId(),
      channel_id: channelId,
      author: { id: authorId, username: `user-${authorId.slice(-4)}`, ...(opts.bot ? { bot: true } : {}) },
      content,
      embeds: [],
      attachments: [],
      timestamp: this.now(),
      edited_timestamp: null,
      pinned: opts.pinned === true,
      pinned_at: opts.pinned ? this.now() : null,
      type: 0,
    };
    (this.state.messages[channelId] ??= []).push(msg);
    const ch = this.channel(channelId);
    if (ch) ch.last_message_id = msg.id;
    return msg;
  }

  private now(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  private record(method: string, args: unknown[]): void {
    this.calls.push({ method, args: clone(args) });
    const f = this.failures.find((x) => x.method === method && x.remaining > 0);
    if (f && f.skip > 0) {
      f.skip--;
    } else if (f) {
      f.remaining--;
      throw f.error;
    }
    if (MUTATING.has(method) && !this.writes) {
      throw new ReadOnlyError(`Salt okunur oturum: "${method}" engellendi.`);
    }
  }

  private requireChannel(channelId: string, method = 'GET'): FakeChannel {
    if (this.state.foreignChannels.some((c) => c.id === channelId)) {
      throw new GuildGuardError(`Kanal ${channelId} yapılandırılan sunucuya ait değil; işlem engellendi.`);
    }
    const ch = this.channel(channelId);
    if (!ch) throw discordError(404, 10003, 'Unknown Channel', method, `/channels/${channelId}`);
    return ch;
  }

  private botHighestPosition(): number {
    const roles = this.state.members[this.state.botUser.id]?.roles ?? [];
    return Math.max(0, ...roles.map((id) => this.role(id)?.position ?? 0));
  }

  /** Discord kuralı: hedef rol, botun en yüksek rolünden kesin aşağıda olmalı (eşit position'da eski rol üstte). */
  private botIsAbove(target: APIRole): boolean {
    const roles = (this.state.members[this.state.botUser.id]?.roles ?? []).map((id) => this.role(id)).filter((r): r is APIRole => Boolean(r));
    return roles.some((r) => compareRoleHierarchy(r, target) < 0);
  }

  private toApiChannel(c: FakeChannel): APIChannel {
    return clone(c);
  }

  private toApiMessage(m: FakeMessage): APIMessage {
    return clone(m) as unknown as APIMessage;
  }

  // ---------------------------------------------------------------- DiscordApi: kilit

  get writesUnlocked(): boolean {
    return this.writes;
  }

  unlockWrites(_reason: string): void {
    this.writes = true;
  }

  lockWrites(): void {
    this.writes = false;
  }

  // ---------------------------------------------------------------- kimlik

  async getGateway(): Promise<{ url: string }> {
    this.record('getGateway', []);
    return Promise.resolve({ url: 'wss://gateway.discord.gg' });
  }

  async getGatewayBot(): Promise<RESTGetAPIGatewayBotResult> {
    this.record('getGatewayBot', []);
    return Promise.resolve({
      url: 'wss://gateway.discord.gg',
      shards: 1,
      session_start_limit: { total: 1000, remaining: 999, reset_after: 86_000_000, max_concurrency: 1 },
    });
  }

  async getCurrentUser(): Promise<APIUser> {
    this.record('getCurrentUser', []);
    return Promise.resolve(clone(this.state.botUser));
  }

  async getCurrentApplication(): Promise<APIApplication> {
    this.record('getCurrentApplication', []);
    return Promise.resolve(clone(this.state.app));
  }

  async getCurrentUserGuilds(): Promise<RESTAPIPartialCurrentUserGuild[]> {
    this.record('getCurrentUserGuilds', []);
    return Promise.resolve(clone(this.state.userGuilds));
  }

  // ---------------------------------------------------------------- okuma

  async getGuild(): Promise<APIGuild> {
    this.record('getGuild', []);
    return Promise.resolve(clone({ ...this.state.guild, roles: this.state.roles }));
  }

  async getChannels(): Promise<APIChannel[]> {
    this.record('getChannels', []);
    return Promise.resolve(this.state.channels.map((c) => this.toApiChannel(c)));
  }

  async getChannel(channelId: string): Promise<APIChannel> {
    this.record('getChannel', [channelId]);
    return Promise.resolve(this.toApiChannel(this.requireChannel(channelId)));
  }

  async getRoles(): Promise<APIRole[]> {
    this.record('getRoles', []);
    return Promise.resolve(clone(this.state.roles));
  }

  async getMember(userId: string): Promise<APIGuildMember> {
    this.record('getMember', [userId]);
    const m = this.state.members[userId];
    if (!m) return Promise.reject(discordError(404, 10007, 'Unknown Member', 'GET', `/guilds/x/members/${userId}`));
    return Promise.resolve({
      user: { id: userId, username: `user-${userId.slice(-4)}`, discriminator: '0', global_name: null, avatar: null },
      roles: clone(m.roles),
      joined_at: '2026-01-01T00:00:00.000Z',
      deaf: false,
      mute: false,
      flags: 0,
    } as unknown as APIGuildMember);
  }

  async getRoleMemberCounts(): Promise<Record<string, number>> {
    this.record('getRoleMemberCounts', []);
    return Promise.resolve(clone(this.state.roleMemberCounts));
  }

  async getIntegrations(): Promise<APIGuildIntegration[]> {
    this.record('getIntegrations', []);
    return Promise.resolve(clone(this.state.integrations));
  }

  async getWebhooks(): Promise<APIWebhook[]> {
    this.record('getWebhooks', []);
    return Promise.resolve(clone(this.state.webhooks));
  }

  async getEmojis(): Promise<APIEmoji[]> {
    this.record('getEmojis', []);
    return Promise.resolve(clone((this.state.guild as { emojis?: APIEmoji[] }).emojis ?? []));
  }

  async getStickers(): Promise<APISticker[]> {
    this.record('getStickers', []);
    return Promise.resolve(clone((this.state.guild as { stickers?: APISticker[] }).stickers ?? []));
  }

  async getScheduledEvents(): Promise<APIGuildScheduledEvent[]> {
    this.record('getScheduledEvents', []);
    return Promise.resolve(clone(this.state.scheduledEvents));
  }

  async getAutoModRules(): Promise<APIAutoModerationRule[]> {
    this.record('getAutoModRules', []);
    return Promise.resolve(clone(this.state.autoModRules));
  }

  async getOnboarding(): Promise<APIGuildOnboarding> {
    this.record('getOnboarding', []);
    return Promise.resolve(clone(this.state.onboarding));
  }

  async getWelcomeScreen(): Promise<APIGuildWelcomeScreen> {
    this.record('getWelcomeScreen', []);
    if (!this.state.welcomeScreen) return Promise.reject(discordError(404, 10069, 'Unknown Guild Welcome Screen', 'GET', '/guilds/x/welcome-screen'));
    return Promise.resolve(clone(this.state.welcomeScreen));
  }

  async getPins(channelId: string, max = 250): Promise<APIMessagePin[]> {
    this.record('getPins', [channelId, max]);
    this.requireChannel(channelId);
    const pinned = (this.state.messages[channelId] ?? [])
      .filter((m) => m.pinned)
      .sort((a, b) => (b.pinned_at ?? '').localeCompare(a.pinned_at ?? ''))
      .slice(0, max);
    return Promise.resolve(pinned.map((m) => ({ pinned_at: m.pinned_at ?? m.timestamp, message: this.toApiMessage(m) })));
  }

  async getMessage(channelId: string, messageId: string): Promise<APIMessage> {
    this.record('getMessage', [channelId, messageId]);
    this.requireChannel(channelId);
    const m = (this.state.messages[channelId] ?? []).find((x) => x.id === messageId);
    if (!m) return Promise.reject(discordError(404, 10008, 'Unknown Message', 'GET', `/channels/${channelId}/messages/${messageId}`));
    return Promise.resolve(this.toApiMessage(m));
  }

  async getRecentMessages(channelId: string, limit: number): Promise<APIMessage[]> {
    this.record('getRecentMessages', [channelId, limit]);
    this.requireChannel(channelId);
    const list = (this.state.messages[channelId] ?? []).slice(-limit).reverse();
    return Promise.resolve(list.map((m) => this.toApiMessage(m)));
  }

  // ---------------------------------------------------------------- yazma: kanal

  async createChannel(body: RESTPostAPIGuildChannelJSONBody, reason: string): Promise<APIChannel> {
    this.record('createChannel', [body, reason]);
    assertJson(body);
    const check = new BodyChecker('POST', `/guilds/${this.guildId}/channels`);
    const b = check.object(body, FIELDS.channelCreate);
    check.overwrites(b['permission_overwrites'], 'permission_overwrites');
    const type = typeof b['type'] === 'number' ? b['type'] : ChannelType.GuildText;
    const name = typeof b['name'] === 'string' ? b['name'] : '';
    if (!name.trim()) return Promise.reject(discordError(400, 50035, 'Invalid Form Body', 'POST', '/guilds/x/channels'));
    const parentId = typeof b['parent_id'] === 'string' ? b['parent_id'] : null;
    const parent = parentId ? this.channel(parentId) : undefined;
    if (parentId && (!parent || parent.type !== ChannelType.GuildCategory)) {
      return Promise.reject(discordError(400, 50035, 'Invalid Form Body (parent_id)', 'POST', '/guilds/x/channels'));
    }
    const siblings = this.state.channels.filter((c) => c.parent_id === parentId && c.type === type);
    const rawOverwrites = b['permission_overwrites'] as { id: string | number; type: number; allow?: unknown; deny?: unknown }[] | undefined;
    const overwrites: FakeOverwrite[] = rawOverwrites
      ? rawOverwrites.map((o) => ({ id: String(o.id), type: Number(o.type), allow: bitString(o.allow), deny: bitString(o.deny) }))
      : parent
        ? clone(parent.permission_overwrites)
        : [];
    const num = (key: string): number | undefined => (typeof b[key] === 'number' ? b[key] : undefined);
    const position = num('position');
    const channel: FakeChannel = {
      id: nextId(),
      guild_id: this.guildId,
      type,
      name: normalizeName(name, type),
      position: position ?? (siblings.length ? Math.max(...siblings.map((s) => s.position)) + 1 : 0),
      parent_id: parentId,
      permission_overwrites: overwrites,
      flags: 0,
      last_message_id: null,
      ...(b['topic'] !== undefined ? { topic: (b['topic'] as string | null) ?? null } : {}),
      ...(typeof b['nsfw'] === 'boolean' ? { nsfw: b['nsfw'] } : {}),
      ...(num('rate_limit_per_user') !== undefined ? { rate_limit_per_user: num('rate_limit_per_user') } : {}),
      ...(num('bitrate') !== undefined ? { bitrate: num('bitrate') } : {}),
      ...(num('user_limit') !== undefined ? { user_limit: num('user_limit') } : {}),
    };
    this.state.channels.push(channel);
    return Promise.resolve(this.toApiChannel(channel));
  }

  async modifyChannel(channelId: string, body: RESTPatchAPIChannelJSONBody, reason: string): Promise<APIChannel> {
    this.record('modifyChannel', [channelId, body, reason]);
    assertJson(body);
    const ch = this.requireChannel(channelId, 'PATCH');
    const check = new BodyChecker('PATCH', `/channels/${channelId}`);
    const b = check.object(body, FIELDS.channelPatch);
    check.overwrites(b['permission_overwrites'], 'permission_overwrites');
    if (typeof b['name'] === 'string') ch.name = normalizeName(b['name'], ch.type);
    if (b['topic'] !== undefined) ch.topic = (b['topic'] as string | null) ?? null;
    if (typeof b['nsfw'] === 'boolean') ch.nsfw = b['nsfw'];
    if (typeof b['rate_limit_per_user'] === 'number') ch.rate_limit_per_user = b['rate_limit_per_user'];
    if (typeof b['bitrate'] === 'number') ch.bitrate = b['bitrate'];
    if (typeof b['user_limit'] === 'number') ch.user_limit = b['user_limit'];
    if (typeof b['position'] === 'number') ch.position = b['position'];
    if (b['parent_id'] !== undefined) {
      const pid = (b['parent_id'] as string | null) ?? null;
      if (pid) {
        const parent = this.channel(pid);
        if (!parent || parent.type !== ChannelType.GuildCategory) {
          return Promise.reject(discordError(400, 50035, 'Invalid Form Body (parent_id)', 'PATCH', `/channels/${channelId}`));
        }
      }
      // Taşıma izinleri değiştirmez: eşitleme ancak permission_overwrites açıkça gönderilirse olur.
      ch.parent_id = pid;
    }
    if (Array.isArray(b['permission_overwrites'])) {
      ch.permission_overwrites = (b['permission_overwrites'] as FakeOverwrite[]).map((o) => ({
        id: o.id,
        type: Number(o.type),
        allow: String(o.allow ?? '0'),
        deny: String(o.deny ?? '0'),
      }));
    }
    return Promise.resolve(this.toApiChannel(ch));
  }

  async deleteChannel(channelId: string, reason: string): Promise<APIChannel> {
    this.record('deleteChannel', [channelId, reason]);
    const ch = this.requireChannel(channelId, 'DELETE');
    this.state.channels = this.state.channels.filter((c) => c.id !== channelId);
    for (const c of this.state.channels) if (c.parent_id === channelId) c.parent_id = null;
    delete this.state.messages[channelId];
    return Promise.resolve(this.toApiChannel(ch));
  }

  async setChannelOverwrite(channelId: string, overwriteId: string, body: RESTPutAPIChannelPermissionJSONBody, reason: string): Promise<void> {
    this.record('setChannelOverwrite', [channelId, overwriteId, body, reason]);
    assertJson(body);
    const ch = this.requireChannel(channelId, 'PUT');
    const check = new BodyChecker('PUT', `/channels/${channelId}/permissions/${overwriteId}`);
    check.overwrite(check.object(body, FIELDS.overwritePut), '');
    const entry: FakeOverwrite = { id: overwriteId, type: Number(body.type), allow: String(body.allow ?? '0'), deny: String(body.deny ?? '0') };
    const idx = ch.permission_overwrites.findIndex((o) => o.id === overwriteId);
    if (idx >= 0) ch.permission_overwrites[idx] = entry;
    else ch.permission_overwrites.push(entry);
    return Promise.resolve();
  }

  async deleteChannelOverwrite(channelId: string, overwriteId: string, reason: string): Promise<void> {
    this.record('deleteChannelOverwrite', [channelId, overwriteId, reason]);
    const ch = this.requireChannel(channelId, 'DELETE');
    ch.permission_overwrites = ch.permission_overwrites.filter((o) => o.id !== overwriteId);
    return Promise.resolve();
  }

  /**
   * Discord isteği bütün olarak doğrular: bir öğe geçersizse (bilinmeyen kanal, kategori olmayan
   * parent) hiçbir kanal yer değiştirmez. lock_permissions yalnız parent_id ile birlikte anlamlıdır.
   */
  async setChannelPositions(body: RESTPatchAPIGuildChannelPositionsJSONBody, reason: string): Promise<void> {
    this.record('setChannelPositions', [body, reason]);
    assertJson(body);
    const check = new BodyChecker('PATCH', `/guilds/${this.guildId}/channels`);
    check.objects(body, FIELDS.channelPosition, '');
    const moves = body.map((item, i) => {
      const ch = this.requireChannel(item.id, 'PATCH');
      const parent = item.parent_id ? this.channel(item.parent_id) : undefined;
      if (item.parent_id && (!parent || parent.type !== ChannelType.GuildCategory)) check.fail(`${i}.parent_id`, 'kategori bulunamadı');
      return { item, ch, parent };
    });
    for (const { item, ch, parent } of moves) {
      if (typeof item.position === 'number') ch.position = item.position;
      if (item.parent_id !== undefined) {
        const moved = ch.parent_id !== (item.parent_id ?? null);
        ch.parent_id = item.parent_id ?? null;
        if (item.lock_permissions && parent && (moved || !this.strictLockPermissions)) ch.permission_overwrites = clone(parent.permission_overwrites);
      }
    }
    return Promise.resolve();
  }

  // ---------------------------------------------------------------- yazma: rol

  private assertRoleManageable(role: APIRole, method: string): void {
    if (!this.botIsAbove(role)) {
      throw discordError(403, 50013, 'Missing Permissions', method, `/guilds/x/roles/${role.id}`);
    }
  }

  /**
   * Discord yeni rolü position 1'e koyar ve diğer rolleri kaydırmaz (şablonla kurulan
   * sunucularda rollerin çoğunun position değeri 1 olabilir). Eşitlikte eski (küçük ID) rol üstte sayıldığı için yeni rol @everyone'ın hemen üstünde kalır.
   */
  async createRole(body: RESTPostAPIGuildRoleJSONBody, reason: string): Promise<APIRole> {
    this.record('createRole', [body, reason]);
    assertJson(body);
    const check = new BodyChecker('POST', `/guilds/${this.guildId}/roles`);
    const b = check.object(body, FIELDS.role);
    this.checkRoleBody(check, b);
    const everyone = this.role(this.guildId);
    const colors = b['colors'] as { primary_color?: number } | undefined;
    const primary = colors?.primary_color ?? (typeof b['color'] === 'number' ? b['color'] : 0);
    const role = {
      id: nextId(),
      name: (b['name'] as string | undefined) ?? 'new role',
      color: primary,
      colors: { primary_color: primary, secondary_color: null, tertiary_color: null },
      hoist: b['hoist'] === true,
      icon: null,
      unicode_emoji: (b['unicode_emoji'] as string | undefined) ?? null,
      position: 1,
      permissions: b['permissions'] !== undefined && b['permissions'] !== null ? bitString(b['permissions']) : (everyone?.permissions ?? '0'),
      managed: false,
      mentionable: b['mentionable'] === true,
      flags: 0,
    } as unknown as APIRole;
    this.state.roles.push(role);
    this.state.roleMemberCounts[role.id] = 0;
    return Promise.resolve(clone(role));
  }

  private checkRoleBody(check: BodyChecker, b: Json): void {
    check.bits(b['permissions'], 'permissions');
    if (b['colors'] !== undefined) check.object(b['colors'], FIELDS.roleColors, 'colors');
  }

  async modifyRole(roleId: string, body: RESTPatchAPIGuildRoleJSONBody, reason: string): Promise<APIRole> {
    this.record('modifyRole', [roleId, body, reason]);
    assertJson(body);
    const check = new BodyChecker('PATCH', `/guilds/${this.guildId}/roles/${roleId}`);
    const b = check.object(body, FIELDS.role);
    this.checkRoleBody(check, b);
    const role = this.role(roleId);
    if (!role) return Promise.reject(discordError(404, 10011, 'Unknown Role', 'PATCH', `/guilds/x/roles/${roleId}`));
    this.assertRoleManageable(role, 'PATCH');
    if (typeof b['name'] === 'string') role.name = b['name'];
    const colors = b['colors'] as { primary_color?: number } | undefined;
    if (colors && typeof colors.primary_color === 'number') {
      role.color = colors.primary_color;
      (role as APIRole & { colors: object }).colors = { primary_color: colors.primary_color, secondary_color: null, tertiary_color: null };
    } else if (typeof b['color'] === 'number') {
      role.color = b['color'];
    }
    if (typeof b['hoist'] === 'boolean') role.hoist = b['hoist'];
    if (typeof b['mentionable'] === 'boolean') role.mentionable = b['mentionable'];
    if (b['permissions'] !== undefined && b['permissions'] !== null) {
      const requested = parseBits(bitString(b['permissions']));
      const botRoles = this.state.members[this.state.botUser.id]?.roles ?? [];
      const botPerms = botRoles.reduce((acc, id) => acc | parseBits(this.role(id)?.permissions), 0n);
      if (!has(botPerms, P.Administrator) && (requested & ~botPerms) !== 0n) {
        return Promise.reject(discordError(403, 50013, 'Missing Permissions', 'PATCH', `/guilds/x/roles/${roleId}`));
      }
      role.permissions = requested.toString();
    }
    if (b['unicode_emoji'] !== undefined) role.unicode_emoji = (b['unicode_emoji'] as string | null) ?? null;
    return Promise.resolve(clone(role));
  }

  async setRolePositions(body: RESTPatchAPIGuildRolePositionsJSONBody, reason: string): Promise<APIRole[]> {
    this.record('setRolePositions', [body, reason]);
    assertJson(body);
    new BodyChecker('PATCH', `/guilds/${this.guildId}/roles`).objects(body, FIELDS.rolePosition, '');
    const top = this.botHighestPosition();
    for (const item of body) {
      const role = this.role(item.id);
      if (!role) return Promise.reject(discordError(404, 10011, 'Unknown Role', 'PATCH', '/guilds/x/roles'));
      if (role.position >= top || (item.position ?? 0) >= top) {
        return Promise.reject(discordError(403, 50013, 'Missing Permissions', 'PATCH', '/guilds/x/roles'));
      }
    }
    for (const item of body) {
      const role = this.role(item.id);
      if (role && typeof item.position === 'number') role.position = item.position;
    }
    return Promise.resolve(clone(this.state.roles));
  }

  async deleteRole(roleId: string, reason: string): Promise<void> {
    this.record('deleteRole', [roleId, reason]);
    const role = this.role(roleId);
    if (!role) return Promise.reject(discordError(404, 10011, 'Unknown Role', 'DELETE', `/guilds/x/roles/${roleId}`));
    if (role.managed || role.id === this.guildId) return Promise.reject(discordError(400, 50028, 'Invalid Role', 'DELETE', `/guilds/x/roles/${roleId}`));
    this.assertRoleManageable(role, 'DELETE');
    this.state.roles = this.state.roles.filter((r) => r.id !== roleId);
    for (const m of Object.values(this.state.members)) m.roles = m.roles.filter((id) => id !== roleId);
    for (const ch of this.state.channels) ch.permission_overwrites = ch.permission_overwrites.filter((o) => o.id !== roleId);
    return Promise.resolve();
  }

  // ---------------------------------------------------------------- yazma: mesaj

  async createMessage(channelId: string, body: RESTPostAPIChannelMessageJSONBody): Promise<APIMessage> {
    this.record('createMessage', [channelId, body]);
    assertJson(body);
    this.requireChannel(channelId, 'POST');
    const check = new BodyChecker('POST', `/channels/${channelId}/messages`);
    const b = check.object(body, FIELDS.messageCreate);
    check.embeds(b['embeds']);
    check.allowedMentions(b['allowed_mentions']);
    const content = body.content ?? '';
    if (content.length > 2000) return Promise.reject(discordError(400, 50035, 'Invalid Form Body (content)', 'POST', `/channels/${channelId}/messages`));
    if (!content && !body.embeds?.length) return Promise.reject(discordError(400, 50006, 'Cannot send an empty message', 'POST', `/channels/${channelId}/messages`));
    const msg = this.addMessage(channelId, this.state.botUser.id, content, { bot: true });
    msg.embeds = clone(body.embeds ?? []);
    return Promise.resolve(this.toApiMessage(msg));
  }

  async editMessage(channelId: string, messageId: string, body: RESTPatchAPIChannelMessageJSONBody): Promise<APIMessage> {
    this.record('editMessage', [channelId, messageId, body]);
    assertJson(body);
    this.requireChannel(channelId, 'PATCH');
    const check = new BodyChecker('PATCH', `/channels/${channelId}/messages/${messageId}`);
    const b = check.object(body, FIELDS.messageEdit);
    check.embeds(b['embeds']);
    check.allowedMentions(b['allowed_mentions']);
    if (typeof body.content === 'string' && body.content.length > 2000) {
      return Promise.reject(discordError(400, 50035, 'Invalid Form Body (content)', 'PATCH', `/channels/${channelId}/messages/${messageId}`));
    }
    const m = (this.state.messages[channelId] ?? []).find((x) => x.id === messageId);
    if (!m) return Promise.reject(discordError(404, 10008, 'Unknown Message', 'PATCH', `/channels/${channelId}/messages/${messageId}`));
    if (m.author.id !== this.state.botUser.id) {
      return Promise.reject(discordError(403, 50005, 'Cannot edit a message authored by another user', 'PATCH', `/channels/${channelId}/messages/${messageId}`));
    }
    if (body.content !== undefined && body.content !== null) m.content = body.content;
    if (body.embeds !== undefined && body.embeds !== null) m.embeds = clone(body.embeds);
    m.edited_timestamp = this.now();
    return Promise.resolve(this.toApiMessage(m));
  }

  async deleteMessage(channelId: string, messageId: string, reason: string): Promise<void> {
    this.record('deleteMessage', [channelId, messageId, reason]);
    this.requireChannel(channelId, 'DELETE');
    const list = this.state.messages[channelId] ?? [];
    if (!list.some((m) => m.id === messageId)) {
      return Promise.reject(discordError(404, 10008, 'Unknown Message', 'DELETE', `/channels/${channelId}/messages/${messageId}`));
    }
    this.state.messages[channelId] = list.filter((m) => m.id !== messageId);
    return Promise.resolve();
  }

  async pinMessage(channelId: string, messageId: string, reason: string): Promise<void> {
    this.record('pinMessage', [channelId, messageId, reason]);
    this.requireChannel(channelId, 'PUT');
    const m = (this.state.messages[channelId] ?? []).find((x) => x.id === messageId);
    if (!m) return Promise.reject(discordError(404, 10008, 'Unknown Message', 'PUT', `/channels/${channelId}/messages/pins/${messageId}`));
    m.pinned = true;
    m.pinned_at = this.now();
    return Promise.resolve();
  }

  async unpinMessage(channelId: string, messageId: string, reason: string): Promise<void> {
    this.record('unpinMessage', [channelId, messageId, reason]);
    this.requireChannel(channelId, 'DELETE');
    const m = (this.state.messages[channelId] ?? []).find((x) => x.id === messageId);
    if (!m) return Promise.reject(discordError(404, 10008, 'Unknown Message', 'DELETE', `/channels/${channelId}/messages/pins/${messageId}`));
    m.pinned = false;
    m.pinned_at = null;
    return Promise.resolve();
  }

  // ---------------------------------------------------------------- yazma: webhook

  async createWebhook(channelId: string, body: RESTPostAPIChannelWebhookJSONBody, reason: string): Promise<APIWebhook> {
    this.record('createWebhook', [channelId, body, reason]);
    assertJson(body);
    this.requireChannel(channelId, 'POST');
    new BodyChecker('POST', `/channels/${channelId}/webhooks`).object(body, FIELDS.webhookCreate);
    const hook = {
      id: nextId(),
      type: 1,
      guild_id: this.guildId,
      channel_id: channelId,
      name: body.name,
      avatar: null,
      application_id: this.state.app.id,
      token: 'fake-webhook-token-should-never-be-stored-0123456789abcdef',
    } as APIWebhook & { token: string };
    this.state.webhooks.push(hook);
    return Promise.resolve(clone(hook));
  }

  async modifyWebhook(webhookId: string, body: RESTPatchAPIWebhookJSONBody, reason: string): Promise<APIWebhook> {
    this.record('modifyWebhook', [webhookId, body, reason]);
    assertJson(body);
    new BodyChecker('PATCH', `/webhooks/${webhookId}`).object(body, FIELDS.webhookPatch);
    const hook = this.state.webhooks.find((w) => w.id === webhookId);
    if (!hook) return Promise.reject(discordError(404, 10015, 'Unknown Webhook', 'PATCH', `/webhooks/${webhookId}`));
    if (body.name) hook.name = body.name;
    if (body.channel_id) {
      this.requireChannel(body.channel_id, 'PATCH');
      hook.channel_id = body.channel_id;
    }
    return Promise.resolve(clone(hook));
  }

  async deleteWebhook(webhookId: string, reason: string): Promise<void> {
    this.record('deleteWebhook', [webhookId, reason]);
    if (!this.state.webhooks.some((w) => w.id === webhookId)) {
      return Promise.reject(discordError(404, 10015, 'Unknown Webhook', 'DELETE', `/webhooks/${webhookId}`));
    }
    this.state.webhooks = this.state.webhooks.filter((w) => w.id !== webhookId);
    return Promise.resolve();
  }

  // ---------------------------------------------------------------- yazma: sunucu

  async modifyGuild(body: RESTPatchAPIGuildJSONBody, reason: string): Promise<APIGuild> {
    this.record('modifyGuild', [body, reason]);
    assertJson(body);
    const { features, ...rest } = clone(new BodyChecker('PATCH', `/guilds/${this.guildId}`).object(body, FIELDS.guildPatch));
    Object.assign(this.state.guild, Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)));
    if (Array.isArray(features)) {
      // Discord yalnız değiştirilebilir özellikleri açar/kapatır; listede olsun olmasın diğerlerine dokunmaz.
      const requested = features as unknown[];
      const kept = this.state.guild.features.filter((f) => !MUTABLE_FEATURES.includes(f));
      this.state.guild.features = [...kept, ...MUTABLE_FEATURES.filter((f) => requested.includes(f))] as APIGuild['features'];
    }
    return Promise.resolve(clone({ ...this.state.guild, roles: this.state.roles }));
  }

  async modifyOnboarding(body: RESTPutAPIGuildOnboardingJSONBody, reason: string): Promise<APIGuildOnboarding> {
    this.record('modifyOnboarding', [body, reason]);
    assertJson(body);
    const check = new BodyChecker('PUT', `/guilds/${this.guildId}/onboarding`);
    const b = check.object(body, FIELDS.onboarding);
    const next: APIGuildOnboarding = clone(this.state.onboarding);
    if (b['enabled'] !== undefined) next.enabled = b['enabled'] === true;
    if (b['mode'] !== undefined) next.mode = b['mode'] as APIGuildOnboarding['mode'];
    if (b['default_channel_ids'] !== undefined) next.default_channel_ids = [...(check.list(b['default_channel_ids'], 'default_channel_ids') as string[])];
    if (b['prompts'] !== undefined) next.prompts = this.onboardingPrompts(check, b['prompts']);
    this.state.onboarding = next;
    return Promise.resolve(clone(next));
  }

  /**
   * Discord soru kimliğini yeni sorularda da ister ama kullanmaz: mevcut bir soruya ait olmayan kimliğin
   * yerine yenisini verir (seçeneklerde de). Aynı kimlik iki kez gelirse istek reddedilir. GET yanıtında
   * emoji, yazarken kullanılan emoji_id / emoji_name alanları değil emoji nesnesi olarak döner.
   */
  private onboardingPrompts(check: BodyChecker, value: unknown): APIGuildOnboarding['prompts'] {
    const known = new Set(this.state.onboarding.prompts.flatMap((p) => [p.id, ...p.options.map((o) => o.id)]));
    const seen = new Set<string>();
    const identity = (raw: unknown, where: string, required: boolean): string | null => {
      if (raw === undefined || raw === null) {
        if (required) check.fail(where, 'kimlik zorunlu (yeni sorularda da)');
        return null;
      }
      if (typeof raw !== 'string' || !SNOWFLAKE.test(raw)) check.fail(where, 'geçersiz kimlik');
      if (seen.has(raw)) check.fail(where, 'aynı kimlik istekte iki kez kullanılamaz');
      seen.add(raw);
      return raw;
    };
    const text = (raw: unknown, where: string): string => {
      if (typeof raw !== 'string' || !raw) check.fail(where, 'başlık zorunlu');
      return raw;
    };
    return check.objects(value, FIELDS.onboardingPrompt, 'prompts').map((p, i) => {
      const id = identity(p['id'], `prompts.${i}.id`, true);
      const title = text(p['title'], `prompts.${i}.title`);
      const options = check.objects(p['options'], FIELDS.onboardingOption, `prompts.${i}.options`).map((o, j) => {
        const optionId = identity(o['id'], `prompts.${i}.options.${j}.id`, false);
        return {
          id: optionId && known.has(optionId) ? optionId : nextId(),
          title: text(o['title'], `prompts.${i}.options.${j}.title`),
          description: (o['description'] as string | null | undefined) ?? null,
          role_ids: [...((o['role_ids'] as string[] | undefined) ?? [])],
          channel_ids: [...((o['channel_ids'] as string[] | undefined) ?? [])],
          emoji: {
            id: (o['emoji_id'] as string | null | undefined) ?? null,
            name: (o['emoji_name'] as string | null | undefined) ?? null,
            ...(o['emoji_animated'] === true ? { animated: true } : {}),
          },
        };
      });
      if (options.length === 0) check.fail(`prompts.${i}.options`, 'en az bir seçenek gerekli');
      return {
        id: id && known.has(id) ? id : nextId(),
        title,
        options,
        single_select: p['single_select'] === true,
        required: p['required'] === true,
        in_onboarding: p['in_onboarding'] !== false,
        type: (p['type'] as APIGuildOnboarding['prompts'][number]['type'] | undefined) ?? GuildOnboardingPromptType.MultipleChoice,
      };
    });
  }

  async modifyWelcomeScreen(body: RESTPatchAPIGuildWelcomeScreenJSONBody, reason: string): Promise<APIGuildWelcomeScreen> {
    this.record('modifyWelcomeScreen', [body, reason]);
    assertJson(body);
    const check = new BodyChecker('PATCH', `/guilds/${this.guildId}/welcome-screen`);
    const b = check.object(body, FIELDS.welcomeScreen);
    const raw = b['welcome_channels'];
    const channels = raw === undefined ? null : raw === null ? [] : check.objects(raw, FIELDS.welcomeChannel, 'welcome_channels');
    for (const [i, c] of (channels ?? []).entries()) {
      if (typeof c['channel_id'] !== 'string' || !this.channel(c['channel_id'])) check.fail(`welcome_channels.${i}.channel_id`, 'kanal bulunamadı');
    }
    const current = this.state.welcomeScreen ?? { description: null, welcome_channels: [] };
    this.state.welcomeScreen = {
      description: b['description'] !== undefined ? ((b['description'] as string | null) ?? null) : current.description,
      welcome_channels: channels
        ? channels.map((c) => ({
            channel_id: c['channel_id'] as string,
            description: c['description'] as string,
            emoji_id: (c['emoji_id'] as string | null | undefined) ?? null,
            emoji_name: (c['emoji_name'] as string | null | undefined) ?? null,
          }))
        : current.welcome_channels,
    };
    // Açık/kapalı bilgisi karşılama ekranında değil, sunucu özelliklerinde (WELCOME_SCREEN_ENABLED) durur.
    if (typeof b['enabled'] === 'boolean') {
      const others = this.state.guild.features.filter((f) => f !== GuildFeature.WelcomeScreenEnabled);
      this.state.guild.features = b['enabled'] ? [...others, GuildFeature.WelcomeScreenEnabled] : others;
    }
    return Promise.resolve(clone(this.state.welcomeScreen));
  }
}

/** Botun sunucudaki temel yetkisi: Administrator ise tüm bitler. */
export function botIsAdmin(state: FakeState): boolean {
  const roles = state.members[state.botUser.id]?.roles ?? [];
  const perms = roles.reduce((acc, id) => acc | parseBits(state.roles.find((r) => r.id === id)?.permissions), 0n);
  return has(perms, P.Administrator) || perms === ALL_PERMISSIONS;
}
