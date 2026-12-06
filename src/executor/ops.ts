import { GuildFeature, GuildOnboardingPromptType, OverwriteType } from 'discord.js';
import type {
  APIChannel,
  APIEmbed,
  APIGuild,
  APIGuildOnboarding,
  APIGuildOnboardingPrompt,
  APIGuildWelcomeScreen,
  APIMessage,
  APIRole,
  APIWebhook,
  RESTPatchAPIGuildChannelPositionsJSONBody,
  RESTPatchAPIWebhookJSONBody,
} from 'discord.js';
import type { DiscordApi } from '../discord/api.ts';
import { describeError, isDiscordError } from '../discord/errors.ts';
import { bitsToNames, isKnownPermission, parseBits, type OverwriteLike } from '../discord/permissions.ts';
import {
  colorHex,
  desiredChannelCreate,
  desiredChannelFields,
  desiredGuildFields,
  desiredOverwrite,
  desiredRoleFields,
  messageBody,
  messageContentHash,
  messageLimitProblems,
  normalizeMessage,
  requireId,
  type MessageBody,
  type ResolveCtx,
} from '../planner/desired.ts';
import type { EmbedSpecT, Operation } from '../planner/schema.ts';
import type { Reversibility } from '../planner/types.ts';
import type { MessageRegistry, RegistryEntry } from '../state/messageRegistry.ts';
import { isoLocal } from '../util/fs.ts';
import {
  channelCreateBody,
  channelPatchBody,
  guildPatchBody,
  makeSnowflake,
  messageCreateBody,
  onboardingBody,
  overwriteBody,
  overwriteTypeOf,
  patchOverwrites,
  roleCreateBody,
  rolePatchBody,
  welcomeScreenBody,
} from './bodies.ts';

/**
 * Tek bir plan işleminin uygulanması: değişiklikten hemen önce canlı durumu okur, isteği
 * gönderir, yanıtı saklar ve işlemi geri alacak ters işlemleri (plan biçiminde, gerçek ID'lerle)
 * hesaplar. Ters işlemler hiçbir zaman $ref içermez.
 */

type Op<K extends Operation['op']> = Extract<Operation, { op: K }>;

export interface OpContext {
  api: DiscordApi;
  /** refs bu nesne üzerinden güncellenir (çalıştırma kaydındaki refs ile aynı nesne). */
  resolve: ResolveCtx;
  registry: MessageRegistry;
  botUserId: string;
  runId: string;
  planId: string;
  /** Bu adımın denetim kaydı gerekçesi (auditReason ile hazırlanmış). */
  reason: string;
  now: () => Date;
}

export interface OpOutcome {
  status: 'applied' | 'skipped-noop';
  before: unknown;
  after: unknown;
  createdId: string | null;
  inverse: Operation[] | null;
  reversibility: Reversibility;
}

/**
 * Birden çok istek gerektiren bir işlem ilk değişiklikten sonra yarıda kaldı (ör. mesaj gönderildi
 * ama sabitlenemedi). outcome, yapılmış olan kısmı ve onun tersini taşır.
 */
export class PartialOpError extends Error {
  override name = 'PartialOpError';
  readonly outcome: OpOutcome;

  constructor(original: unknown, outcome: OpOutcome, what: string) {
    super(`${what}: ${describeError(original)}`);
    this.outcome = outcome;
  }
}

const applied = (
  before: unknown,
  after: unknown,
  inverse: Operation[] | null,
  reversibility: Reversibility,
  createdId: string | null = null,
): OpOutcome => ({ status: 'applied', before, after, createdId, inverse, reversibility });

const skipped = (before: unknown): OpOutcome => ({ status: 'skipped-noop', before, after: null, createdId: null, inverse: null, reversibility: 'full' });

const rev = (lossy: boolean): Reversibility => (lossy ? 'partial' : 'full');

function chunk<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// ------------------------------------------------------------------ yardımcılar: kanal ve izin

interface ChannelView {
  id: string;
  type: number;
  name: string;
  parentId: string | null;
  position: number;
  topic: string | null;
  nsfw: boolean;
  rateLimitPerUser: number | null;
  bitrate: number | null;
  userLimit: number | null;
  overwrites: OverwriteLike[];
}

/** Kanal birleşim tipinden ihtiyaç duyulan alanları güvenle okur. */
function viewChannel(c: APIChannel): ChannelView {
  const loose = c as unknown as Record<string, unknown>;
  const str = (key: string): string | null => {
    const v = loose[key];
    return typeof v === 'string' ? v : null;
  };
  const num = (key: string): number | null => {
    const v = loose[key];
    return typeof v === 'number' ? v : null;
  };
  const raw = loose['permission_overwrites'];
  const list = Array.isArray(raw) ? (raw as { id: string; type: number; allow?: string; deny?: string }[]) : [];
  return {
    id: c.id,
    type: c.type,
    name: str('name') ?? '',
    parentId: str('parent_id'),
    position: num('position') ?? 0,
    topic: str('topic'),
    nsfw: loose['nsfw'] === true,
    rateLimitPerUser: num('rate_limit_per_user'),
    bitrate: num('bitrate'),
    userLimit: num('user_limit'),
    overwrites: list.map((o) => ({ id: o.id, type: Number(o.type), allow: parseBits(o.allow).toString(), deny: parseBits(o.deny).toString() })),
  };
}

