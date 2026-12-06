import { z } from 'zod';
import { isKnownPermission } from '../discord/permissions.ts';

/**
 * Plan dosyası şeması (data/plans/*.json). Bilinmeyen alanlar reddedilir (strictObject),
 * böylece yazım hatası sessizce yok sayılmaz.
 *
 * Referanslar: yeni oluşturulan bir nesneye aynı planda başvurmak için
 *   { "op": "channel.create", "ref": "pvp-kategori", ... }  ve sonra  "parentId": "$ref:pvp-kategori"
 */

export const snowflake = z.string().regex(/^\d{17,20}$/, 'Discord ID 17-20 haneli sayı olmalı');
export const refName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,40}$/, 'ref adı küçük harf, rakam, - ve _ içermeli');
export const refUse = z.string().regex(/^\$ref:[a-z0-9][a-z0-9_-]{0,40}$/, 'referans biçimi $ref:ad olmalı');
export const idOrRef = z.union([snowflake, refUse]);
export const overwriteTarget = z.union([snowflake, refUse, z.literal('@everyone')]);

const permissionName = z
  .string()
  .refine((v) => isKnownPermission(v), 'Bilinmeyen yetki adı (discord.js PermissionFlagsBits adı olmalı, ör. ViewChannel)');
const permissionList = z.array(permissionName).max(64);

