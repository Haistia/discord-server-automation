import type { APIEmbed } from 'discord.js';
import { normalizeChannelName, PLAN_CHANNEL_TYPES } from '../discord/channelTypes.ts';
import { namesToBits } from '../discord/permissions.ts';
import { sha256, stableStringify } from '../util/fs.ts';
import { isRef, refNameOf, type EmbedSpecT, type Operation } from './schema.ts';

/**
 * Bir plan işleminin HEDEF durumu, snapshot alan adlarıyla (camelCase).
 * Tek doğruluk kaynağı: planlayıcı (noop / mevcut-hedef farkı), yürütücü (istek gövdesi)
 * ve doğrulama (sonuç kontrolü) aynı fonksiyonları kullanır.
 */

type Op<K extends Operation['op']> = Extract<Operation, { op: K }>;

export interface ResolveCtx {
  /** ref adı -> gerçek ID (yürütme sırasında doldurulur; planlamada boş olabilir). */
  refs: Record<string, string>;
  everyoneRoleId: string;
  /** contentFile yolu -> metin */
  contents: Record<string, string>;
}

export class UnresolvedRefError extends Error {
  override name = 'UnresolvedRefError';
}

/** "$ref:x" ise refs'ten çözer; çözülemezse null. Gerçek ID olduğu gibi döner. */
export function resolveId(ctx: ResolveCtx, value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (!isRef(value)) return value;
  return ctx.refs[refNameOf(value)] ?? null;
}

/** resolveId gibi, ama çözülemeyen ref'te hata fırlatır (yürütme anında kullanılır). */
export function requireId(ctx: ResolveCtx, value: string): string {
  const id = resolveId(ctx, value);
  if (!id) throw new UnresolvedRefError(`Referans çözülemedi: ${value} (önceki oluşturma adımı başarısız olmuş olabilir)`);
  return id;
}

/** Overwrite hedefi: '@everyone' -> sunucu ID'si. */
export function resolveTarget(ctx: ResolveCtx, target: string): string | null {
  return target === '@everyone' ? ctx.everyoneRoleId : resolveId(ctx, target);
}

export function permissionBits(names: readonly string[] | undefined): string {
  return namesToBits(names ?? []).toString();
}

export function colorInt(color: string | number): number {
  return typeof color === 'number' ? color : Number.parseInt(color.slice(1), 16);
}

export function colorHex(color: string | number): string {
  return `#${colorInt(color).toString(16).padStart(6, '0')}`;
}

// ------------------------------------------------------------------ kanal

export interface DesiredOverwrite {
  id: string;
  type: 'role' | 'member';
  allow: string;
  deny: string;
}

export interface DesiredChannelCreate {
  name: string;
  type: number;
  parentId: string | null;
  topic: string | null;
  nsfw: boolean;
  rateLimitPerUser: number | null;
  bitrate: number | null;
  userLimit: number | null;
  position: number | null;
  /** 'sync': kategori izinlerini kopyala. null: belirtilmedi (Discord kategoriyle eşitler). */
  overwrites: DesiredOverwrite[] | 'sync' | null;
}

export function desiredChannelCreate(op: Op<'channel.create'>, ctx: ResolveCtx): DesiredChannelCreate {
  const type = PLAN_CHANNEL_TYPES[op.type];
  let overwrites: DesiredChannelCreate['overwrites'] = null;
  if (op.syncWithCategory) overwrites = 'sync';
  else if (op.permissionOverwrites) {
    overwrites = op.permissionOverwrites.map((o) => ({
      id: resolveTarget(ctx, o.target) ?? o.target,
      type: o.type,
      allow: permissionBits(o.allow),
      deny: permissionBits(o.deny),
    }));
  }
  return {
    name: normalizeChannelName(op.name, type),
    type,
    parentId: resolveId(ctx, op.parentId ?? null) ?? (op.parentId ?? null),
    topic: op.topic ?? null,
    nsfw: op.nsfw ?? false,
    rateLimitPerUser: op.rateLimitPerUser ?? null,
    bitrate: op.bitrate ?? null,
    userLimit: op.userLimit ?? null,
    position: op.position ?? null,
    overwrites,
  };
}