/** Yetki bitleri -> plan şemasının kabul ettiği adlar. Bilinmeyen bit ifade edilemez (lossy). */
function planNames(bits: string): { names: string[]; lossy: boolean } {
  const all = bitsToNames(parseBits(bits));
  const names = all.filter((n) => isKnownPermission(n));
  return { names, lossy: names.length !== all.length };
}

const targetOf = (id: string, guildId: string): string => (id === guildId ? '@everyone' : id);

function sameOverwrite(a: OverwriteLike, b: OverwriteLike): boolean {
  return a.type === b.type && parseBits(a.allow) === parseBits(b.allow) && parseBits(a.deny) === parseBits(b.deny);
}

function overwriteSetOp(channelId: string, o: OverwriteLike, guildId: string): { op: Operation; lossy: boolean } {
  const allow = planNames(o.allow);
  const deny = planNames(o.deny);
  return {
    op: {
      op: 'overwrite.set',
      channelId,
      target: targetOf(o.id, guildId),
      type: o.type === OverwriteType.Member ? 'member' : 'role',
      allow: allow.names,
      deny: deny.names,
    },
    lossy: allow.lossy || deny.lossy,
  };
}

/** after listesini birebir before listesine döndüren overwrite.set / overwrite.delete işlemleri. */
function overwriteRestore(channelId: string, before: readonly OverwriteLike[], after: readonly OverwriteLike[], guildId: string): { ops: Operation[]; lossy: boolean } {
  const ops: Operation[] = [];
  let lossy = false;
  for (const b of before) {
    const a = after.find((x) => x.id === b.id);
    if (a && sameOverwrite(a, b)) continue;
    const set = overwriteSetOp(channelId, b, guildId);
    ops.push(set.op);
    lossy ||= set.lossy;
  }
  for (const a of after) {
    if (!before.some((b) => b.id === a.id)) ops.push({ op: 'overwrite.delete', channelId, target: targetOf(a.id, guildId) });
  }
  return { ops, lossy };
}

// ------------------------------------------------------------------ yardımcılar: mesaj, rol, webhook, sunucu

/** Mesaj metaverisi. İçerik yalnız botun kendi mesajında tutulur (başkalarının mesajı kayda girmez). */
function messageMeta(m: APIMessage, botUserId: string): Record<string, unknown> {
  const self = m.author.id === botUserId;
  return {
    id: m.id,
    channelId: m.channel_id,
    authorId: m.author.id,
    authorIsSelf: self,
    pinned: m.pinned,
    timestamp: m.timestamp,
    editedTimestamp: m.edited_timestamp,
    contentLength: m.content.length,
    embedCount: m.embeds.length,
    ...(self ? { contentHash: messageContentHash(m), content: m.content, embeds: normalizeMessage(m).embeds } : {}),
  };
}

async function messageOrNull(api: DiscordApi, channelId: string, messageId: string): Promise<APIMessage | null> {
  try {
    return await api.getMessage(channelId, messageId);
  } catch (err) {
    if (isDiscordError(err, 10008) || isDiscordError(err, 10003)) return null;
    throw err;
  }
}

/** messageId yoksa kayıt defterindeki key'den bulunur; kayıt başka kanaldaysa işlem durur. */
function messageIdOf(ctx: OpContext, op: { key?: string | undefined; messageId?: string | undefined }, channelId: string): string {
  if (op.messageId) return op.messageId;
  const entry = op.key ? ctx.registry.get(op.key) : undefined;
  if (!entry) throw new Error(`"${op.key ?? ''}" anahtarı mesaj kayıt defterinde yok; işlem yapılacak mesaj bulunamadı.`);
  if (entry.channelId !== channelId) {
    throw new Error(`"${entry.key}" anahtarlı mesaj başka bir kanalda kayıtlı (${entry.channelId}); plandaki kanal ${channelId}.`);
  }
  return entry.messageId;
}

function updateEntry(ctx: OpContext, messageId: string, patch: Partial<Pick<RegistryEntry, 'contentHash' | 'pinned'>>): void {
  const entry = ctx.registry.all().find((e) => e.messageId === messageId);
  if (!entry) return;
  ctx.registry.set({ ...entry, ...patch, updatedAt: isoLocal(ctx.now()), runId: ctx.runId, planId: ctx.planId });
  ctx.registry.save();
}

function removeEntries(ctx: OpContext, match: (e: RegistryEntry) => boolean): void {
  const stale = ctx.registry.all().filter(match);
  for (const e of stale) ctx.registry.remove(e.key);
  if (stale.length) ctx.registry.save();
}

/** Plan şeması yalnız bu embed alanlarını taşır; diğerleri varsa geri dönüş kısmidir. */
const RICH_EMBED_EXTRAS = ['image', 'thumbnail', 'video', 'author', 'timestamp', 'provider'] as const;

function embedsToSpec(embeds: readonly APIEmbed[]): { specs: EmbedSpecT[]; lossy: boolean } {
  const lossy = embeds.some((e) => RICH_EMBED_EXTRAS.some((k) => e[k] !== undefined));
  const specs = normalizeMessage({ embeds }).embeds.map((n) => {
    const spec: EmbedSpecT = {};
    if (n.title !== null) spec.title = n.title;
    if (n.description !== null) spec.description = n.description;
    if (n.url !== null) spec.url = n.url;
    if (n.color !== null) spec.color = n.color;
    if (n.fields.length) spec.fields = n.fields.map((f) => (f.inline ? { name: f.name, value: f.value, inline: true } : { name: f.name, value: f.value }));
    if (n.footer !== null) spec.footer = { text: n.footer };
    return spec;
  });
  return { specs, lossy };
}

