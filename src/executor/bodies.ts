import { AllowedMentionsTypes, GuildOnboardingPromptType, OverwriteType } from 'discord.js';
import type {
  APIAllowedMentions,
  APIGuildOnboarding,
  APIGuildOnboardingPrompt,
  APIPartialEmoji,
  APIRole,
  GuildFeature,
  Locale,
  RESTAPIChannelPatchOverwrite,
  RESTAPIGuildCreateOverwrite,
  RESTAPIGuildOnboardingPrompt,
  RESTAPIGuildOnboardingPromptOption,
  RESTPatchAPIChannelJSONBody,
  RESTPatchAPIGuildJSONBody,
  RESTPatchAPIGuildRoleJSONBody,
  RESTPatchAPIGuildWelcomeScreenJSONBody,
  RESTPostAPIChannelMessageJSONBody,
  RESTPostAPIGuildChannelJSONBody,
  RESTPostAPIGuildRoleJSONBody,
  RESTPutAPIChannelPermissionJSONBody,
  RESTPutAPIGuildOnboardingJSONBody,
} from 'discord.js';
import type { OverwriteLike } from '../discord/permissions.ts';
import {
  colorInt,
  messageBody,
  requireId,
  type DesiredChannelCreate,
  type DesiredChannelFields,
  type DesiredGuildFields,
  type DesiredOverwrite,
  type DesiredRoleFields,
  type ResolveCtx,
} from '../planner/desired.ts';
import type { Operation } from '../planner/schema.ts';

/**
 * Discord istek gövdeleri (snake_case). Değerler her zaman planner/desired.ts fonksiyonlarından
 * gelir; burada yalnız Discord'un alan adlarına çevrilir. Belirtilmeyen alan gönderilmez.
 */

type Op<K extends Operation['op']> = Extract<Operation, { op: K }>;

/** Plan dilindeki hedef türü: Discord'da 0 rol, 1 üye. */
export function overwriteTypeOf(type: 'role' | 'member'): OverwriteType {
  return type === 'member' ? OverwriteType.Member : OverwriteType.Role;
}

function overwriteEntry(o: DesiredOverwrite): RESTAPIGuildCreateOverwrite {
  return { id: o.id, type: overwriteTypeOf(o.type), allow: o.allow, deny: o.deny };
}

/**
 * Kanal oluşturma. İzin listesi 'sync' ya da belirtilmemişse permission_overwrites hiç gönderilmez;
 * Discord bu durumda kanalı kategorinin izinleriyle eşitler.
 */
export function channelCreateBody(d: DesiredChannelCreate): RESTPostAPIGuildChannelJSONBody {
  const body: Record<string, unknown> = { name: d.name, type: d.type };
  if (d.parentId !== null) body['parent_id'] = d.parentId;
  if (d.topic !== null) body['topic'] = d.topic;
  if (d.nsfw) body['nsfw'] = true;
  if (d.rateLimitPerUser !== null) body['rate_limit_per_user'] = d.rateLimitPerUser;
  if (d.bitrate !== null) body['bitrate'] = d.bitrate;
  if (d.userLimit !== null) body['user_limit'] = d.userLimit;
  if (d.position !== null) body['position'] = d.position;
  if (Array.isArray(d.overwrites)) body['permission_overwrites'] = d.overwrites.map(overwriteEntry);
  return body as unknown as RESTPostAPIGuildChannelJSONBody;
}

/** PATCH /channels/{id} izin satırları: tür 0 (rol) ya da 1 (üye), bitler ondalık string. */
export function patchOverwrites(list: readonly OverwriteLike[]): RESTAPIChannelPatchOverwrite[] {
  return list.map((o) => ({ id: o.id, type: o.type === OverwriteType.Member ? OverwriteType.Member : OverwriteType.Role, allow: o.allow, deny: o.deny }));
}

/**
 * Kanal düzenleme (PATCH /channels/{id}). Bu uç noktada lock_permissions alanı yoktur (yalnız kanal
 * sıralama uç noktasında, kanal başka kategoriye taşınırken çalışır); Discord onu yok sayar. Bu yüzden
 * izin eşitlemede `syncOverwrites` (hedef kategorinin izinleri) permission_overwrites olarak açıkça
 * gönderilir: sonuç Discord'un belgelenmiş alanıyla kesinleşir.
 */
export function channelPatchBody(d: DesiredChannelFields, syncOverwrites: readonly OverwriteLike[] | null): RESTPatchAPIChannelJSONBody {
  const body: RESTPatchAPIChannelJSONBody = {};
  if (d.name !== undefined) body.name = d.name;
  if (d.topic !== undefined) body.topic = d.topic;
  if (d.nsfw !== undefined) body.nsfw = d.nsfw;
  if (d.rateLimitPerUser !== undefined) body.rate_limit_per_user = d.rateLimitPerUser;
  if (d.bitrate !== undefined) body.bitrate = d.bitrate;
  if (d.userLimit !== undefined) body.user_limit = d.userLimit;
  if (d.parentId !== undefined) body.parent_id = d.parentId;
  if (d.position !== undefined) body.position = d.position;
  if (syncOverwrites) body.permission_overwrites = patchOverwrites(syncOverwrites);
  return body;
}