export interface DesiredChannelFields {
  name?: string;
  topic?: string | null;
  nsfw?: boolean;
  rateLimitPerUser?: number;
  bitrate?: number;
  userLimit?: number;
  parentId?: string | null;
  position?: number;
}

/** channel.update'in hedef alanları. Ad, kanal türüne göre Discord gibi normalize edilir. */
export function desiredChannelFields(op: Op<'channel.update'>, ctx: ResolveCtx, channelType: number): DesiredChannelFields {
  const s = op.set;
  const out: DesiredChannelFields = {};
  if (s.name !== undefined) out.name = normalizeChannelName(s.name, channelType);
  if (s.topic !== undefined) out.topic = s.topic;
  if (s.nsfw !== undefined) out.nsfw = s.nsfw;
  if (s.rateLimitPerUser !== undefined) out.rateLimitPerUser = s.rateLimitPerUser;
  if (s.bitrate !== undefined) out.bitrate = s.bitrate;
  if (s.userLimit !== undefined) out.userLimit = s.userLimit;
  if (s.parentId !== undefined) out.parentId = resolveId(ctx, s.parentId) ?? s.parentId;
  if (s.position !== undefined) out.position = s.position;
  return out;
}

export function desiredOverwrite(op: Op<'overwrite.set'>, ctx: ResolveCtx): DesiredOverwrite {
  return {
    id: resolveTarget(ctx, op.target) ?? op.target,
    type: op.type,
    allow: permissionBits(op.allow),
    deny: permissionBits(op.deny),
  };
}

// ------------------------------------------------------------------ rol

export interface DesiredRoleFields {
  name?: string;
  colorHex?: string;
  hoist?: boolean;
  mentionable?: boolean;
  permissions?: string;
  unicodeEmoji?: string | null;
}

export function desiredRoleFields(op: Op<'role.create'> | Op<'role.update'>): DesiredRoleFields {
  const s = op.op === 'role.create' ? op : op.set;
  const out: DesiredRoleFields = {};
  if (s.name !== undefined) out.name = s.name;
  if (s.color !== undefined) out.colorHex = colorHex(s.color);
  if (s.hoist !== undefined) out.hoist = s.hoist;
  if (s.mentionable !== undefined) out.mentionable = s.mentionable;
  if (s.permissions !== undefined) out.permissions = permissionBits(s.permissions);
  if (s.unicodeEmoji !== undefined) out.unicodeEmoji = s.unicodeEmoji;
  return out;
}

// ------------------------------------------------------------------ sunucu

export interface DesiredGuildFields {
  name?: string;
  description?: string | null;
  systemChannelId?: string | null;
  systemChannelFlags?: number;
  rulesChannelId?: string | null;
  publicUpdatesChannelId?: string | null;
  safetyAlertsChannelId?: string | null;
  afkChannelId?: string | null;
  afkTimeout?: number;
  verificationLevel?: number;
  explicitContentFilter?: number;
  defaultMessageNotifications?: number;
  preferredLocale?: string;
  features?: string[];
}

export function desiredGuildFields(op: Op<'guild.update'>, ctx: ResolveCtx): DesiredGuildFields {
  const s = op.set;
  const out: DesiredGuildFields = {};
  const ch = (v: string | null | undefined): string | null => (v === null ? null : (resolveId(ctx, v ?? null) ?? v ?? null));
  if (s.name !== undefined) out.name = s.name;
  if (s.description !== undefined) out.description = s.description;
  if (s.systemChannelId !== undefined) out.systemChannelId = ch(s.systemChannelId);
  if (s.systemChannelFlags !== undefined) out.systemChannelFlags = s.systemChannelFlags;
  if (s.rulesChannelId !== undefined) out.rulesChannelId = ch(s.rulesChannelId);
  if (s.publicUpdatesChannelId !== undefined) out.publicUpdatesChannelId = ch(s.publicUpdatesChannelId);
  if (s.safetyAlertsChannelId !== undefined) out.safetyAlertsChannelId = ch(s.safetyAlertsChannelId);
  if (s.afkChannelId !== undefined) out.afkChannelId = ch(s.afkChannelId);
  if (s.afkTimeout !== undefined) out.afkTimeout = s.afkTimeout;
  if (s.verificationLevel !== undefined) out.verificationLevel = s.verificationLevel;
  if (s.explicitContentFilter !== undefined) out.explicitContentFilter = s.explicitContentFilter;
  if (s.defaultMessageNotifications !== undefined) out.defaultMessageNotifications = s.defaultMessageNotifications;
  if (s.preferredLocale !== undefined) out.preferredLocale = s.preferredLocale;
  if (s.features !== undefined) out.features = [...s.features].sort();
  return out;
}