/** Düzenlemeyi geri alan message.edit. Plan şeması boş içerik kabul etmez: önceki içerik boşsa geri dönüş kısmidir. */
function messageEditInverse(channelId: string, messageId: string, prev: APIMessage, body: MessageBody): { inverse: Operation[] | null; reversibility: Reversibility } {
  const inv: Op<'message.edit'> = { op: 'message.edit', channelId, messageId };
  let lossy = false;
  if (body.content !== undefined) {
    if (prev.content) inv.content = prev.content;
    else lossy = true;
  }
  if (body.embeds !== undefined) {
    const conv = embedsToSpec(prev.embeds);
    inv.embeds = conv.specs;
    lossy ||= conv.lossy;
  }
  if (inv.content === undefined && inv.embeds === undefined) return { inverse: null, reversibility: 'none' };
  return { inverse: [inv], reversibility: rev(lossy) };
}

async function findRole(api: DiscordApi, id: string): Promise<APIRole> {
  const role = (await api.getRoles()).find((r) => r.id === id);
  if (!role) throw new Error(`Rol bulunamadı: ${id}`);
  return role;
}

const primaryColor = (r: APIRole): number => r.colors?.primary_color ?? r.color;

/** Webhook'un kayda girebilecek alanları. Token ve URL bilerek dışarıda kalır. */
function webhookView(w: APIWebhook): { id: string; type: number; name: string | null; channelId: string | null; applicationId: string | null } {
  return { id: w.id, type: w.type, name: w.name, channelId: w.channel_id, applicationId: w.application_id };
}

async function findWebhook(api: DiscordApi, id: string): Promise<APIWebhook> {
  const hook = (await api.getWebhooks()).find((w) => w.id === id);
  if (!hook) throw new Error(`Webhook bulunamadı: ${id}`);
  return hook;
}

const GUILD_FIELDS = [
  'name',
  'description',
  'system_channel_id',
  'system_channel_flags',
  'rules_channel_id',
  'public_updates_channel_id',
  'safety_alerts_channel_id',
  'afk_channel_id',
  'afk_timeout',
  'verification_level',
  'explicit_content_filter',
  'default_message_notifications',
  'preferred_locale',
  'features',
] as const;

/** Sunucu nesnesinin yalnız guild.update ile değişebilen alanları (rol ve emoji listesi kayda girmez). */
function guildView(g: APIGuild): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of GUILD_FIELDS) out[key] = g[key] ?? null;
  return out;
}

async function welcomeScreenOrNull(api: DiscordApi): Promise<APIGuildWelcomeScreen | null> {
  try {
    return await api.getWelcomeScreen();
  } catch (err) {
    if (isDiscordError(err) && (err.status === 404 || err.code === 10069)) return null;
    throw err;
  }
}

/** Önceki onboarding yapılandırmasını plan biçiminde yeniden üretir. */
function onboardingInverse(prev: APIGuildOnboarding): { op: Operation; lossy: boolean } {
  let lossy = false;
  const prompts: NonNullable<Op<'onboarding.set'>['prompts']> = [];
  for (const p of prev.prompts) {
    const options = p.options.map((o) => {
      // Özel (sunucu) emojisi plan şemasında ifade edilemez; yalnız unicode emoji geri gelir.
      if (o.emoji?.id) lossy = true;
      const emojiName = o.emoji && !o.emoji.id ? o.emoji.name : null;
      return { title: o.title, description: o.description ?? null, roleIds: o.role_ids, channelIds: o.channel_ids, ...(emojiName ? { emojiName } : {}) };
    });
    if (!options.length) {
      lossy = true;
      continue;
    }
    prompts.push({
      title: p.title,
      type: p.type === GuildOnboardingPromptType.Dropdown ? 'dropdown' : 'multiple-choice',
      singleSelect: p.single_select,
      required: p.required,
      inOnboarding: p.in_onboarding,
      options,
    });
  }
  return {
    op: { op: 'onboarding.set', enabled: prev.enabled, mode: prev.mode === 1 ? 1 : 0, defaultChannelIds: prev.default_channel_ids, prompts },
    lossy,
  };
}

// ------------------------------------------------------------------ kanal

async function channelCreate(ctx: OpContext, op: Op<'channel.create'>): Promise<OpOutcome> {
  if (op.parentId) requireId(ctx.resolve, op.parentId);
  for (const o of op.permissionOverwrites ?? []) if (o.target !== '@everyone') requireId(ctx.resolve, o.target);
  const created = await ctx.api.createChannel(channelCreateBody(desiredChannelCreate(op, ctx.resolve)), ctx.reason);
  if (op.ref) ctx.resolve.refs[op.ref] = created.id;
  return applied(null, created, [{ op: 'channel.delete', id: created.id }], 'full', created.id);
}