const color = z.union([
  z.string().regex(/^#[0-9a-fA-F]{6}$/, 'renk #RRGGBB biçiminde olmalı'),
  z.number().int().min(0).max(0xffffff),
]);

const note = z.string().max(500).optional();
const contentFile = z
  .string()
  .regex(/^[A-Za-z0-9._/-]+\.(md|txt)$/, 'contentFile data/content altında .md ya da .txt dosyası olmalı')
  .refine((p) => !p.split('/').includes('..') && !p.startsWith('/'), 'contentFile data/content dışına çıkamaz');

export const ChannelTypeName = z.enum(['text', 'voice', 'category', 'announcement', 'forum', 'stage', 'media']);

const OverwriteSpec = z.strictObject({
  target: overwriteTarget,
  type: z.enum(['role', 'member']).default('role'),
  allow: permissionList.default([]),
  deny: permissionList.default([]),
});

const EmbedSpec = z.strictObject({
  title: z.string().max(256).optional(),
  description: z.string().max(4096).optional(),
  descriptionFile: contentFile.optional(),
  url: z.url().optional(),
  color: color.optional(),
  fields: z
    .array(z.strictObject({ name: z.string().min(1).max(256), value: z.string().min(1).max(1024), inline: z.boolean().optional() }))
    .max(25)
    .optional(),
  footer: z.strictObject({ text: z.string().min(1).max(2048) }).optional(),
});

const AllowMentions = z.strictObject({
  roles: z.array(snowflake).max(100).optional(),
  users: z.array(snowflake).max(100).optional(),
  everyone: z.boolean().optional(),
});

// ------------------------------------------------------------------ kanal

const ChannelCreate = z.strictObject({
  op: z.literal('channel.create'),
  ref: refName.optional(),
  name: z.string().min(1).max(100),
  type: ChannelTypeName,
  parentId: idOrRef.nullable().optional(),
  topic: z.string().max(1024).optional(),
  nsfw: z.boolean().optional(),
  rateLimitPerUser: z.number().int().min(0).max(21600).optional(),
  bitrate: z.number().int().min(8000).max(384000).optional(),
  userLimit: z.number().int().min(0).max(99).optional(),
  position: z.number().int().min(0).optional(),
  permissionOverwrites: z.array(OverwriteSpec).max(100).optional(),
  /** true: kategori izinlerini kopyala (permissionOverwrites ile birlikte kullanılamaz). */
  syncWithCategory: z.boolean().optional(),
  note,
});

const ChannelUpdate = z.strictObject({
  op: z.literal('channel.update'),
  id: idOrRef,
  set: z
    .strictObject({
      name: z.string().min(1).max(100).optional(),
      topic: z.string().max(1024).nullable().optional(),
      nsfw: z.boolean().optional(),
      rateLimitPerUser: z.number().int().min(0).max(21600).optional(),
      bitrate: z.number().int().min(8000).max(384000).optional(),
      userLimit: z.number().int().min(0).max(99).optional(),
      parentId: idOrRef.nullable().optional(),
      /** parentId ile birlikte: true ise kanal izinleri yeni kategoriyle eşitlenir. */
      lockPermissions: z.boolean().optional(),
      position: z.number().int().min(0).optional(),
    })
    .refine((s) => Object.keys(s).length > 0, 'set boş olamaz'),
  note,
});

const ChannelDelete = z.strictObject({ op: z.literal('channel.delete'), id: snowflake, note });

const OverwriteSet = z.strictObject({
  op: z.literal('overwrite.set'),
  channelId: idOrRef,
  target: overwriteTarget,
  type: z.enum(['role', 'member']).default('role'),
  allow: permissionList.default([]),
  deny: permissionList.default([]),
  note,
});

const OverwriteDelete = z.strictObject({
  op: z.literal('overwrite.delete'),
  channelId: idOrRef,
  target: overwriteTarget,
  note,
});

const ChannelPositions = z.strictObject({
  op: z.literal('channel.positions'),
  items: z
    .array(
      z.strictObject({
        id: idOrRef,
        position: z.number().int().min(0),
        parentId: idOrRef.nullable().optional(),
        lockPermissions: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(200),
  note,
});

// ------------------------------------------------------------------ rol

const RoleCreate = z.strictObject({
  op: z.literal('role.create'),
  ref: refName.optional(),
  name: z.string().min(1).max(100),
  color: color.optional(),
  hoist: z.boolean().optional(),
  mentionable: z.boolean().optional(),
  permissions: permissionList.optional(),
  unicodeEmoji: z.string().max(32).optional(),
  note,
});

const RoleUpdate = z.strictObject({
  op: z.literal('role.update'),
  id: idOrRef,
  set: z
    .strictObject({
      name: z.string().min(1).max(100).optional(),
      color: color.optional(),
      hoist: z.boolean().optional(),
      mentionable: z.boolean().optional(),
      permissions: permissionList.optional(),
      unicodeEmoji: z.string().max(32).nullable().optional(),
    })
    .refine((s) => Object.keys(s).length > 0, 'set boş olamaz'),
  note,
});

const RoleDelete = z.strictObject({ op: z.literal('role.delete'), id: snowflake, note });

const RolePositions = z.strictObject({
  op: z.literal('role.positions'),
  items: z.array(z.strictObject({ id: idOrRef, position: z.number().int().min(1) })).min(1).max(250),
  note,
});

// ------------------------------------------------------------------ mesaj

const messageKey = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,60}$/, 'key küçük harf, rakam, nokta, - ve _ içermeli');

const MessageSend = z
  .strictObject({
    op: z.literal('message.send'),
    key: messageKey,
    channelId: idOrRef,
    content: z.string().min(1).max(2000).optional(),
    contentFile: contentFile.optional(),
    embeds: z.array(EmbedSpec).min(1).max(10).optional(),
    pin: z.boolean().optional(),
    allowMentions: AllowMentions.optional(),
    note,
  })
  .refine((m) => Boolean(m.content || m.contentFile || m.embeds), 'content, contentFile ya da embeds gerekli')
  .refine((m) => !(m.content && m.contentFile), 'content ve contentFile birlikte kullanılamaz');

const MessageEdit = z
  .strictObject({
    op: z.literal('message.edit'),
    channelId: idOrRef,
    messageId: snowflake.optional(),
    key: messageKey.optional(),
    content: z.string().min(1).max(2000).optional(),
    contentFile: contentFile.optional(),
    embeds: z.array(EmbedSpec).max(10).optional(),
    note,
  })
  .refine((m) => Boolean(m.messageId || m.key), 'messageId ya da key gerekli')
  .refine((m) => Boolean(m.content || m.contentFile || m.embeds), 'content, contentFile ya da embeds gerekli');

const MessagePin = z
  .strictObject({ op: z.literal('message.pin'), channelId: idOrRef, messageId: snowflake.optional(), key: messageKey.optional(), note })
  .refine((m) => Boolean(m.messageId || m.key), 'messageId ya da key gerekli');

const MessageUnpin = z.strictObject({ op: z.literal('message.unpin'), channelId: idOrRef, messageId: snowflake, note });

const MessageDelete = z
  .strictObject({ op: z.literal('message.delete'), channelId: idOrRef, messageId: snowflake.optional(), key: messageKey.optional(), note })
  .refine((m) => Boolean(m.messageId || m.key), 'messageId ya da key gerekli');

// ------------------------------------------------------------------ webhook

const WebhookCreate = z.strictObject({
  op: z.literal('webhook.create'),
  ref: refName.optional(),
  channelId: idOrRef,
  name: z.string().min(1).max(80),
  note,
});

const WebhookUpdate = z.strictObject({
  op: z.literal('webhook.update'),
  id: snowflake,
  set: z
    .strictObject({ name: z.string().min(1).max(80).optional(), channelId: idOrRef.optional() })
    .refine((s) => Object.keys(s).length > 0, 'set boş olamaz'),
  note,
});

const WebhookDelete = z.strictObject({ op: z.literal('webhook.delete'), id: snowflake, note });

// ------------------------------------------------------------------ sunucu ayarları

const GuildUpdate = z.strictObject({
  op: z.literal('guild.update'),
  set: z
    .strictObject({
      name: z.string().min(2).max(100).optional(),
      description: z.string().max(300).nullable().optional(),
      systemChannelId: idOrRef.nullable().optional(),
      systemChannelFlags: z.number().int().min(0).optional(),
      rulesChannelId: idOrRef.nullable().optional(),
      publicUpdatesChannelId: idOrRef.nullable().optional(),
      safetyAlertsChannelId: idOrRef.nullable().optional(),
      afkChannelId: idOrRef.nullable().optional(),
      afkTimeout: z.union([z.literal(60), z.literal(300), z.literal(900), z.literal(1800), z.literal(3600)]).optional(),
      verificationLevel: z.number().int().min(0).max(4).optional(),
      explicitContentFilter: z.number().int().min(0).max(2).optional(),
      defaultMessageNotifications: z.number().int().min(0).max(1).optional(),
      preferredLocale: z.string().min(2).max(10).optional(),
      /** Discord'un değiştirilebilir özellikleri (ör. COMMUNITY). Liste olduğu gibi gönderilir. */
      features: z.array(z.string().regex(/^[A-Z_]+$/)).max(50).optional(),
    })
    .refine((s) => Object.keys(s).length > 0, 'set boş olamaz'),
  note,
});

const OnboardingOption = z.strictObject({
  title: z.string().min(1).max(50),
  description: z.string().max(100).nullable().optional(),
  roleIds: z.array(idOrRef).max(50).default([]),
  channelIds: z.array(idOrRef).max(50).default([]),
  emojiName: z.string().max(32).nullable().optional(),
});

const OnboardingPrompt = z.strictObject({
  title: z.string().min(1).max(100),
  type: z.enum(['multiple-choice', 'dropdown']).default('multiple-choice'),
  singleSelect: z.boolean().default(false),
  required: z.boolean().default(false),
  inOnboarding: z.boolean().default(true),
  options: z.array(OnboardingOption).min(1).max(50),
});

const OnboardingSet = z.strictObject({
  op: z.literal('onboarding.set'),
  enabled: z.boolean().optional(),
  mode: z.union([z.literal(0), z.literal(1)]).optional(),
  defaultChannelIds: z.array(idOrRef).max(100).optional(),
  prompts: z.array(OnboardingPrompt).max(15).optional(),
  note,
});

const WelcomeScreenSet = z.strictObject({
  op: z.literal('welcome-screen.set'),
  enabled: z.boolean().optional(),
  description: z.string().max(140).nullable().optional(),
  welcomeChannels: z
    .array(
      z.strictObject({
        channelId: idOrRef,
        description: z.string().min(1).max(42),
        emojiName: z.string().max(32).nullable().optional(),
        emojiId: snowflake.nullable().optional(),
      }),
    )
    .max(5)
    .optional(),
  note,
});

export const OperationSchema = z.discriminatedUnion('op', [
  ChannelCreate,
  ChannelUpdate,
  ChannelDelete,
  OverwriteSet,
  OverwriteDelete,
  ChannelPositions,
  RoleCreate,
  RoleUpdate,
  RoleDelete,
  RolePositions,
  MessageSend,
  MessageEdit,
  MessagePin,
  MessageUnpin,
  MessageDelete,
  WebhookCreate,
  WebhookUpdate,
  WebhookDelete,
  GuildUpdate,
  OnboardingSet,
  WelcomeScreenSet,
]);

export const ACKNOWLEDGEMENTS = ['admin-access-reduction', 'community-settings', 'mass-deletion'] as const;

export const PlanSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^\d{4}-\d{2}-\d{2}_[a-z0-9][a-z0-9-]{0,60}$/, 'plan id YYYY-MM-DD_kisa-ad biçiminde olmalı'),
  title: z.string().min(3).max(200),
  description: z.string().max(4000).optional(),
  guildId: snowflake,
  createdAt: z.string().min(10),
  /** Planı kim yazdı: insan, kod ajanı ya da araç (geri alma planları). Yalnız kayıt içindir. */
  author: z.enum(['human', 'agent', 'tool']).default('human'),
  /** change: normal değişiklik. rollback: bir çalıştırmanın geri alınması (rollbackOf zorunlu). */
  kind: z.enum(['change', 'rollback']).default('change'),
  rollbackOf: z.string().optional(),
  /** Normalde engellenen işlemler için bilinçli onay (her biri yüksek risk sayılır). */
  acknowledge: z.array(z.enum(ACKNOWLEDGEMENTS)).default([]),
  operations: z.array(OperationSchema).min(1).max(150),
});