export function overwriteBody(d: DesiredOverwrite): RESTPutAPIChannelPermissionJSONBody {
  return { type: overwriteTypeOf(d.type), allow: d.allow, deny: d.deny };
}

/**
 * Rol oluşturma. Yetki belirtilmemişse '0' açıkça gönderilir: aksi halde Discord yeni role
 * @everyone yetkilerini kopyalar.
 */
export function roleCreateBody(d: DesiredRoleFields): RESTPostAPIGuildRoleJSONBody {
  const body: RESTPostAPIGuildRoleJSONBody = { permissions: d.permissions ?? '0' };
  if (d.name !== undefined) body.name = d.name;
  if (d.colorHex !== undefined) body.colors = { primary_color: colorInt(d.colorHex), secondary_color: null, tertiary_color: null };
  if (d.hoist !== undefined) body.hoist = d.hoist;
  if (d.mentionable !== undefined) body.mentionable = d.mentionable;
  if (d.unicodeEmoji !== undefined) body.unicode_emoji = d.unicodeEmoji;
  return body;
}

/** Rol düzenleme. Renk colors.primary_color ile gönderilir; ikinci ve üçüncü renk korunur. */
export function rolePatchBody(d: DesiredRoleFields, current: APIRole): RESTPatchAPIGuildRoleJSONBody {
  const body: RESTPatchAPIGuildRoleJSONBody = {};
  if (d.name !== undefined) body.name = d.name;
  if (d.colorHex !== undefined) {
    body.colors = {
      primary_color: colorInt(d.colorHex),
      secondary_color: current.colors?.secondary_color ?? null,
      tertiary_color: current.colors?.tertiary_color ?? null,
    };
  }
  if (d.hoist !== undefined) body.hoist = d.hoist;
  if (d.mentionable !== undefined) body.mentionable = d.mentionable;
  if (d.permissions !== undefined) body.permissions = d.permissions;
  if (d.unicodeEmoji !== undefined) body.unicode_emoji = d.unicodeEmoji;
  return body;
}

/** Mesaj gönderme. Varsayılan: hiçbir bahsetme ping atmaz; everyone yalnız planda açıkça izinliyse. */
export function messageCreateBody(op: Op<'message.send'>, contents: Record<string, string>): RESTPostAPIChannelMessageJSONBody {
  const m = op.allowMentions;
  const allowed: APIAllowedMentions = { parse: m?.everyone ? [AllowedMentionsTypes.Everyone] : [] };
  if (m?.roles?.length) allowed.roles = m.roles;
  if (m?.users?.length) allowed.users = m.users;
  return { ...messageBody(op, contents), allowed_mentions: allowed };
}

export function guildPatchBody(d: DesiredGuildFields): RESTPatchAPIGuildJSONBody {
  const body: RESTPatchAPIGuildJSONBody = {};
  if (d.name !== undefined) body.name = d.name;
  if (d.description !== undefined) body.description = d.description;
  if (d.systemChannelId !== undefined) body.system_channel_id = d.systemChannelId;
  if (d.systemChannelFlags !== undefined) body.system_channel_flags = d.systemChannelFlags;
  if (d.rulesChannelId !== undefined) body.rules_channel_id = d.rulesChannelId;
  if (d.publicUpdatesChannelId !== undefined) body.public_updates_channel_id = d.publicUpdatesChannelId;
  if (d.safetyAlertsChannelId !== undefined) body.safety_alerts_channel_id = d.safetyAlertsChannelId;
  if (d.afkChannelId !== undefined) body.afk_channel_id = d.afkChannelId;
  if (d.afkTimeout !== undefined) body.afk_timeout = d.afkTimeout as NonNullable<RESTPatchAPIGuildJSONBody['afk_timeout']>;
  if (d.verificationLevel !== undefined) body.verification_level = d.verificationLevel;
  if (d.explicitContentFilter !== undefined) body.explicit_content_filter = d.explicitContentFilter;
  if (d.defaultMessageNotifications !== undefined) body.default_message_notifications = d.defaultMessageNotifications;
  if (d.preferredLocale !== undefined) body.preferred_locale = d.preferredLocale as Locale;
  if (d.features !== undefined) body.features = d.features as GuildFeature[];
  return body;
}

// ------------------------------------------------------------------ onboarding

type PlanPrompt = NonNullable<Op<'onboarding.set'>['prompts']>[number];

const sameTitle = (a: string, b: string): boolean => a.trim().toLocaleLowerCase('tr') === b.trim().toLocaleLowerCase('tr');