async function channelUpdate(ctx: OpContext, op: Op<'channel.update'>): Promise<OpOutcome> {
  const id = requireId(ctx.resolve, op.id);
  if (op.set.parentId) requireId(ctx.resolve, op.set.parentId);
  const beforeRaw = await ctx.api.getChannel(id);
  const b = viewChannel(beforeRaw);
  const d = desiredChannelFields(op, ctx.resolve, b.type);
  // PATCH /channels/{id} lock_permissions tanımaz: eşitleme kategorinin izinleri açıkça yazılarak yapılır.
  let lockSource: OverwriteLike[] | null = null;
  if (op.set.lockPermissions) {
    const parentId = d.parentId !== undefined ? d.parentId : b.parentId;
    if (!parentId) throw new Error(`${b.name}: izinler eşitlenemez, kanal bir kategoriye bağlı değil (lockPermissions için kategori gerekir).`);
    lockSource = viewChannel(await ctx.api.getChannel(parentId)).overwrites;
  }
  const patch = channelPatchBody(d, lockSource);
  // Boş PATCH (ör. yalnız lockPermissions: false) gönderilmez.
  if (Object.keys(patch).length === 0) return skipped(beforeRaw);
  const afterRaw = await ctx.api.modifyChannel(id, patch, ctx.reason);
  const a = viewChannel(afterRaw);

  const set: Op<'channel.update'>['set'] = {};
  let lossy = false;
  if (d.name !== undefined) set.name = b.name;
  if (d.topic !== undefined) set.topic = b.topic;
  if (d.nsfw !== undefined) set.nsfw = b.nsfw;
  if (d.rateLimitPerUser !== undefined) set.rateLimitPerUser = b.rateLimitPerUser ?? 0;
  if (d.bitrate !== undefined) {
    if (b.bitrate !== null) set.bitrate = b.bitrate;
    else lossy = true;
  }
  if (d.userLimit !== undefined) set.userLimit = b.userLimit ?? 0;
  if (d.parentId !== undefined) set.parentId = b.parentId;
  // Kategori değişince Discord sırayı da kaydırabilir: değiştiyse eski sıra da geri yazılır.
  if (d.position !== undefined || a.position !== b.position) set.position = b.position;

  const inverse: Operation[] = Object.keys(set).length ? [{ op: 'channel.update', id, set }] : [];
  // lockPermissions (ya da Discord'un kendisi) izinleri değiştirdiyse önceki liste birebir geri yazılır.
  const restore = overwriteRestore(id, b.overwrites, a.overwrites, ctx.resolve.everyoneRoleId);
  inverse.push(...restore.ops);
  return applied(beforeRaw, afterRaw, inverse, rev(lossy || restore.lossy));
}

async function channelDelete(ctx: OpContext, op: Op<'channel.delete'>): Promise<OpOutcome> {
  const before = await ctx.api.getChannel(op.id);
  await ctx.api.deleteChannel(op.id, ctx.reason);
  // Silinen kanaldaki mesajların kaydı artık geçersiz.
  removeEntries(ctx, (e) => e.channelId === op.id);
  return applied(before, null, null, 'none');
}

async function overwriteSet(ctx: OpContext, op: Op<'overwrite.set'>): Promise<OpOutcome> {
  const channelId = requireId(ctx.resolve, op.channelId);
  if (op.target !== '@everyone') requireId(ctx.resolve, op.target);
  const d = desiredOverwrite(op, ctx.resolve);
  const ch = viewChannel(await ctx.api.getChannel(channelId));
  const prev = ch.overwrites.find((o) => o.id === d.id) ?? null;
  const next: OverwriteLike = { id: d.id, type: overwriteTypeOf(d.type), allow: d.allow, deny: d.deny };
  const before = { channelId, channelName: ch.name, overwrite: prev };
  if (prev && sameOverwrite(prev, next)) return skipped(before);
  await ctx.api.setChannelOverwrite(channelId, d.id, overwriteBody(d), ctx.reason);
  const guildId = ctx.resolve.everyoneRoleId;
  const inv = prev ? overwriteSetOp(channelId, prev, guildId) : { op: { op: 'overwrite.delete', channelId, target: targetOf(d.id, guildId) } as Operation, lossy: false };
  return applied(before, { channelId, channelName: ch.name, overwrite: next }, [inv.op], rev(inv.lossy));
}

async function overwriteDelete(ctx: OpContext, op: Op<'overwrite.delete'>): Promise<OpOutcome> {
  const channelId = requireId(ctx.resolve, op.channelId);
  const targetId = op.target === '@everyone' ? ctx.resolve.everyoneRoleId : requireId(ctx.resolve, op.target);
  const ch = viewChannel(await ctx.api.getChannel(channelId));
  const prev = ch.overwrites.find((o) => o.id === targetId) ?? null;
  const before = { channelId, channelName: ch.name, overwrite: prev };
  if (!prev) return skipped(before);
  await ctx.api.deleteChannelOverwrite(channelId, targetId, ctx.reason);
  const inv = overwriteSetOp(channelId, prev, ctx.resolve.everyoneRoleId);
  return applied(before, { channelId, channelName: ch.name, overwrite: null }, [inv.op], rev(inv.lossy));
}

function sameOverwriteSet(a: readonly OverwriteLike[], b: readonly OverwriteLike[]): boolean {
  return a.length === b.length && a.every((x) => b.some((y) => y.id === x.id && sameOverwrite(x, y)));
}

interface PositionsRequest {
  body: RESTPatchAPIGuildChannelPositionsJSONBody;
  /** Kategori değişmeden istenen eşitlemeler: izinler PATCH /channels/{id} ile açıkça yazılır. */
  syncs: { id: string; overwrites: OverwriteLike[] }[];
}

/**
 * Sıralama isteği. Discord lock_permissions'ı yalnız kanal BAŞKA bir kategoriye taşınırken uygular;
 * aynı kategoride kalan kanalda eşitleme açıkça yazılır, kategori bilgisi olmadan hiçbir istek gitmez.
 */