export type Plan = z.infer<typeof PlanSchema>;
export type PlanInput = z.input<typeof PlanSchema>;
export type Operation = z.infer<typeof OperationSchema>;
export type OpName = Operation['op'];
export type OverwriteSpecT = z.infer<typeof OverwriteSpec>;
export type EmbedSpecT = z.infer<typeof EmbedSpec>;

export const OP_NAMES = [
  'channel.create',
  'channel.update',
  'channel.delete',
  'overwrite.set',
  'overwrite.delete',
  'channel.positions',
  'role.create',
  'role.update',
  'role.delete',
  'role.positions',
  'message.send',
  'message.edit',
  'message.pin',
  'message.unpin',
  'message.delete',
  'webhook.create',
  'webhook.update',
  'webhook.delete',
  'guild.update',
  'onboarding.set',
  'welcome-screen.set',
] as const satisfies readonly OpName[];

/** Silme işlemleri: ayrı onay paketi gerektirir. */
export const DELETE_OPS: ReadonlySet<OpName> = new Set<OpName>(['channel.delete', 'role.delete', 'message.delete', 'webhook.delete']);

/** İzin değiştiren işlemler: 3 ve üzeri ise "toplu yetki değişikliği" sayılır, ayrı paket ister. */
export const PERMISSION_OPS: ReadonlySet<OpName> = new Set<OpName>(['overwrite.set', 'overwrite.delete']);

export function isRef(value: string | null | undefined): value is `$ref:${string}` {
  return typeof value === 'string' && value.startsWith('$ref:');
}

export function refNameOf(value: string): string {
  return value.slice('$ref:'.length);
}