function emojiFields(e: APIPartialEmoji | null | undefined): Pick<RESTAPIGuildOnboardingPromptOption, 'emoji_id' | 'emoji_name' | 'emoji_animated'> {
  if (!e) return {};
  return {
    ...(e.id ? { emoji_id: e.id } : {}),
    ...(e.name ? { emoji_name: e.name } : {}),
    ...(e.animated ? { emoji_animated: true } : {}),
  };
}

/** Mevcut soruyu kimlikleri ve emojisiyle aynen geri gönderir (plan soruları değiştirmiyorsa). */
function promptFromApi(p: APIGuildOnboardingPrompt): RESTAPIGuildOnboardingPrompt {
  return {
    id: p.id,
    title: p.title,
    type: p.type,
    single_select: p.single_select,
    required: p.required,
    in_onboarding: p.in_onboarding,
    options: p.options.map((o) => ({
      id: o.id,
      title: o.title,
      description: o.description,
      role_ids: o.role_ids,
      channel_ids: o.channel_ids,
      ...emojiFields(o.emoji),
    })),
  };
}

/**
 * Plandaki soru. Aynı başlıklı mevcut soru ve seçeneklerin kimlikleri korunur (üyelerin
 * önceki seçimleri kopmasın diye); yeni sorulara Discord'un istediği geçici kimlik verilir.
 * Bir kimlik istekte yalnız bir kez kullanılır: aynı başlık planda iki kez geçerse ikincisi yeni
 * soru (ya da seçenek) sayılır, yoksa Discord aynı kimliği taşıyan isteği reddeder.
 */
function promptFromPlan(
  p: PlanPrompt,
  existing: readonly APIGuildOnboardingPrompt[],
  ctx: ResolveCtx,
  newId: () => string,
  used: Set<string>,
): RESTAPIGuildOnboardingPrompt {
  const match = existing.find((e) => !used.has(e.id) && sameTitle(e.title, p.title));
  if (match) used.add(match.id);
  return {
    id: match?.id ?? newId(),
    title: p.title,
    type: p.type === 'dropdown' ? GuildOnboardingPromptType.Dropdown : GuildOnboardingPromptType.MultipleChoice,
    single_select: p.singleSelect,
    required: p.required,
    in_onboarding: p.inOnboarding,
    options: p.options.map((o) => {
      const option: RESTAPIGuildOnboardingPromptOption = {
        title: o.title,
        description: o.description ?? null,
        role_ids: o.roleIds.map((id) => requireId(ctx, id)),
        channel_ids: o.channelIds.map((id) => requireId(ctx, id)),
      };
      const prev = match?.options.find((x) => !used.has(x.id) && sameTitle(x.title, o.title));
      if (prev) {
        option.id = prev.id;
        used.add(prev.id);
      }
      if (o.emojiName) option.emoji_name = o.emojiName;
      return option;
    }),
  };
}

/** Onboarding PUT gövdesi: planda belirtilmeyen alanlar mevcut yapılandırmadan alınır. */
export function onboardingBody(
  op: Op<'onboarding.set'>,
  ctx: ResolveCtx,
  before: APIGuildOnboarding,
  newId: () => string,
): RESTPutAPIGuildOnboardingJSONBody {
  const used = new Set<string>();
  return {
    prompts: op.prompts ? op.prompts.map((p) => promptFromPlan(p, before.prompts, ctx, newId, used)) : before.prompts.map(promptFromApi),
    default_channel_ids: op.defaultChannelIds ? op.defaultChannelIds.map((id) => requireId(ctx, id)) : before.default_channel_ids,
    enabled: op.enabled ?? before.enabled,
    mode: op.mode ?? before.mode,
  };
}

let snowflakeSeq = 0n;

/** Discord yeni onboarding sorularında da kimlik ister (kullanılmaz); zamana dayalı geçici kimlik. */
export function makeSnowflake(date: Date): string {
  snowflakeSeq = (snowflakeSeq + 1n) % 4096n;
  return (((BigInt(date.getTime()) - 1_420_070_400_000n) << 22n) | snowflakeSeq).toString();
}

export function welcomeScreenBody(op: Op<'welcome-screen.set'>, ctx: ResolveCtx): RESTPatchAPIGuildWelcomeScreenJSONBody {
  const body: RESTPatchAPIGuildWelcomeScreenJSONBody = {};
  if (op.enabled !== undefined) body.enabled = op.enabled;
  if (op.description !== undefined) body.description = op.description;
  if (op.welcomeChannels) {
    body.welcome_channels = op.welcomeChannels.map((w) => ({
      channel_id: requireId(ctx, w.channelId),
      description: w.description,
      emoji_id: w.emojiId ?? null,
      emoji_name: w.emojiName ?? null,
    }));
  }
  return body;
}