function positionsRequest(ctx: OpContext, op: Op<'channel.positions'>, before: readonly ChannelView[]): PositionsRequest {
  const byId = new Map(before.map((c) => [c.id, c]));
  const syncs: PositionsRequest['syncs'] = [];
  const body = op.items.map((it) => {
    const id = requireId(ctx.resolve, it.id);
    const item: RESTPatchAPIGuildChannelPositionsJSONBody[number] = { id, position: it.position };
    const parentId = it.parentId === undefined ? undefined : it.parentId === null ? null : requireId(ctx.resolve, it.parentId);
    if (parentId !== undefined) item.parent_id = parentId;
    if (it.lockPermissions) {
      const ch = byId.get(id);
      if (parentId === undefined) {
        throw new Error(
          `${ch?.name ?? id}: channel.positions içinde lockPermissions yalnız parentId ile işler; Discord yerinde eşitleme yapmaz. İzinleri eşitlemek için channel.update ile "lockPermissions": true kullan.`,
        );
      }
      if (parentId === null) throw new Error(`${ch?.name ?? id}: izinler eşitlenemez, kanal kategorisiz kalıyor (lockPermissions için kategori gerekir).`);
      if (ch && ch.parentId === parentId) {
        const parent = byId.get(parentId);
        if (!parent) throw new Error(`Kategori bulunamadı: ${parentId}`);
        if (!sameOverwriteSet(ch.overwrites, parent.overwrites)) syncs.push({ id, overwrites: parent.overwrites });
      } else {
        item.lock_permissions = true;
      }
    }
    return item;
  });
  return { body, syncs };
}

/** İstek tam uygulandıysa beklenen durum: son durum okunamazsa geri alma bundan hesaplanır. */
function expectedPositions(before: readonly ChannelView[], req: PositionsRequest, syncsDone: number): ChannelView[] {
  const after = before.map((c) => ({ ...c, overwrites: [...c.overwrites] }));
  const byId = new Map(after.map((c) => [c.id, c]));
  for (const item of req.body) {
    const ch = byId.get(item.id);
    if (!ch) continue;
    if (typeof item.position === 'number') ch.position = item.position;
    if (item.parent_id !== undefined) ch.parentId = item.parent_id ?? null;
    if (item.lock_permissions && ch.parentId) ch.overwrites = [...(before.find((c) => c.id === ch.parentId)?.overwrites ?? ch.overwrites)];
  }
  for (const s of req.syncs.slice(0, syncsDone)) {
    const ch = byId.get(s.id);
    if (ch) ch.overwrites = [...s.overwrites];
  }
  return after;
}

async function channelPositions(ctx: OpContext, op: Op<'channel.positions'>): Promise<OpOutcome> {
  const before = (await ctx.api.getChannels()).map(viewChannel);
  const req = positionsRequest(ctx, op, before);
  await ctx.api.setChannelPositions(req.body, ctx.reason);
  // Bu noktadan sonra sunucu değişti: her hata, yapılanın tersini taşıyan PartialOpError olur.
  for (const [i, s] of req.syncs.entries()) {
    try {
      await ctx.api.modifyChannel(s.id, { permission_overwrites: patchOverwrites(s.overwrites) }, ctx.reason);
    } catch (err) {
      throw new PartialOpError(err, positionsOutcome(ctx, before, expectedPositions(before, req, i), true), 'Kanal sırası değişti ama izinler kategoriyle eşitlenemedi');
    }
  }
  // Yanıt boş döner; Discord kardeş kanalları da kaydırabildiği için sonrası yeniden okunur.
  let after: ChannelView[];
  try {
    after = (await ctx.api.getChannels()).map(viewChannel);
  } catch (err) {
    throw new PartialOpError(err, positionsOutcome(ctx, before, expectedPositions(before, req, req.syncs.length), true), 'Kanal sırası değişti ama son durum okunamadı');
  }
  return positionsOutcome(ctx, before, after, false);
}

/** before ile after farkından ters işlem. assumed: after okunmadı, beklenen durumdan hesaplandı (kısmi). */
function positionsOutcome(ctx: OpContext, before: readonly ChannelView[], after: readonly ChannelView[], assumed: boolean): OpOutcome {
  const items: { id: string; position: number; parentId?: string | null }[] = [];
  const restoreOps: Operation[] = [];
  const changedBefore: unknown[] = [];
  const changedAfter: unknown[] = [];
  let lossy = assumed;
  for (const b of before) {
    const a = after.find((x) => x.id === b.id);
    if (!a) continue;
    if (a.position !== b.position || a.parentId !== b.parentId) {
      items.push(a.parentId !== b.parentId ? { id: b.id, position: b.position, parentId: b.parentId } : { id: b.id, position: b.position });
      changedBefore.push({ id: b.id, name: b.name, position: b.position, parentId: b.parentId });
      changedAfter.push({ id: a.id, name: a.name, position: a.position, parentId: a.parentId });
    }
    const restore = overwriteRestore(b.id, b.overwrites, a.overwrites, ctx.resolve.everyoneRoleId);
    restoreOps.push(...restore.ops);
    lossy ||= restore.lossy;
  }
  const inverse: Operation[] = [...chunk(items, 200).map((part): Operation => ({ op: 'channel.positions', items: part })), ...restoreOps];
  return applied(changedBefore, changedAfter, inverse, rev(lossy));
}

// ------------------------------------------------------------------ rol

async function roleCreate(ctx: OpContext, op: Op<'role.create'>): Promise<OpOutcome> {
  const created = await ctx.api.createRole(roleCreateBody(desiredRoleFields(op)), ctx.reason);
  if (op.ref) ctx.resolve.refs[op.ref] = created.id;
  return applied(null, created, [{ op: 'role.delete', id: created.id }], 'full', created.id);
}