// ------------------------------------------------------------------ mesaj

export interface MessageBody {
  content?: string;
  embeds?: APIEmbed[];
}

function embedOf(spec: EmbedSpecT, contents: Record<string, string>): APIEmbed {
  const description = spec.descriptionFile ? contents[spec.descriptionFile] : spec.description;
  const embed: APIEmbed = {};
  if (spec.title !== undefined) embed.title = spec.title;
  if (description !== undefined) embed.description = description.trimEnd();
  if (spec.url !== undefined) embed.url = spec.url;
  if (spec.color !== undefined) embed.color = colorInt(spec.color);
  if (spec.fields) embed.fields = spec.fields.map((f) => ({ name: f.name, value: f.value, ...(f.inline !== undefined ? { inline: f.inline } : {}) }));
  if (spec.footer) embed.footer = { text: spec.footer.text };
  return embed;
}

/** message.send / message.edit için gönderilecek içerik. contentFile metni sondaki boşluklar kırpılarak kullanılır. */
export function messageBody(op: Op<'message.send'> | Op<'message.edit'>, contents: Record<string, string>): MessageBody {
  const body: MessageBody = {};
  const text = op.contentFile ? contents[op.contentFile] : op.content;
  if (text !== undefined) body.content = text.trimEnd();
  if (op.embeds) body.embeds = op.embeds.map((e) => embedOf(e, contents));
  return body;
}

/**
 * Karşılaştırılabilir mesaj özeti: hem bizim gövdemize hem Discord'un döndürdüğü mesaja uygulanır.
 * Discord'un eklediği alanlar (type, thumbnail boyutu vb.) yok sayılır.
 */
export function normalizeMessage(input: { content?: string | null; embeds?: readonly unknown[] | null }): {
  content: string;
  embeds: { title: string | null; description: string | null; url: string | null; color: number | null; fields: { name: string; value: string; inline: boolean }[]; footer: string | null }[];
} {
  const embeds = (input.embeds ?? []).map((raw) => {
    const e = raw as Partial<APIEmbed>;
    return {
      title: e.title ?? null,
      description: e.description ?? null,
      url: e.url ?? null,
      color: e.color ?? null,
      fields: (e.fields ?? []).map((f) => ({ name: f.name, value: f.value, inline: f.inline === true })),
      footer: e.footer?.text ?? null,
    };
  });
  return { content: input.content ?? '', embeds };
}

export function messageContentHash(input: { content?: string | null; embeds?: readonly unknown[] | null }): string {
  return sha256(stableStringify(normalizeMessage(input)));
}

/** Discord sınırları: içerik 2000, embed açıklaması 4096, mesaj başına embed toplamı 6000 karakter. */
export function messageLimitProblems(body: MessageBody): string[] {
  const problems: string[] = [];
  if (body.content !== undefined && body.content.length > 2000) problems.push(`mesaj içeriği ${body.content.length} karakter (sınır 2000)`);
  let total = 0;
  for (const [i, e] of (body.embeds ?? []).entries()) {
    const d = e.description?.length ?? 0;
    if (d > 4096) problems.push(`embed ${i + 1} açıklaması ${d} karakter (sınır 4096)`);
    total += (e.title?.length ?? 0) + d + (e.footer?.text.length ?? 0) + (e.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0);
  }
  if (total > 6000) problems.push(`embed metin toplamı ${total} karakter (sınır 6000)`);
  if (!body.content && !(body.embeds?.length)) problems.push('mesaj boş olamaz');
  return problems;
}