async function roleUpdate(ctx: OpContext, op: Op<'role.update'>): Promise<OpOutcome> {
  const id = requireId(ctx.resolve, op.id);
  const before = await findRole(ctx.api, id);
  const d = desiredRoleFields(op);
  const after = await ctx.api.modifyRole(id, rolePatchBody(d, before), ctx.reason);
  const set: Op<'role.update'>['set'] = {};
  let lossy = false;
  if (d.name !== undefined) set.name = before.name;
  if (d.colorHex !== undefined) set.color = colorHex(primaryColor(before));
  if (d.hoist !== undefined) set.hoist = before.hoist;
  if (d.mentionable !== undefined) set.mentionable = before.mentionable;
  if (d.permissions !== undefined) {
    const names = planNames(before.permissions);
    set.permissions = names.names;
    lossy = names.lossy;
  }
  if (d.unicodeEmoji !== undefined) set.unicodeEmoji = before.unicode_emoji ?? null;
  return applied(before, after, [{ op: 'role.update', id, set }], rev(lossy));
}

async function roleDelete(ctx: OpContext, op: Op<'role.delete'>): Promise<OpOutcome> {
  const before = await findRole(ctx.api, op.id);
  await ctx.api.deleteRole(op.id, ctx.reason);
  return applied(before, null, null, 'none');
}

async function rolePositions(ctx: OpContext, op: Op<'role.positions'>): Promise<OpOutcome> {
  const body = op.items.map((it) => ({ id: requireId(ctx.resolve, it.id), position: it.position }));
  const before = await ctx.api.getRoles();
  const after = await ctx.api.setRolePositions(body, ctx.reason);
  // Discord aradaki rolleri de kaydırır: sırası değişen her rol eski yerine döner.
  const changed = before.filter((b) => {
    const a = after.find((x) => x.id === b.id);
    return a !== undefined && a.position !== b.position;
  });
  const items = changed.filter((r) => r.position >= 1).map((r) => ({ id: r.id, position: r.position }));
  const inverse = chunk(items, 250).map((part): Operation => ({ op: 'role.positions', items: part }));
  const view = (roles: readonly APIRole[]): unknown[] =>
    roles.filter((r) => changed.some((c) => c.id === r.id)).map((r) => ({ id: r.id, name: r.name, position: r.position }));
  return applied(view(before), view(after), inverse, rev(items.length !== changed.length));
}

// ------------------------------------------------------------------ mesaj

async function messageSend(ctx: OpContext, op: Op<'message.send'>): Promise<OpOutcome> {
  const channelId = requireId(ctx.resolve, op.channelId);
  const body = messageCreateBody(op, ctx.resolve.contents);
  const problems = messageLimitProblems(body);
  if (problems.length) throw new Error(`Mesaj gönderilemez: ${problems.join('; ')}`);
  const hash = messageContentHash(body);

  // Aynı key ile mesaj zaten varsa ikinci kez gönderilmez (idempotency).
  const existing = ctx.registry.get(op.key);
  const live = existing ? await messageOrNull(ctx.api, existing.channelId, existing.messageId) : null;
  if (existing && live) {
    if (existing.channelId !== channelId) {
      throw new Error(`"${op.key}" anahtarlı mesaj başka bir kanalda zaten var (${existing.channelId}); aynı key ile ikinci mesaj gönderilmez.`);
    }
    if (messageContentHash(live) !== hash) {
      throw new Error(`"${op.key}" anahtarlı mesaj zaten gönderilmiş ama içeriği farklı; değiştirmek için message.edit kullan.`);
    }
    const before = messageMeta(live, ctx.botUserId);
    if (!op.pin || live.pinned) return skipped(before);
    await ctx.api.pinMessage(channelId, live.id, ctx.reason);
    updateEntry(ctx, live.id, { pinned: true });
    return applied(before, { ...before, pinned: true }, [{ op: 'message.unpin', channelId, messageId: live.id }], 'full');
  }

  const sent = await ctx.api.createMessage(channelId, body);
  const at = isoLocal(ctx.now());
  const entry: RegistryEntry = { key: op.key, channelId, messageId: sent.id, contentHash: hash, pinned: false, createdAt: at, updatedAt: at, runId: ctx.runId, planId: ctx.planId };
  ctx.registry.set(entry);
  ctx.registry.save();
  const meta = messageMeta(sent, ctx.botUserId);
  // Mesajı silmek sabitlemeyi de kaldırır: tek ters işlem yeter.
  const outcome = applied(null, meta, [{ op: 'message.delete', channelId, messageId: sent.id }], 'full', sent.id);
  if (op.pin) {
    try {
      await ctx.api.pinMessage(channelId, sent.id, ctx.reason);
    } catch (err) {
      throw new PartialOpError(err, outcome, 'Mesaj gönderildi ama sabitlenemedi');
    }
    ctx.registry.set({ ...entry, pinned: true });
    ctx.registry.save();
    outcome.after = { ...meta, pinned: true };
  }
  return outcome;
}

async function messageEdit(ctx: OpContext, op: Op<'message.edit'>): Promise<OpOutcome> {
  const channelId = requireId(ctx.resolve, op.channelId);
  const messageId = messageIdOf(ctx, op, channelId);
  const prev = await ctx.api.getMessage(channelId, messageId);
  if (prev.author.id !== ctx.botUserId) {
    throw new Error('Bu mesaj botun değil; yalnız botun kendi gönderdiği mesajlar düzenlenebilir.');
  }
  const body = messageBody(op, ctx.resolve.contents);
  if (body.content === undefined && body.embeds === undefined) throw new Error('Düzenlenecek içerik boş (contentFile okunamamış olabilir).');
  const before = messageMeta(prev, ctx.botUserId);
  const merged = { content: body.content ?? prev.content, embeds: body.embeds ?? prev.embeds };
  if (messageContentHash(merged) === messageContentHash(prev)) return skipped(before);
  const next = await ctx.api.editMessage(channelId, messageId, body);
  updateEntry(ctx, messageId, { contentHash: messageContentHash(next) });
  const inv = messageEditInverse(channelId, messageId, prev, body);
  return applied(before, messageMeta(next, ctx.botUserId), inv.inverse, inv.reversibility);
}

async function messagePin(ctx: OpContext, op: Op<'message.pin'>): Promise<OpOutcome> {
  const channelId = requireId(ctx.resolve, op.channelId);
  const messageId = messageIdOf(ctx, op, channelId);
  const before = messageMeta(await ctx.api.getMessage(channelId, messageId), ctx.botUserId);
  if (before['pinned'] === true) return skipped(before);
  await ctx.api.pinMessage(channelId, messageId, ctx.reason);
  updateEntry(ctx, messageId, { pinned: true });
  return applied(before, { ...before, pinned: true }, [{ op: 'message.unpin', channelId, messageId }], 'full');
}

async function messageUnpin(ctx: OpContext, op: Op<'message.unpin'>): Promise<OpOutcome> {
  const channelId = requireId(ctx.resolve, op.channelId);
  const before = messageMeta(await ctx.api.getMessage(channelId, op.messageId), ctx.botUserId);
  if (before['pinned'] !== true) return skipped(before);
  await ctx.api.unpinMessage(channelId, op.messageId, ctx.reason);
  updateEntry(ctx, op.messageId, { pinned: false });
  return applied(before, { ...before, pinned: false }, [{ op: 'message.pin', channelId, messageId: op.messageId }], 'full');
}

async function messageDelete(ctx: OpContext, op: Op<'message.delete'>): Promise<OpOutcome> {
  const channelId = requireId(ctx.resolve, op.channelId);
  const messageId = messageIdOf(ctx, op, channelId);
  const prev = await messageOrNull(ctx.api, channelId, messageId);
  if (prev) await ctx.api.deleteMessage(channelId, messageId, ctx.reason);
  removeEntries(ctx, (e) => e.messageId === messageId || (op.key !== undefined && e.key === op.key));
  if (!prev) return skipped(null);
  return applied(messageMeta(prev, ctx.botUserId), null, null, 'none');
}

// ------------------------------------------------------------------ webhook

async function webhookCreate(ctx: OpContext, op: Op<'webhook.create'>): Promise<OpOutcome> {
  const channelId = requireId(ctx.resolve, op.channelId);
  const created = await ctx.api.createWebhook(channelId, { name: op.name }, ctx.reason);
  if (op.ref) ctx.resolve.refs[op.ref] = created.id;
  return applied(null, webhookView(created), [{ op: 'webhook.delete', id: created.id }], 'full', created.id);
}

async function webhookUpdate(ctx: OpContext, op: Op<'webhook.update'>): Promise<OpOutcome> {
  const prev = await findWebhook(ctx.api, op.id);
  const body: RESTPatchAPIWebhookJSONBody = {};
  if (op.set.name !== undefined) body.name = op.set.name;
  if (op.set.channelId !== undefined) body.channel_id = requireId(ctx.resolve, op.set.channelId);
  const next = await ctx.api.modifyWebhook(op.id, body, ctx.reason);
  const set: Op<'webhook.update'>['set'] = {};
  let lossy = false;
  if (body.name !== undefined) {
    if (prev.name) set.name = prev.name;
    else lossy = true;
  }
  if (body.channel_id !== undefined) {
    if (prev.channel_id) set.channelId = prev.channel_id;
    else lossy = true;
  }
  const hasSet = Object.keys(set).length > 0;
  return applied(webhookView(prev), webhookView(next), hasSet ? [{ op: 'webhook.update', id: op.id, set }] : null, hasSet ? rev(lossy) : 'none');
}

async function webhookDelete(ctx: OpContext, op: Op<'webhook.delete'>): Promise<OpOutcome> {
  const prev = await findWebhook(ctx.api, op.id);
  await ctx.api.deleteWebhook(op.id, ctx.reason);
  return applied(webhookView(prev), null, null, 'none');
}

// ------------------------------------------------------------------ sunucu ayarları

async function guildUpdate(ctx: OpContext, op: Op<'guild.update'>): Promise<OpOutcome> {
  const s = op.set;
  for (const v of [s.systemChannelId, s.rulesChannelId, s.publicUpdatesChannelId, s.safetyAlertsChannelId, s.afkChannelId]) {
    if (v) requireId(ctx.resolve, v);
  }
  const d = desiredGuildFields(op, ctx.resolve);
  const prev = await ctx.api.getGuild();
  const next = await ctx.api.modifyGuild(guildPatchBody(d), ctx.reason);
  const set: Op<'guild.update'>['set'] = {};
  let lossy = false;
  if (d.name !== undefined) set.name = prev.name;
  if (d.description !== undefined) set.description = prev.description;
  if (d.systemChannelId !== undefined) set.systemChannelId = prev.system_channel_id;
  if (d.systemChannelFlags !== undefined) set.systemChannelFlags = prev.system_channel_flags;
  if (d.rulesChannelId !== undefined) set.rulesChannelId = prev.rules_channel_id;
  if (d.publicUpdatesChannelId !== undefined) set.publicUpdatesChannelId = prev.public_updates_channel_id;
  if (d.safetyAlertsChannelId !== undefined) set.safetyAlertsChannelId = prev.safety_alerts_channel_id;
  if (d.afkChannelId !== undefined) set.afkChannelId = prev.afk_channel_id;
  if (d.afkTimeout !== undefined) set.afkTimeout = prev.afk_timeout;
  if (d.verificationLevel !== undefined) set.verificationLevel = prev.verification_level;
  if (d.explicitContentFilter !== undefined) set.explicitContentFilter = prev.explicit_content_filter;
  if (d.defaultMessageNotifications !== undefined) set.defaultMessageNotifications = prev.default_message_notifications;
  if (d.preferredLocale !== undefined) set.preferredLocale = prev.preferred_locale;
  if (d.features !== undefined) {
    const features: string[] = prev.features.filter((f) => /^[A-Z_]+$/.test(f));
    set.features = features;
    lossy = features.length !== prev.features.length;
  }
  return applied(guildView(prev), guildView(next), [{ op: 'guild.update', set }], rev(lossy));
}

async function onboardingSet(ctx: OpContext, op: Op<'onboarding.set'>): Promise<OpOutcome> {
  const prev = await ctx.api.getOnboarding();
  const body = onboardingBody(op, ctx.resolve, prev, () => makeSnowflake(ctx.now()));
  // Ters işlem istekten önce hesaplanır: istekten sonra bir hata, uygulanmış değişikliğin tersini kaybettirmesin.
  const inv = onboardingInverse(prev);
  const next = await ctx.api.modifyOnboarding(body, ctx.reason);
  // Kaldırılan soru ya da seçenek geri gelirse Discord ona yeni kimlik verir; üyelerin o seçimleri geri gelmez.
  const nextPrompts: readonly APIGuildOnboardingPrompt[] = Array.isArray(next.prompts) ? next.prompts : [];
  const kept = new Set(nextPrompts.flatMap((p) => [p.id, ...p.options.map((o) => o.id)]));
  const idsLost = prev.prompts.some((p) => !kept.has(p.id) || p.options.some((o) => !kept.has(o.id)));
  return applied(prev, next, [inv.op], rev(inv.lossy || idsLost));
}

async function welcomeScreenSet(ctx: OpContext, op: Op<'welcome-screen.set'>): Promise<OpOutcome> {
  const body = welcomeScreenBody(op, ctx.resolve);
  // Açık/kapalı bilgisi karşılama ekranında değil, sunucu özelliklerinde durur.
  const prevEnabled = op.enabled !== undefined ? (await ctx.api.getGuild()).features.includes(GuildFeature.WelcomeScreenEnabled) : null;
  const prev = await welcomeScreenOrNull(ctx.api);
  const next = await ctx.api.modifyWelcomeScreen(body, ctx.reason);
  const inv: Op<'welcome-screen.set'> = { op: 'welcome-screen.set' };
  if (prevEnabled !== null) inv.enabled = prevEnabled;
  if (op.description !== undefined) inv.description = prev?.description ?? null;
  if (op.welcomeChannels !== undefined) {
    inv.welcomeChannels = (prev?.welcome_channels ?? []).map((w) => ({
      channelId: w.channel_id,
      description: w.description,
      emojiId: w.emoji_id,
      emojiName: w.emoji_name,
    }));
  }
  // Önceden hiç karşılama ekranı yoksa geri dönüşte boş bir ekran kalır (işlevsel olarak aynı).
  const lossy = prev === null && (op.description !== undefined || op.welcomeChannels !== undefined);
  return applied({ enabled: prevEnabled, screen: prev }, { enabled: op.enabled ?? prevEnabled, screen: next }, [inv], rev(lossy));
}

// ------------------------------------------------------------------ dağıtıcı

export function runOperation(ctx: OpContext, op: Operation): Promise<OpOutcome> {
  switch (op.op) {
    case 'channel.create':
      return channelCreate(ctx, op);
    case 'channel.update':
      return channelUpdate(ctx, op);
    case 'channel.delete':
      return channelDelete(ctx, op);
    case 'overwrite.set':
      return overwriteSet(ctx, op);
    case 'overwrite.delete':
      return overwriteDelete(ctx, op);
    case 'channel.positions':
      return channelPositions(ctx, op);
    case 'role.create':
      return roleCreate(ctx, op);
    case 'role.update':
      return roleUpdate(ctx, op);
    case 'role.delete':
      return roleDelete(ctx, op);
    case 'role.positions':
      return rolePositions(ctx, op);
    case 'message.send':
      return messageSend(ctx, op);
    case 'message.edit':
      return messageEdit(ctx, op);
    case 'message.pin':
      return messagePin(ctx, op);
    case 'message.unpin':
      return messageUnpin(ctx, op);
    case 'message.delete':
      return messageDelete(ctx, op);
    case 'webhook.create':
      return webhookCreate(ctx, op);
    case 'webhook.update':
      return webhookUpdate(ctx, op);
    case 'webhook.delete':
      return webhookDelete(ctx, op);
    case 'guild.update':
      return guildUpdate(ctx, op);
    case 'onboarding.set':
      return onboardingSet(ctx, op);
    case 'welcome-screen.set':
      return welcomeScreenSet(ctx, op);
  }
}
