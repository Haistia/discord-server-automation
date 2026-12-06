import { ChannelType, type APIEmbed } from 'discord.js';
import {
  discordNormalizesName,
  isCategory,
  isMessageChannel,
  isVoiceLike,
  normalizeChannelName,
  PLAN_CHANNEL_TYPES,
  typeName,
} from '../discord/channelTypes.ts';
import {
  ALL_PERMISSIONS,
  channelPermissions,
  DANGEROUS_BITS,
  diffBits,
  has,
  labelOf,
  overwriteChange,
  P,
  parseBits,
  rolePermissionsInChannel,
  type OverwriteLike,
} from '../discord/permissions.ts';
import type { ChannelInfo, RoleInfo, Snapshot } from '../inventory/types.ts';
import { isoLocal } from '../util/fs.ts';
import {
  desiredChannelCreate,
  desiredChannelFields,
  desiredGuildFields,
  desiredOverwrite,
  desiredRoleFields,
  messageBody,
  messageContentHash,
  messageLimitProblems,
  normalizeMessage,
  resolveTarget,
  type DesiredChannelFields,
  type DesiredGuildFields,
  type DesiredRoleFields,
  type MessageBody,
  type ResolveCtx,
} from './desired.ts';
import { computeStateFingerprint } from './fingerprint.ts';
import { assessRisk, NOOP_REASON, permissionText, type ChannelField, type RiskFact } from './risk.ts';
import { DELETE_OPS, isRef, PERMISSION_OPS, refNameOf, type Operation, type Plan } from './schema.ts';
import type { DryRunResult, MessageLookup, OpAnalysis, PlanBundle, PlanLookups, Reversibility } from './types.ts';

/**
 * Kuru çalıştırma (dry-run) analizi. SAF: ağ ya da disk erişimi yok; yalnız plan, snapshot
 * ve önceden toplanmış mesaj bilgileriyle (lookups) çalışır. Her işlem için hedef durum
 * desired.ts ile hesaplanır, canlı durumla karşılaştırılır, risk risk.ts kurallarıyla belirlenir.
 */

type Op<K extends Operation['op']> = Extract<Operation, { op: K }>;
type PermName = keyof typeof P;

interface OverwriteLite {
  id: string;
  type: 'role' | 'member';
  allow: string;
  deny: string;
}

interface ChannelDef {
  kind: 'channel' | 'category';
  op: Op<'channel.create'>;
}
interface RoleDef {
  kind: 'role';
  op: Op<'role.create'>;
}
interface WebhookDef {
  kind: 'webhook';
  op: Op<'webhook.create'>;
}
type RefDef = ChannelDef | RoleDef | WebhookDef;

type ChanTarget =
  | { kind: 'existing'; ch: ChannelInfo }
  | { kind: 'new'; ref: string; def: ChannelDef; type: number; name: string }
  | { kind: 'missing'; value: string };

type RoleTarget = { kind: 'existing'; role: RoleInfo } | { kind: 'new'; ref: string; def: RoleDef } | { kind: 'missing'; value: string };

type MsgTarget = { kind: 'existing'; lookup: MessageLookup } | { kind: 'planned' } | { kind: 'missing'; reason: string };

interface State {
  plan: Plan;
  snap: Snapshot;
  lookups: PlanLookups;
  rctx: ResolveCtx;
  everyoneId: string;
  botAdmin: boolean;
  botTop: number;
  /** Botun en yüksek rolünün gerçek hiyerarşi sırası (1 = en üst). */
  botRank: number;
  channels: Map<string, ChannelInfo>;
  roles: Map<string, RoleInfo>;
  /** ref adı -> ilk tanımlandığı işlem sırası (ön tarama). */
  allDefs: Map<string, number>;
  /** Şu ana kadar tanımlanmış ref'ler (yalnız önceki işlemler). */
  defs: Map<string, RefDef>;
  /** Zaten var olduğu için atlanan oluşturma: ref adı -> mevcut nesnenin ID'si. */
  existing: Map<string, string>;
  /** Planda daha önce gönderilen key'ler -> pin istendi mi. */
  sentKeys: Map<string, boolean>;
  /** Kanal başına ad/konu değişikliği sayısı (hız sınırı uyarısı). */
  nameEdits: Map<string, number>;
  acks: ReadonlySet<string>;
  deleteCount: number;
  /** Planda channel.delete ile silinen kanal ID'leri (sıradan bağımsız). */
  deletedChannels: ReadonlySet<string>;
  /** Önceki bir guild.update Topluluk özelliğini açıyor. */
  communityPlanned: boolean;
  problems: string[];
}

interface Draft {
  summary: string;
  target: OpAnalysis['target'];
  current: Record<string, unknown> | null;
  desired: Record<string, unknown>;
  noop: boolean;
  /** Ref hatası gibi plan düzeyinde sorun: işlem "zaten uygun" sayılamaz. */
  structural: boolean;
  facts: RiskFact[];
  required: PermName[];
  /** Yetki kontrolünün yapılacağı kanal (null: sunucu geneli). */
  scope: string | null;
  blockers: string[];
  warnings: string[];
  reversibility: Reversibility;
  rollbackNote: string;
  verification: string;
}

/** Bunlardan biri kaldırılırsa sunucunun yönetimine erişim azalır ("admin-access-reduction" onayı gerekir). */
export const ADMIN_BITS = P.Administrator | P.ManageGuild | P.ManageRoles;
const BITRATE_MAX = [96_000, 128_000, 256_000, 384_000] as const;
/** Bu sayıda ve üzeri silme içeren değişiklik planı "mass-deletion" onayı ister. */
export const MASS_DELETE_LIMIT = 5;

const NOTE = {
  noop: 'Değişiklik yapılmayacağı için geri alınacak bir şey yok.',
  update: 'Geri alma alanların eski değerlerini geri yazar.',
  updateLock: 'Geri alma alanların eski değerlerini ve kanalın önceki izin satırlarını geri yazar.',
  createChannel: 'Geri alma oluşturulan kanalı siler; bu arada kanala yazılan mesajlar ve kanalda yapılan ayarlar da kaybolur.',
  createCategory: 'Geri alma oluşturulan kategoriyi siler; bu arada içine taşınan kanallar kategorisiz kalır.',
  createRole: 'Geri alma oluşturulan rolü siler; bu arada role atanan üyelerden rol düşer.',
  createWebhook: "Geri alma oluşturulan webhook'u siler; bu arada URL'yi kullanmaya başlayan servisler çalışmaz olur.",
  delete: 'Silinen nesne geri getirilemez; yedekten aynı ayarlarla yeniden kurulabilir ama ID değişir ve mesaj geçmişi gelmez.',
  deleteMessage: "Silinen mesaj geri getirilemez; aynı içerik yeniden gönderilebilir ama mesaj ID'si ve tarihi değişir.",
  deleteWebhook: "Silinen webhook geri getirilemez; yeniden oluşturulursa URL değişir ve kullanan servislerin güncellenmesi gerekir.",
  overwriteRestore: 'Geri alma izin satırını önceki değerlerine döndürür.',
  overwriteRemove: 'Geri alma bu izin satırını kaldırır.',
  overwriteRecreate: 'Geri alma silinen izin satırını aynı değerlerle yeniden yazar.',
  positions: 'Geri alma önceki sıra ve kategori değerlerini geri yazar.',
  send: 'Geri alma botun gönderdiği bu mesajı siler.',
  edit: 'Geri alma mesajın önceki içeriğini geri yazar.',
  pin: 'Geri alma sabitlemeyi kaldırır.',
  unpin: 'Geri alma mesajı yeniden sabitler (sabitler listesindeki sırası değişebilir).',
  guild: 'Geri alma sunucu ayarlarının önceki değerlerini geri yazar.',
  features:
    'Geri alma önceki özellik listesini geri yazar; Discord Topluluk özelliğine bağlı ayarları (kurallar ve duyuru kanalı gibi) kendisi değiştirebileceği için geri almadan sonra bu ayarlar da kontrol edilmeli.',
  onboarding: 'Geri alma önceki onboarding ayarını geri yazar.',
  welcome: 'Geri alma önceki karşılama ekranını geri yazar.',
} as const;

/** Ad değişikliği uyarısı: sunucudaki diğer botlar adıyla anılır, hiç yoksa uyarı verilmez. */
function renameWarning(s: State): string | null {
  const list = s.snap.integrations;
  if (list === null) return 'Kanal adı değişince, kanala adıyla bağlanan bot ayarları bozulabilir (entegrasyon listesi okunamadı); ID ile bağlı olanlar etkilenmez.';
  const bots = [...new Set(list.filter((i) => i.botUserId && i.botUserId !== s.snap.bot.userId).map((i) => i.botUsername ?? i.name))];
  return bots.length > 0
    ? `Kanal adı değişince, kanala adıyla bağlanan bot ayarları (${bots.join(', ')}) bozulabilir; ID ile bağlı olanlar etkilenmez.`
    : null;
}

// ------------------------------------------------------------------ küçük yardımcılar

function chanLabel(c: { name: string; type: number }): string {
  return isCategory(c.type) || isVoiceLike(c.type) ? c.name : `#${c.name}`;
}

function chanNoun(type: number): string {
  return isCategory(type) ? 'Kategori' : isVoiceLike(type) ? 'Ses kanalı' : 'Kanal';
}

function tLabel(t: ChanTarget): string {
  if (t.kind === 'existing') return chanLabel(t.ch);
  if (t.kind === 'new') return `${chanLabel(t)} (yeni)`;
  return t.value;
}

function tType(t: ChanTarget): number | null {
  return t.kind === 'existing' ? t.ch.type : t.kind === 'new' ? t.type : null;
}

function tKey(t: ChanTarget): string {
  return t.kind === 'existing' ? t.ch.id : t.kind === 'new' ? `$ref:${t.ref}` : t.value;
}

function parentText(t: ChanTarget): string {
  if (t.kind === 'existing') return `${t.ch.name} kategorisi`;
  if (t.kind === 'new') return `${t.name} kategorisi (yeni)`;
  return t.value;
}

function channelName(s: State, id: string | null): string {
  if (!id) return '(yok)';
  const ch = s.channels.get(id);
  return ch ? chanLabel(ch) : id;
}

function rLabel(t: RoleTarget): string {
  if (t.kind === 'existing') return t.role.isEveryone ? '@everyone' : `@${t.role.name}`;
  if (t.kind === 'new') return `@${t.def.op.name} (yeni)`;
  return t.value;
}

function subjectLabel(s: State, id: string, type: 'role' | 'member'): string {
  if (type === 'member') return `üye ${id}`;
  return rLabel(roleTarget(s, id));
}

function listPreview(labels: string[]): string {
  return labels.length > 4 ? `${labels.slice(0, 4).join(', ')} ve ${labels.length - 4} diğer` : labels.join(', ');
}

/**
 * Rol adlarını büyük/küçük harf ve Türkçe I/İ/ı farkı gözetmeden karşılaştırmak için. role.create "zaten var"
 * kararı bununla verilir; doğrulama da aynı rolü aynı kuralla bulmalı (aksi halde noop adım yanlışlıkla düşer).
 */
export function roleNameKey(name: string): string {
  return name.trim().replace(/[İIı]/g, 'i').toLowerCase();
}

function stripUndefined(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

function canDecide(d: Draft): boolean {
  return !d.structural && d.blockers.length === 0;
}

// ------------------------------------------------------------------ hedef çözümleme

function chanTarget(s: State, value: string): ChanTarget {
  if (isRef(value)) {
    const ref = refNameOf(value);
    const existingId = s.existing.get(ref);
    const ch = existingId ? s.channels.get(existingId) : undefined;
    if (ch) return { kind: 'existing', ch };
    const def = s.defs.get(ref);
    if (def && (def.kind === 'channel' || def.kind === 'category')) {
      const type = PLAN_CHANNEL_TYPES[def.op.type];
      return { kind: 'new', ref, def, type, name: normalizeChannelName(def.op.name, type) };
    }
    return { kind: 'missing', value };
  }
  const ch = s.channels.get(value);
  return ch ? { kind: 'existing', ch } : { kind: 'missing', value };
}

function roleTarget(s: State, value: string): RoleTarget {
  if (isRef(value)) {
    const ref = refNameOf(value);
    const existingId = s.existing.get(ref);
    const role = existingId ? s.roles.get(existingId) : undefined;
    if (role) return { kind: 'existing', role };
    const def = s.defs.get(ref);
    if (def?.kind === 'role') return { kind: 'new', ref, def };
    return { kind: 'missing', value };
  }
  const role = s.roles.get(value === '@everyone' ? s.everyoneId : value);
  return role ? { kind: 'existing', role } : { kind: 'missing', value };
}

/** Karşılaştırma için: zaten var olduğu anlaşılan oluşturmanın ref'i mevcut ID'ye çevrilir. */
function mapRef(s: State, id: string): string {
  return isRef(id) ? (s.existing.get(refNameOf(id)) ?? id) : id;
}

function compareId(s: State, value: unknown): unknown {
  return typeof value === 'string' ? mapRef(s, value) : value;
}

function mappedOverwrites(s: State, list: readonly OverwriteLite[]): OverwriteLite[] {
  return list.map((o) => ({ ...o, id: mapRef(s, o.id) }));
}

// ------------------------------------------------------------------ izin satırları

function toLike(o: OverwriteLite): OverwriteLike {
  return { id: o.id, type: o.type === 'role' ? 0 : 1, allow: o.allow, deny: o.deny };
}

function overwriteKey(o: OverwriteLite): string {
  return `${o.id}:${o.type}:${parseBits(o.allow)}:${parseBits(o.deny)}`;
}

function sameOverwrites(a: readonly OverwriteLite[], b: readonly OverwriteLite[]): boolean {
  if (a.length !== b.length) return false;
  const keys = new Set(a.map(overwriteKey));
  return b.every((o) => keys.has(overwriteKey(o)));
}

/** Plan içinde oluşturulacak kanalın izin satırları (açık liste, ya da kategoriden gelenler). */
function plannedOverwrites(s: State, def: ChannelDef): OverwriteLite[] {
  const want = desiredChannelCreate(def.op, s.rctx);
  if (Array.isArray(want.overwrites)) return want.overwrites;
  return def.op.parentId ? overwritesOf(s, chanTarget(s, def.op.parentId)) : [];
}

function overwritesOf(s: State, t: ChanTarget): OverwriteLite[] {
  if (t.kind === 'existing') return t.ch.permissionOverwrites;
  if (t.kind === 'new') return plannedOverwrites(s, t.def);
  return [];
}

function overwriteText(s: State, o: OverwriteLite): string {
  const parts: string[] = [];
  const allow = parseBits(o.allow);
  const deny = parseBits(o.deny);
  if (allow !== 0n) parts.push(`izin ${permissionText(allow)}`);
  if (deny !== 0n) parts.push(`engel ${permissionText(deny)}`);
  return `${subjectLabel(s, o.id, o.type)}: ${parts.length > 0 ? parts.join('; ') : 'boş satır'}`;
}

function everyoneCanView(s: State, overwrites: readonly OverwriteLite[]): boolean {
  const bits = rolePermissionsInChannel({ roleId: s.everyoneId, everyoneRoleId: s.everyoneId, roles: s.snap.roles, overwrites: overwrites.map(toLike) });
  return has(bits, P.ViewChannel);
}

function botCanView(s: State, overwrites: readonly OverwriteLite[]): boolean {
  if (s.botAdmin) return true;
  const bits = channelPermissions({
    base: parseBits(s.snap.bot.permissions),
    everyoneRoleId: s.everyoneId,
    memberRoleIds: s.snap.bot.roleIds,
    memberId: s.snap.bot.userId,
    overwrites: overwrites.map(toLike),
  });
  return has(bits, P.ViewChannel);
}

function botBits(s: State, scope: string | null): bigint {
  if (s.botAdmin) return ALL_PERMISSIONS;
  const ch = scope ? s.channels.get(scope) : undefined;
  return parseBits(ch ? ch.botPermissions : s.snap.bot.permissions);
}

/** İzin satırı kümesi değişiminden genişleme ve kısıtlama olguları üretir. */
function addSetChangeFacts(s: State, d: Draft, where: string, before: readonly OverwriteLite[], after: readonly OverwriteLite[]): void {
  const ids = [...new Set([...before, ...after].map((o) => o.id))];
  for (const id of ids) {
    const b = before.find((o) => o.id === id) ?? null;
    const a = after.find((o) => o.id === id) ?? null;
    const change = overwriteChange(b, a);
    const subject = `${where}, ${subjectLabel(s, id, a?.type ?? b?.type ?? 'role')}`;
    const expanded = change.newlyAllowed | change.noLongerDenied;
    const restricted = change.newlyDenied | change.noLongerAllowed;
    if (expanded !== 0n) d.facts.push({ kind: 'permission-expansion', subject, bits: expanded });
    if (restricted !== 0n) d.facts.push({ kind: 'permission-restriction', subject, bits: restricted });
  }
}

/** Yönetici olmayan bot yalnız kendisinde olan yetkileri izin satırına yazabilir. */
function grantableCheck(s: State, d: Draft, overwrites: readonly OverwriteLite[], scope: string | null): void {
  if (s.botAdmin) return;
  const all = overwrites.reduce((acc, o) => acc | parseBits(o.allow) | parseBits(o.deny), 0n);
  const missing = all & ~botBits(s, scope);
  if (missing !== 0n) d.blockers.push(`Bot kendisinde olmayan yetkileri izin satırına yazamaz: ${permissionText(missing)}.`);
  if (has(all, P.ManageRoles)) d.blockers.push('Kanal izin satırına Rolleri Yönet (ManageRoles) yazmak yalnız yönetici (Administrator) botla mümkün.');
}

// ------------------------------------------------------------------ ortak kontroller

const FIELD_OK: Record<'topic' | 'nsfw' | 'rateLimitPerUser' | 'bitrate' | 'userLimit', (type: number) => boolean> = {
  topic: (t) => t === ChannelType.GuildText || t === ChannelType.GuildAnnouncement || t === ChannelType.GuildForum || t === ChannelType.GuildMedia,
  nsfw: (t) => !isCategory(t),
  rateLimitPerUser: (t) => t === ChannelType.GuildText || isVoiceLike(t) || t === ChannelType.GuildForum || t === ChannelType.GuildMedia,
  bitrate: isVoiceLike,
  userLimit: isVoiceLike,
};

function fieldTypeBlockers(d: Draft, type: number, fields: Partial<Record<keyof typeof FIELD_OK, unknown>>): void {
  for (const key of Object.keys(FIELD_OK) as (keyof typeof FIELD_OK)[]) {
    if (fields[key] !== undefined && !FIELD_OK[key](type)) d.blockers.push(`"${key}" alanı bu kanal türünde (${typeName(type)}) kullanılamaz.`);
  }
}

function bitrateBlocker(s: State, d: Draft, type: number, bitrate: number | undefined): void {
  if (bitrate === undefined || !isVoiceLike(type)) return;
  const tier = s.snap.guild.premiumTier;
  const max =
    type === ChannelType.GuildStageVoice ? 64_000 : s.snap.guild.features.includes('VIP_REGIONS') ? 384_000 : (BITRATE_MAX[tier] ?? 384_000);
  if (bitrate > max) d.blockers.push(`Bit hızı ${bitrate} olamaz; bu sunucuda en fazla ${max} (takviye seviyesi ${tier}).`);
}

function nameWarnings(d: Draft, raw: string, type: number): void {
  if (!discordNormalizesName(type)) return;
  const trimmed = raw.trim();
  const norm = normalizeChannelName(raw, type);
  if (norm !== trimmed) {
    d.warnings.push(`Discord metin kanalı adlarını küçük harfe çevirir ve boşlukları tireye dönüştürür: "${trimmed}" -> "${norm}".`);
  }
  if (trimmed.includes('İ')) {
    d.warnings.push(`Adda büyük İ harfi var; Türkçe kurala göre "i" olarak küçültülüp gönderilir ("${norm}"), noktalı i sorunu yaşanmaz.`);
  }
  if (trimmed.includes('I')) {
    // Ad, Discord'a gönderilmeden önce yerel ayarsız küçültülür: I her zaman "i" olur, hiçbir zaman "ı" değil.
    d.warnings.push(`Adda büyük I harfi var; "i" olarak küçültülüp gönderilir ("${norm}"). Türkçe "ı" isteniyorsa adda küçük "ı" yaz.`);
  }
}

function countNameEdit(s: State, d: Draft, key: string): void {
  const n = (s.nameEdits.get(key) ?? 0) + 1;
  s.nameEdits.set(key, n);
  if (n > 2) {
    d.warnings.push(
      `Bu kanalın adı ya da konusu planda ${n}. kez değişiyor; Discord kanal başına 10 dakikada yaklaşık 2 ad/konu değişikliğine izin verir, bu adım hız sınırına takılıp bekleyebilir.`,
    );
  }
}

/**
 * managedOk: Discord entegrasyon (bot) rollerinin sırasını, yetkilerini ve rengini değiştirmeye izin verir;
 * silmeye, adını değiştirmeye ve elle üyeye vermeye izin vermez.
 */
function hierarchyBlockers(s: State, d: Draft, role: RoleInfo, managedOk = false): void {
  // rank: 1 = en üst. Discord eşit position'da daha eski rolü üstte sayar; rank bunu içerir.
  if (role.rank <= s.botRank) {
    const top = s.snap.bot.highestRole;
    d.blockers.push(
      `Rol hiyerarşisi: @${role.name} (sıra ${role.rank}) botun en yüksek rolünün (${top ? `@${top.name}, sıra ${top.rank}` : 'bot rolü yok'}) üstünde; bot bu rolü değiştiremez. Sunucu Ayarları > Roller ekranında bot rolünü yukarı sürükle.`,
    );
  }
  if (role.managed && !managedOk) {
    d.blockers.push(`@${role.name} bir entegrasyona bağlı (managed) rol; silinemez ve adı değiştirilemez (sırası, yetkileri ve rengi değiştirilebilir).`);
  }
}

/** Yönetim erişimini azaltan işlem: onay yoksa engel, onay varsa yüksek risk ve uyarı. */
function adminReduction(s: State, d: Draft, detail: string): void {
  if (s.acks.has('admin-access-reduction')) {
    d.facts.push({ kind: 'acknowledged', ack: 'admin-access-reduction', detail });
    d.warnings.push(
      `Yönetim erişimi azaltılıyor (${detail}); "admin-access-reduction" onayıyla izin verildi. Uygulamadan önce sunucuyu yönetebilen en az bir kişinin kaldığından emin ol.`,
    );
  } else {
    d.blockers.push(
      `Yönetim erişimi azaltılıyor (${detail}). Bu işlem varsayılan olarak engellidir; bilinçli olarak yapılacaksa plana "acknowledge": ["admin-access-reduction"] eklenmeli.`,
    );
  }
}

// ------------------------------------------------------------------ ref ve ID kontrolleri

type UseKind = 'channel' | 'category' | 'role' | 'member' | 'overwrite-target';

interface Use {
  field: string;
  value: string;
  kind: UseKind;
}

const GUILD_CHANNEL_FIELDS = ['systemChannelId', 'rulesChannelId', 'publicUpdatesChannelId', 'safetyAlertsChannelId', 'afkChannelId'] as const;

function usesOf(op: Operation): Use[] {
  const out: Use[] = [];
  const add = (field: string, value: string | null | undefined, kind: UseKind): void => {
    if (value !== null && value !== undefined && value !== '@everyone') out.push({ field, value, kind });
  };
  switch (op.op) {
    case 'channel.create':
      add('parentId', op.parentId, 'category');
      op.permissionOverwrites?.forEach((o, j) => add(`permissionOverwrites[${j}].target`, o.target, o.type));
      break;
    case 'channel.update':
      add('id', op.id, 'channel');
      add('set.parentId', op.set.parentId, 'category');
      break;
    case 'channel.delete':
      add('id', op.id, 'channel');
      break;
    case 'overwrite.set':
      add('channelId', op.channelId, 'channel');
      add('target', op.target, op.type);
      break;
    case 'overwrite.delete':
      add('channelId', op.channelId, 'channel');
      add('target', op.target, 'overwrite-target');
      break;
    case 'channel.positions':
      op.items.forEach((item, j) => {
        add(`items[${j}].id`, item.id, 'channel');
        add(`items[${j}].parentId`, item.parentId, 'category');
      });
      break;
    case 'role.update':
    case 'role.delete':
      add('id', op.id, 'role');
      break;
    case 'role.positions':
      op.items.forEach((item, j) => add(`items[${j}].id`, item.id, 'role'));
      break;
    case 'message.send':
    case 'message.edit':
    case 'message.pin':
    case 'message.unpin':
    case 'message.delete':
    case 'webhook.create':
      add('channelId', op.channelId, 'channel');
      break;
    case 'webhook.update':
      add('set.channelId', op.set.channelId, 'channel');
      break;
    case 'guild.update':
      for (const f of GUILD_CHANNEL_FIELDS) add(`set.${f}`, op.set[f], 'channel');
      break;
    case 'onboarding.set':
      op.defaultChannelIds?.forEach((id, j) => add(`defaultChannelIds[${j}]`, id, 'channel'));
      op.prompts?.forEach((p, j) =>
        p.options.forEach((o, k) => {
          o.roleIds.forEach((id, m) => add(`prompts[${j}].options[${k}].roleIds[${m}]`, id, 'role'));
          o.channelIds.forEach((id, m) => add(`prompts[${j}].options[${k}].channelIds[${m}]`, id, 'channel'));
        }),
      );
      break;
    case 'welcome-screen.set':
      op.welcomeChannels?.forEach((w, j) => add(`welcomeChannels[${j}].channelId`, w.channelId, 'channel'));
      break;
    case 'role.create':
    case 'webhook.delete':
      break;
  }
  return out;
}

const KIND_TR: Record<RefDef['kind'] | UseKind, string> = {
  channel: 'kanal',
  category: 'kategori',
  role: 'rol',
  webhook: 'webhook',
  member: 'üye',
  'overwrite-target': 'rol',
};

function refProblem(s: State, use: Use, index: number): string | null {
  const where = `İşlem ${index + 1} (operations[${index}].${use.field})`;
  if (use.kind === 'member') return `${where}: üye hedefi ref olamaz; gerçek kullanıcı ID'si yazılmalı.`;
  const name = refNameOf(use.value);
  const def = s.defs.get(name);
  if (!def) {
    const first = s.allDefs.get(name);
    if (first === undefined) return `${where}: "${use.value}" tanımlı değil; planda ref: "${name}" olan bir oluşturma işlemi yok.`;
    if (first === index) return `${where}: "${use.value}" aynı işlemde tanımlanıyor; bir işlem kendi ref'ini kullanamaz.`;
    return `${where}: "${use.value}" kullanıldığı yerden sonra tanımlanıyor (işlem ${first + 1}); ref'i tanımlayan işlem önce gelmeli.`;
  }
  const ok =
    use.kind === 'channel' ? def.kind === 'channel' || def.kind === 'category' : use.kind === 'category' ? def.kind === 'category' : def.kind === 'role';
  return ok ? null : `${where}: "${use.value}" bir ${KIND_TR[def.kind]} referansı; burada ${KIND_TR[use.kind]} gerekir.`;
}

function existenceBlocker(s: State, use: Use): string | null {
  switch (use.kind) {
    case 'channel':
      return s.channels.has(use.value) ? null : `${use.field}: kanal bulunamadı (${use.value}).`;
    case 'category': {
      const ch = s.channels.get(use.value);
      if (!ch) return `${use.field}: kategori bulunamadı (${use.value}).`;
      return isCategory(ch.type) ? null : `${use.field}: ${chanLabel(ch)} bir kategori değil.`;
    }
    case 'role':
      return s.roles.has(use.value) ? null : `${use.field}: rol bulunamadı (${use.value}).`;
    default:
      return null;
  }
}

function checkUses(s: State, d: Draft, op: Operation, index: number): void {
  for (const use of usesOf(op)) {
    if (isRef(use.value)) {
      const problem = refProblem(s, use, index);
      if (problem) {
        s.problems.push(problem);
        d.structural = true;
      }
    } else {
      const blocker = existenceBlocker(s, use);
      if (blocker) d.blockers.push(blocker);
    }
  }
}

function refOf(op: Operation): string | undefined {
  return op.op === 'channel.create' || op.op === 'role.create' || op.op === 'webhook.create' ? op.ref : undefined;
}

function registerDef(s: State, op: Operation, index: number): void {
  const ref = refOf(op);
  if (!ref || s.allDefs.get(ref) !== index) return;
  if (op.op === 'channel.create') s.defs.set(ref, { kind: op.type === 'category' ? 'category' : 'channel', op });
  else if (op.op === 'role.create') s.defs.set(ref, { kind: 'role', op });
  else if (op.op === 'webhook.create') s.defs.set(ref, { kind: 'webhook', op });
}

// ------------------------------------------------------------------ kanal işlemleri

function channelCreate(s: State, d: Draft, op: Op<'channel.create'>): void {
  const type = PLAN_CHANNEL_TYPES[op.type];
  const want = desiredChannelCreate(op, s.rctx);
  const parent = op.parentId ? chanTarget(s, op.parentId) : null;
  const label = chanLabel({ name: want.name, type });
  const explicit = Array.isArray(want.overwrites) ? want.overwrites : null;
  d.desired = { ...want };
  d.target = { type: isCategory(type) ? 'category' : 'channel', id: null, name: want.name };
  const noun = chanNoun(type);
  d.summary = isCategory(type)
    ? `Kategori oluştur: ${want.name}`
    : `${noun} oluştur: ${label}${noun === 'Kanal' ? ` (${typeName(type)})` : ''}${parent ? `, ${parentText(parent)} altında` : ''}`;
  d.rollbackNote = isCategory(type) ? NOTE.createCategory : NOTE.createChannel;
  const permsText = explicit
    ? `; izin satırları: ${explicit.length > 0 ? explicit.map((o) => overwriteText(s, o)).join(' | ') : 'yok'}`
    : parent
      ? '; izinler kategoriyle aynı olmalı'
      : '';
  d.verification = `${label} ${parent ? `${parentText(parent)} altında ` : ''}${typeName(type)} türünde var olmalı${permsText}.`;

  if (isCategory(type) && op.parentId) d.blockers.push('Kategori başka bir kategorinin içine konamaz; parentId kaldırılmalı.');
  // Discord: duyuru kanalı yalnız NEWS özelliği olan sunucuda açılır (Topluluk açılınca gelir).
  if (type === ChannelType.GuildAnnouncement && !s.snap.guild.features.includes('NEWS') && !s.communityPlanned) {
    d.blockers.push('Duyuru kanalı yalnız Topluluk (Community) sunucusunda açılabilir (Discord NEWS özelliği); önce Topluluk özelliği açılmalı ya da kanal türü "text" seçilmeli.');
  }
  if (op.syncWithCategory && op.permissionOverwrites) d.blockers.push('syncWithCategory ve permissionOverwrites birlikte kullanılamaz.');
  if (op.syncWithCategory && !op.parentId) d.blockers.push('syncWithCategory için parentId (kategori) gerekli.');
  fieldTypeBlockers(d, type, op);
  bitrateBlocker(s, d, type, op.bitrate);
  const targets = (explicit ?? []).map((o) => o.id);
  if (new Set(targets).size !== targets.length) d.blockers.push('permissionOverwrites içinde aynı hedef birden fazla kez geçiyor.');
  nameWarnings(d, op.name, type);

  if (canDecide(d)) {
    const parentId = parent?.kind === 'existing' ? parent.ch.id : null;
    const match = parent?.kind === 'new' ? undefined : s.snap.channels.find((c) => c.type === type && c.name === want.name && c.parentId === parentId);
    if (match) {
      d.noop = true;
      d.desired['existingId'] = match.id;
      d.target.id = match.id;
      if (op.ref) s.existing.set(op.ref, match.id);
      const diffs: string[] = [];
      if (op.topic !== undefined && op.topic !== (match.topic ?? '')) diffs.push('konu');
      if (op.nsfw !== undefined && op.nsfw !== match.nsfw) diffs.push('NSFW');
      if (op.rateLimitPerUser !== undefined && op.rateLimitPerUser !== (match.rateLimitPerUser ?? 0)) diffs.push('yavaş mod');
      if (op.bitrate !== undefined && op.bitrate !== match.bitrate) diffs.push('bit hızı');
      if (op.userLimit !== undefined && op.userLimit !== (match.userLimit ?? 0)) diffs.push('kullanıcı sınırı');
      if (explicit && !sameOverwrites(match.permissionOverwrites, mappedOverwrites(s, explicit))) diffs.push('izinler');
      if (op.syncWithCategory && match.permissionsSynced === false) diffs.push('izinler kategoriyle eşit değil');
      d.warnings.push(
        `${label} zaten var (ID ${match.id}); yeniden oluşturulmaz${op.ref ? `, $ref:${op.ref} bu kanalı gösterir` : ''}.` +
          (diffs.length > 0 ? ` Mevcut kanalın şu ayarları plandakinden farklı: ${diffs.join(', ')}; gerekirse channel.update ya da overwrite.set ile düzelt.` : ''),
      );
      return;
    }
  }

  d.facts.push({ kind: 'create', what: isCategory(type) ? 'category' : 'channel' });
  if (op.nsfw) d.facts.push({ kind: 'nsfw', on: true });
  const resulting = explicit ?? (parent ? overwritesOf(s, parent) : []);
  for (const o of resulting) {
    const bits = parseBits(o.allow) & DANGEROUS_BITS;
    if (bits !== 0n) d.facts.push({ kind: 'dangerous-grant', subject: `${label}, ${subjectLabel(s, o.id, o.type)}`, bits });
  }
  if (explicit && parent && !everyoneCanView(s, overwritesOf(s, parent)) && everyoneCanView(s, explicit)) {
    d.warnings.push(
      `${parentText(parent)} @everyone'a kapalı ama bu kanalın izin satırları kanalı herkese açıyor; gizli kalması gerekiyorsa @everyone için Kanalı Görüntüle (ViewChannel) engellenmeli.`,
    );
  }
  if (!botCanView(s, resulting)) {
    d.warnings.push('Bot bu kanalı göremeyecek (Kanalı Görüntüle yok); plandaki sonraki işlemler bu kanalda başarısız olur. Botun rolüne izin satırı ekle.');
  }
  const scope = parent?.kind === 'existing' ? parent.ch.id : null;
  if (explicit) grantableCheck(s, d, explicit, scope);
  d.required.push('ManageChannels');
  d.scope = scope;
}

function channelValue(ch: ChannelInfo, key: keyof DesiredChannelFields): unknown {
  switch (key) {
    case 'rateLimitPerUser':
      return ch.rateLimitPerUser ?? 0;
    case 'userLimit':
      return ch.userLimit ?? 0;
    default:
      return ch[key];
  }
}

const CHANNEL_FIELD_TR: Record<keyof DesiredChannelFields | 'lockPermissions', string> = {
  name: 'ad',
  topic: 'konu',
  nsfw: 'NSFW',
  rateLimitPerUser: 'yavaş mod',
  bitrate: 'bit hızı',
  userLimit: 'kullanıcı sınırı',
  parentId: 'kategori',
  position: 'sıra',
  lockPermissions: 'izinleri kategoriyle eşitleme',
};

function channelUpdate(s: State, d: Draft, op: Op<'channel.update'>): void {
  const t = chanTarget(s, op.id);
  const type = tType(t) ?? ChannelType.GuildText;
  const want = desiredChannelFields(op, s.rctx, type);
  const lock = op.set.lockPermissions === true;
  const label = tLabel(t);
  const noun = chanNoun(type);
  const ch = t.kind === 'existing' ? t.ch : null;
  d.target = { type: isCategory(type) ? 'category' : 'channel', id: ch?.id ?? op.id, name: ch?.name ?? (t.kind === 'new' ? t.name : null) };
  d.desired = { ...want, ...(lock ? { lockPermissions: true } : {}) };
  d.rollbackNote = lock ? NOTE.updateLock : NOTE.update;

  const parentValue = op.set.parentId !== undefined ? op.set.parentId : (ch?.parentId ?? (t.kind === 'new' ? (t.def.op.parentId ?? null) : null));
  const lockParent = parentValue ? chanTarget(s, parentValue) : null;
  const newParent = op.set.parentId ? chanTarget(s, op.set.parentId) : null;

  if (t.kind !== 'missing') {
    if (isCategory(type) && op.set.parentId !== undefined) d.blockers.push('Kategori başka bir kategoriye taşınamaz.');
    if (isCategory(type) && lock) d.blockers.push('Kategoride lockPermissions kullanılamaz.');
    else if (lock && !lockParent) d.blockers.push('lockPermissions için kanalın bir kategoriye bağlı olması gerekir.');
    fieldTypeBlockers(d, type, op.set);
    bitrateBlocker(s, d, type, op.set.bitrate);
    if (op.set.name !== undefined) nameWarnings(d, op.set.name, type);
  }

  const keys = Object.keys(want) as (keyof DesiredChannelFields)[];
  const changed = new Set<keyof DesiredChannelFields | 'lockPermissions'>();
  const current: Record<string, unknown> = {};
  for (const k of keys) {
    if (!ch) {
      changed.add(k);
      continue;
    }
    const cur = channelValue(ch, k);
    current[k] = cur;
    const target = compareId(s, want[k]);
    const same = k === 'topic' ? (target ?? '') === (cur ?? '') : target === cur;
    if (!same) changed.add(k);
  }
  const before = ch ? ch.permissionOverwrites : t.kind === 'new' ? plannedOverwrites(s, t.def) : [];
  const lockOverwrites = lockParent ? overwritesOf(s, lockParent) : [];
  if (lock) {
    const synced = sameOverwrites(before, lockOverwrites);
    if (ch) current['lockPermissions'] = synced;
    if (!ch || !synced) changed.add('lockPermissions');
  }
  d.current = ch ? current : null;

  const requested = [...keys, ...(lock ? (['lockPermissions'] as const) : [])];
  const renamed = want.name !== undefined && changed.has('name') ? chanLabel({ name: want.name, type }) : null;
  const moveText = want.parentId === null ? 'kategorisiz' : newParent ? parentText(newParent) : '?';
  let head: string;
  if (renamed) head = `${noun} yeniden adlandır: ${label} -> ${renamed}`;
  else if (changed.has('parentId')) head = `${noun} taşı: ${label} -> ${moveText}`;
  else head = `${noun} güncelle: ${label}`;
  const extras = (changed.size > 0 ? [...changed] : requested)
    .filter((k) => (renamed ? k !== 'name' : true) && (!renamed && changed.has('parentId') ? k !== 'parentId' : true))
    .map((k) => (k === 'parentId' ? `kategori: ${moveText}` : CHANNEL_FIELD_TR[k]));
  d.summary = extras.length > 0 ? `${head} (${extras.join(', ')})` : head;
  d.verification = `${label}: ${requested.map((k) => CHANNEL_FIELD_TR[k]).join(', ')} hedef değerlerle aynı olmalı.`;

  if (canDecide(d) && ch && changed.size === 0) {
    d.noop = true;
    return;
  }

  for (const k of changed) {
    switch (k) {
      case 'name':
      case 'topic':
      case 'rateLimitPerUser':
      case 'bitrate':
      case 'userLimit':
        d.facts.push({ kind: 'channel-field', field: k satisfies ChannelField });
        break;
      case 'nsfw':
        d.facts.push({ kind: 'nsfw', on: want.nsfw === true });
        break;
      case 'parentId':
        d.facts.push({ kind: 'channel-move' });
        break;
      case 'position':
        d.facts.push({ kind: 'positions', what: 'channel' });
        break;
      case 'lockPermissions':
        addSetChangeFacts(s, d, label, before, lockOverwrites);
        break;
    }
  }
  const renameNote = changed.has('name') ? renameWarning(s) : null;
  if (renameNote) d.warnings.push(renameNote);
  if (changed.has('name') || changed.has('topic')) countNameEdit(s, d, tKey(t));
  d.required.push('ManageChannels');
  if (lock) d.required.push('ManageRoles');
  d.scope = ch?.id ?? null;
}

function channelDelete(s: State, d: Draft, op: Op<'channel.delete'>): void {
  const ch = s.channels.get(op.id);
  const type = ch?.type ?? ChannelType.GuildText;
  const label = ch ? chanLabel(ch) : op.id;
  d.summary = `${chanNoun(type)} sil: ${label}`;
  d.target = { type: isCategory(type) ? 'category' : 'channel', id: op.id, name: ch?.name ?? null };
  d.desired = { deleted: true };
  d.reversibility = 'none';
  d.rollbackNote = NOTE.delete;
  d.verification = `${label} sunucuda artık bulunmamalı.`;
  d.facts.push({ kind: 'delete', what: isCategory(type) ? 'category' : 'channel' });
  d.required.push('ManageChannels');
  if (!ch) return;
  d.scope = ch.id;
  d.current = { name: ch.name, type: ch.type, parentId: ch.parentId, position: ch.position, overwriteCount: ch.permissionOverwrites.length };
  const g = s.snap.guild;
  if (g.isCommunity && (g.rulesChannelId === ch.id || g.publicUpdatesChannelId === ch.id)) {
    d.blockers.push(`${label} Topluluk sunucusunun zorunlu kanalı (kurallar ya da topluluk güncellemeleri); önce sunucu ayarlarında başka bir kanal seçilmeli.`);
  }
  // Aynı planda ayrıca silinen alt kanallar kategorisiz kalmaz; uyarı yalnız geride kalanları sayar.
  const children = s.snap.channels.filter((c) => c.parentId === ch.id && !s.deletedChannels.has(c.id));
  if (children.length > 0) d.warnings.push(`Kategorideki ${children.length} kanal silinmez ama kategorisiz kalır: ${listPreview(children.map(chanLabel))}.`);
  const usedAs = [
    g.systemChannelId === ch.id ? 'sistem mesajları kanalı' : '',
    g.afkChannelId === ch.id ? 'AFK kanalı' : '',
    g.safetyAlertsChannelId === ch.id ? 'güvenlik uyarıları kanalı' : '',
    !g.isCommunity && g.rulesChannelId === ch.id ? 'kurallar kanalı' : '',
  ].filter(Boolean);
  if (usedAs.length > 0) d.warnings.push(`Kanal sunucu ayarlarında ${usedAs.join(', ')} olarak kullanılıyor; silinince bu ayar boşalır.`);
  const hooks = (s.snap.webhooks ?? []).filter((w) => w.channelId === ch.id);
  if (hooks.length > 0) d.warnings.push(`Kanaldaki ${hooks.length} webhook da silinir: ${hooks.map((w) => w.name ?? w.id).join(', ')}.`);
  const pins = s.snap.pins[ch.id]?.length ?? 0;
  if (pins > 0) d.warnings.push(`Kanaldaki ${pins} sabitlenmiş mesaj da kaybolur.`);
}

function overwriteSet(s: State, d: Draft, op: Op<'overwrite.set'>): void {
  const t = chanTarget(s, op.channelId);
  const want = desiredOverwrite(op, s.rctx);
  const label = tLabel(t);
  const subject = subjectLabel(s, want.id, want.type);
  const allow = parseBits(want.allow);
  const deny = parseBits(want.deny);
  d.target = { type: 'overwrite', id: t.kind === 'existing' ? t.ch.id : op.channelId, name: `${label} / ${subject}` };
  d.desired = { ...want };
  d.summary = `İzin ayarla: ${label}, ${subject} (izin: ${permissionText(allow)}; engel: ${permissionText(deny)})`;
  d.verification = `${label} kanalında izin satırı ${overwriteText(s, want)} olmalı.`;
  if (op.target === '@everyone' && op.type === 'member') d.blockers.push('@everyone hedefi için type "role" olmalı.');
  const overlap = allow & deny;
  if (overlap !== 0n) d.blockers.push(`Aynı yetki hem izin hem engel listesinde: ${permissionText(overlap)}.`);

  const targetId = mapRef(s, want.id);
  const cur = (t.kind === 'missing' ? [] : overwritesOf(s, t)).find((o) => o.id === targetId) ?? null;
  d.current = cur ? { type: cur.type, allow: parseBits(cur.allow).toString(), deny: parseBits(cur.deny).toString() } : null;
  d.rollbackNote = cur ? NOTE.overwriteRestore : NOTE.overwriteRemove;
  if (canDecide(d) && t.kind === 'existing' && cur && cur.type === want.type && parseBits(cur.allow) === allow && parseBits(cur.deny) === deny) {
    d.noop = true;
    return;
  }

  const change = overwriteChange(cur, want);
  const where = `${label}, ${subject}`;
  const expanded = change.newlyAllowed | change.noLongerDenied;
  const restricted = change.newlyDenied | change.noLongerAllowed;
  if (expanded !== 0n) d.facts.push({ kind: 'permission-expansion', subject: where, bits: expanded });
  if (restricted !== 0n) d.facts.push({ kind: 'permission-restriction', subject: where, bits: restricted });
  const scope = t.kind === 'existing' ? t.ch.id : null;
  grantableCheck(s, d, [want], scope);
  d.required.push('ManageRoles');
  d.scope = scope;
}

function overwriteDelete(s: State, d: Draft, op: Op<'overwrite.delete'>): void {
  const t = chanTarget(s, op.channelId);
  const id = resolveTarget(s.rctx, op.target) ?? op.target;
  const targetId = mapRef(s, id);
  const label = tLabel(t);
  const cur = (t.kind === 'missing' ? [] : overwritesOf(s, t)).find((o) => o.id === targetId) ?? null;
  const subject = subjectLabel(s, id, cur?.type ?? (s.roles.has(id) || isRef(id) ? 'role' : 'member'));
  d.target = { type: 'overwrite', id: t.kind === 'existing' ? t.ch.id : op.channelId, name: `${label} / ${subject}` };
  d.desired = { id, removed: true };
  d.current = cur ? { type: cur.type, allow: parseBits(cur.allow).toString(), deny: parseBits(cur.deny).toString() } : null;
  d.summary = `İzin satırı kaldır: ${label}, ${subject}`;
  d.verification = `${label} kanalında ${subject} için izin satırı bulunmamalı.`;
  d.rollbackNote = NOTE.overwriteRecreate;
  if (canDecide(d) && t.kind !== 'missing' && !cur) {
    d.noop = true;
    return;
  }
  if (cur) {
    const change = overwriteChange(cur, null);
    if (change.noLongerDenied !== 0n) d.facts.push({ kind: 'permission-expansion', subject: `${label}, ${subject}`, bits: change.noLongerDenied });
    if (change.noLongerAllowed !== 0n) d.facts.push({ kind: 'permission-restriction', subject: `${label}, ${subject}`, bits: change.noLongerAllowed });
  }
  d.required.push('ManageRoles');
  d.scope = t.kind === 'existing' ? t.ch.id : null;
}

function channelPositions(s: State, d: Draft, op: Op<'channel.positions'>): void {
  const items = op.items.map((item) => ({
    item,
    t: chanTarget(s, item.id),
    parent: item.parentId === undefined || item.parentId === null ? item.parentId : chanTarget(s, item.parentId),
  }));
  const keys = items.map((x) => tKey(x.t));
  d.target = { type: 'positions', id: null, name: 'kanal sırası' };
  d.desired = { items: op.items.map((item) => ({ ...item })) };
  d.current = {
    items: items.flatMap((x) => (x.t.kind === 'existing' ? [{ id: x.t.ch.id, position: x.t.ch.position, parentId: x.t.ch.parentId }] : [])),
  };
  d.rollbackNote = NOTE.positions;
  d.verification = 'Listelenen kanalların sıra ve kategori değerleri hedefle aynı olmalı.';
  if (new Set(keys).size !== keys.length) d.blockers.push('Aynı kanal listede birden fazla kez geçiyor.');

  let positionChanged = false;
  let parentChanged = false;
  let allExisting = true;
  const lockChanges: { label: string; before: OverwriteLite[]; after: OverwriteLite[] }[] = [];
  const descriptions: string[] = [];
  for (const { item, t, parent } of items) {
    const type = tType(t);
    if (type !== null && isCategory(type) && item.parentId !== undefined) d.blockers.push(`${tLabel(t)} bir kategori; kategori başka bir kategoriye taşınamaz.`);
    const ch = t.kind === 'existing' ? t.ch : null;
    const parts: string[] = [];
    if (!ch) allExisting = false;
    if (!ch || ch.position !== item.position) {
      positionChanged = true;
      parts.push(`sıra ${ch ? `${ch.position} -> ` : ''}${item.position}`);
    }
    if (item.parentId !== undefined && (!ch || compareId(s, item.parentId) !== ch.parentId)) {
      parentChanged = true;
      parts.push(`kategori: ${parent ? parentText(parent) : 'kategorisiz'}`);
    }
    if (item.lockPermissions) parts.push('izin eşitleme');
    descriptions.push(`${tLabel(t)} ${parts.length > 0 ? parts.join(', ') : '(aynı)'}`);
    if (item.lockPermissions) {
      // Discord'un sıralama uç noktası lock_permissions'ı yalnız kanal başka bir kategoriye taşınırken uygular;
      // parentId olmadan istek izinlere dokunmaz. Olmayacak bir eşitlemeyi öngörmek planı hiç "zaten uygun"a düşürmez.
      if (parent === undefined) {
        d.blockers.push(
          `${tLabel(t)}: channel.positions içinde lockPermissions yalnız parentId ile, kanal başka bir kategoriye taşınırken işler; Discord yerinde eşitleme yapmaz. İzinleri kategoriyle eşitlemek için channel.update ile "set": { "lockPermissions": true } kullan.`,
        );
        continue;
      }
      if (!parent) {
        d.blockers.push(`${tLabel(t)}: lockPermissions için kanalın bir kategoriye bağlı olması gerekir.`);
        continue;
      }
      const before = ch ? ch.permissionOverwrites : t.kind === 'new' ? plannedOverwrites(s, t.def) : [];
      const after = overwritesOf(s, parent);
      if (!sameOverwrites(before, after)) lockChanges.push({ label: tLabel(t), before, after });
    }
  }
  d.summary = `Kanal sırası değişiyor: ${listPreview(descriptions)}`;
  if (canDecide(d) && allExisting && !positionChanged && !parentChanged && lockChanges.length === 0) {
    d.noop = true;
    return;
  }
  if (positionChanged) d.facts.push({ kind: 'positions', what: 'channel' });
  if (parentChanged) d.facts.push({ kind: 'channel-move' });
  for (const c of lockChanges) addSetChangeFacts(s, d, c.label, c.before, c.after);
  d.required.push('ManageChannels');
  if (op.items.some((item) => item.lockPermissions)) d.required.push('ManageRoles');
}

// ------------------------------------------------------------------ rol işlemleri

type RoleView = Required<Omit<DesiredRoleFields, 'unicodeEmoji'>> & { unicodeEmoji: string | null };

function roleView(r: RoleInfo): RoleView {
  return { name: r.name, colorHex: r.colorHex, hoist: r.hoist, mentionable: r.mentionable, permissions: r.permissions, unicodeEmoji: r.unicodeEmoji };
}

function plannedRoleView(s: State, def: RoleDef): RoleView {
  const want = desiredRoleFields(def.op);
  return {
    name: def.op.name,
    colorHex: want.colorHex ?? '#000000',
    hoist: want.hoist ?? false,
    mentionable: want.mentionable ?? false,
    permissions: want.permissions ?? s.roles.get(s.everyoneId)?.permissions ?? '0',
    unicodeEmoji: want.unicodeEmoji ?? null,
  };
}

function sameRoleValue(key: keyof DesiredRoleFields, a: unknown, b: unknown): boolean {
  if (key === 'colorHex') return String(a).toLowerCase() === String(b).toLowerCase();
  if (key === 'permissions') return parseBits(a as string) === parseBits(b as string);
  if (key === 'unicodeEmoji') return (a ?? null) === (b ?? null);
  return a === b;
}

const ROLE_FIELD_TR: Record<keyof DesiredRoleFields, string> = {
  name: 'ad',
  colorHex: 'renk',
  hoist: 'ayrı gösterim',
  mentionable: 'etiketlenebilirlik',
  permissions: 'yetkiler',
  unicodeEmoji: 'emoji',
};

/** Rol emojisi yalnız ROLE_ICONS özelliği olan (takviye seviyesi 2) sunucuda kabul edilir. */
function roleIconBlocker(s: State, d: Draft, emoji: string | null | undefined): void {
  if (emoji && !s.snap.guild.features.includes('ROLE_ICONS')) {
    d.blockers.push('Rol emojisi için sunucuda ROLE_ICONS özelliği (takviye seviyesi 2) gerekir; unicodeEmoji kaldırılmalı.');
  }
}

function roleCreate(s: State, d: Draft, op: Op<'role.create'>): void {
  const want = desiredRoleFields(op);
  d.desired = { ...want };
  d.target = { type: 'role', id: null, name: op.name };
  d.summary = `Rol oluştur: @${op.name}`;
  d.rollbackNote = NOTE.createRole;
  d.verification = `@${op.name} rolü${want.permissions !== undefined ? ` yetkileri (${permissionText(parseBits(want.permissions))}) ile` : ''} var olmalı ve botun en yüksek rolünün altında olmalı.`;

  if (canDecide(d)) {
    const match = s.snap.roles.find((r) => !r.isEveryone && roleNameKey(r.name) === roleNameKey(op.name));
    if (match) {
      d.noop = true;
      d.desired['existingId'] = match.id;
      d.target.id = match.id;
      if (op.ref) s.existing.set(op.ref, match.id);
      const view = roleView(match);
      const diffs = (Object.keys(want) as (keyof DesiredRoleFields)[]).filter((k) => k !== 'name' && !sameRoleValue(k, want[k], view[k]));
      d.warnings.push(
        `@${match.name} rolü zaten var (ID ${match.id}); yeniden oluşturulmaz${op.ref ? `, $ref:${op.ref} bu rolü gösterir` : ''}.` +
          (diffs.length > 0 ? ` Mevcut rolün şu ayarları plandakinden farklı: ${diffs.map((k) => ROLE_FIELD_TR[k]).join(', ')}; gerekirse role.update ile düzelt.` : ''),
      );
      return;
    }
  }

  d.facts.push({ kind: 'create', what: 'role' });
  if (want.permissions !== undefined) {
    const bits = parseBits(want.permissions);
    const dangerous = bits & DANGEROUS_BITS;
    if (dangerous !== 0n) d.facts.push({ kind: 'dangerous-grant', subject: `@${op.name}`, bits: dangerous });
    const missing = bits & ~botBits(s, null);
    if (missing !== 0n) d.blockers.push(`Bot kendisinde olmayan yetkileri yeni role veremez: ${permissionText(missing)}.`);
  } else {
    const inherited = parseBits(s.roles.get(s.everyoneId)?.permissions) & DANGEROUS_BITS;
    d.warnings.push(
      `permissions belirtilmedi: Discord yeni role @everyone yetkilerini kopyalar${inherited !== 0n ? ` (yönetim yetkileri dahil: ${permissionText(inherited)})` : ''}; açıkça "permissions": [] yazmak daha güvenli.`,
    );
  }
  if (op.mentionable) d.facts.push({ kind: 'mentionable', on: true });
  roleIconBlocker(s, d, op.unicodeEmoji);
  d.required.push('ManageRoles');
}

function roleUpdate(s: State, d: Draft, op: Op<'role.update'>): void {
  const t = roleTarget(s, op.id);
  const want = desiredRoleFields(op);
  const label = rLabel(t);
  const base = t.kind === 'existing' ? roleView(t.role) : t.kind === 'new' ? plannedRoleView(s, t.def) : null;
  d.desired = { ...want };
  d.target = { type: 'role', id: t.kind === 'existing' ? t.role.id : op.id, name: base?.name ?? null };

  const keys = Object.keys(want) as (keyof DesiredRoleFields)[];
  const changed = new Set<keyof DesiredRoleFields>();
  const current: Record<string, unknown> = {};
  for (const k of keys) {
    if (t.kind === 'existing' && base) current[k] = base[k];
    if (!base || !sameRoleValue(k, want[k], base[k])) changed.add(k);
  }
  d.current = t.kind === 'existing' ? current : null;
  const shown = (changed.size > 0 ? [...changed] : keys).filter((k) => !(k === 'name' && changed.has('name')));
  const head = want.name !== undefined && changed.has('name') ? `Rol yeniden adlandır: ${label} -> @${want.name}` : `Rol güncelle: ${label}`;
  d.summary = shown.length > 0 ? `${head} (${shown.map((k) => ROLE_FIELD_TR[k]).join(', ')})` : head;
  d.verification = `${label} rolünün ${keys.map((k) => ROLE_FIELD_TR[k]).join(', ')} değerleri hedefle aynı olmalı.`;

  if (canDecide(d) && t.kind === 'existing' && changed.size === 0) {
    d.noop = true;
    return;
  }
  if (t.kind === 'existing') {
    if (t.role.isEveryone) {
      if (keys.some((k) => k !== 'permissions')) {
        d.blockers.push('@everyone rolünde yalnız yetkiler değiştirilebilir (ad, renk, ayrı gösterim, etiketlenebilirlik ve emoji değiştirilemez).');
      }
    } else {
      hierarchyBlockers(s, d, t.role, !keys.some((k) => k === 'name' || k === 'unicodeEmoji'));
    }
  }
  if (changed.has('name') || changed.has('colorHex') || changed.has('hoist') || changed.has('unicodeEmoji')) d.facts.push({ kind: 'role-look' });
  if (changed.has('mentionable')) d.facts.push({ kind: 'mentionable', on: want.mentionable === true });
  if (changed.has('unicodeEmoji')) roleIconBlocker(s, d, want.unicodeEmoji);
  if (changed.has('permissions') && want.permissions !== undefined) {
    const { added, removed } = diffBits(parseBits(base?.permissions), parseBits(want.permissions));
    if (added !== 0n) {
      d.facts.push({ kind: 'permission-expansion', subject: label, bits: added });
      const missing = added & ~botBits(s, null);
      if (missing !== 0n) d.blockers.push(`Bot kendisinde olmayan yetkileri role veremez: ${permissionText(missing)}.`);
    }
    const adminRemoved = removed & ADMIN_BITS;
    if (adminRemoved !== 0n && t.kind === 'existing') adminReduction(s, d, `${label} rolünden ${permissionText(adminRemoved)} kaldırılıyor`);
    const otherRemoved = removed & ~ADMIN_BITS;
    if (otherRemoved !== 0n) d.facts.push({ kind: 'permission-restriction', subject: label, bits: otherRemoved });
  }
  d.required.push('ManageRoles');
}

function roleDelete(s: State, d: Draft, op: Op<'role.delete'>): void {
  const role = s.roles.get(op.id);
  const label = role ? (role.isEveryone ? '@everyone' : `@${role.name}`) : op.id;
  d.summary = `Rol sil: ${label}`;
  d.target = { type: 'role', id: op.id, name: role?.name ?? null };
  d.desired = { deleted: true };
  d.reversibility = 'none';
  d.rollbackNote = NOTE.delete;
  d.verification = `${label} rolü sunucuda artık bulunmamalı.`;
  d.facts.push({ kind: 'delete', what: 'role' });
  d.required.push('ManageRoles');
  if (!role) return;
  d.current = { name: role.name, position: role.position, permissions: role.permissions, memberCount: role.memberCount, managed: role.managed };
  if (role.isEveryone) {
    d.blockers.push('@everyone rolü silinemez.');
    return;
  }
  hierarchyBlockers(s, d, role);
  const admin = parseBits(role.permissions) & ADMIN_BITS;
  if (admin !== 0n) adminReduction(s, d, `${permissionText(admin)} yetkisi olan ${label} rolü siliniyor`);
  const ownerRoles = s.snap.owner.roleIds;
  if (ownerRoles === null) d.warnings.push('Sunucu sahibinin rolleri okunamadı; bu rolün sahipte olup olmadığı doğrulanamadı.');
  else if (ownerRoles.includes(role.id)) adminReduction(s, d, `sunucu sahibinin rolü (${label}) siliniyor`);
  if (role.memberCount) d.warnings.push(`${role.memberCount} üyeden bu rol alınacak.`);
  const usedIn = s.snap.channels.filter((c) => c.permissionOverwrites.some((o) => o.id === role.id));
  if (usedIn.length > 0) d.warnings.push(`Rol ${usedIn.length} kanalın izin satırında kullanılıyor; silinince bu satırlar da kalkar: ${listPreview(usedIn.map(chanLabel))}.`);
  if (s.snap.onboarding?.prompts.some((p) => p.options.some((o) => o.roleIds.includes(role.id)))) {
    d.warnings.push('Rol onboarding seçeneklerinde kullanılıyor; silinince o seçenek rol vermez.');
  }
  if (s.snap.autoModRules?.some((r) => r.exemptRoleIds.includes(role.id))) d.warnings.push('Rol otomatik moderasyon muafiyetlerinde kullanılıyor.');
}

function rolePositions(s: State, d: Draft, op: Op<'role.positions'>): void {
  const items = op.items.map((item) => ({ item, t: roleTarget(s, item.id) }));
  const keys = items.map((x) => (x.t.kind === 'existing' ? x.t.role.id : x.item.id));
  const descriptions = items.map(({ item, t }) => `${rLabel(t)} sıra ${t.kind === 'existing' ? `${t.role.position} -> ` : ''}${item.position}`);
  d.summary = `Rol sırası değişiyor: ${listPreview(descriptions)}`;
  d.target = { type: 'positions', id: null, name: 'rol sırası' };
  d.desired = { items: op.items.map((item) => ({ ...item })) };
  d.current = { items: items.flatMap((x) => (x.t.kind === 'existing' ? [{ id: x.t.role.id, position: x.t.role.position }] : [])) };
  d.rollbackNote = NOTE.positions;
  d.verification = 'Listelenen rollerin sıraları hedefle aynı olmalı.';
  if (new Set(keys).size !== keys.length) d.blockers.push('Aynı rol listede birden fazla kez geçiyor.');
  for (const { t } of items) if (t.kind === 'existing' && t.role.isEveryone) d.blockers.push('@everyone rolünün sırası değiştirilemez.');

  const allSame = items.every((x) => x.t.kind === 'existing' && x.t.role.position === x.item.position);
  if (canDecide(d) && allSame) {
    d.noop = true;
    return;
  }
  for (const { item, t } of items) {
    if (t.kind === 'existing' && !t.role.isEveryone) hierarchyBlockers(s, d, t.role, true);
    if (item.position >= s.botTop) {
      d.blockers.push(`${rLabel(t)} sıra ${item.position} değerine konamaz; botun en yüksek rolünün (sıra ${s.botTop}) altında kalmalı.`);
    }
  }
  d.facts.push({ kind: 'positions', what: 'role' });
  d.required.push('ManageRoles');
}

// ------------------------------------------------------------------ mesaj işlemleri

function messageChannelCheck(d: Draft, t: ChanTarget): void {
  const type = tType(t);
  if (type !== null && !isMessageChannel(type)) d.blockers.push(`${tLabel(t)} kanalında doğrudan mesaj işlemi yapılamaz (${typeName(type)}).`);
}

function msgTarget(s: State, t: ChanTarget, messageId: string | undefined, key: string | undefined): MsgTarget {
  if (messageId) {
    if (t.kind !== 'existing') return { kind: 'missing', reason: `Mesaj ${messageId} okunamadı: kanal henüz yok ya da bulunamadı.` };
    const lookup = s.lookups.messages[`${t.ch.id}:${messageId}`];
    if (!lookup) return { kind: 'missing', reason: `Mesaj ${messageId} okunamadı (bot ${chanLabel(t.ch)} kanalını okuyamıyor olabilir).` };
    return lookup.exists ? { kind: 'existing', lookup } : { kind: 'missing', reason: `Mesaj bulunamadı (${messageId}); silinmiş olabilir.` };
  }
  if (!key) return { kind: 'missing', reason: 'messageId ya da key gerekli.' };
  const entry = s.lookups.registry[key];
  if (entry) {
    const lookup = s.lookups.messages[`${entry.channelId}:${entry.messageId}`];
    if (!lookup?.exists) {
      return s.sentKeys.has(key) ? { kind: 'planned' } : { kind: 'missing', reason: `"${key}" için kayıtlı mesaj (${entry.messageId}) artık yok ya da okunamıyor.` };
    }
    if (t.kind !== 'existing' || entry.channelId !== t.ch.id) {
      return { kind: 'missing', reason: `"${key}" mesajı başka bir kanalda (${channelName(s, entry.channelId)}); plandaki channelId ile aynı olmalı.` };
    }
    return { kind: 'existing', lookup };
  }
  return s.sentKeys.has(key) ? { kind: 'planned' } : { kind: 'missing', reason: `"${key}" için kayıtlı mesaj yok; önce message.send ile gönderilmeli.` };
}

function messageRef(op: { key?: string | undefined; messageId?: string | undefined }): string {
  return op.key ? `key: ${op.key}` : `mesaj ${op.messageId ?? '?'}`;
}

function messageSend(s: State, d: Draft, op: Op<'message.send'>): void {
  const t = chanTarget(s, op.channelId);
  const label = tLabel(t);
  const duplicate = s.sentKeys.has(op.key);
  s.sentKeys.set(op.key, op.pin === true);
  const body = messageBody(op, s.rctx.contents);
  const hash = messageContentHash(body);
  d.desired = stripUndefined({ channelId: op.channelId, key: op.key, ...body, contentHash: hash, pin: op.pin === true, allowMentions: op.allowMentions });
  d.target = { type: 'message', id: null, name: op.key };
  d.summary = `Mesaj gönder: ${label} (key: ${op.key}${op.pin ? ', sabitlenecek' : ''})`;
  d.rollbackNote = NOTE.send;
  d.verification = `${label} kanalında "${op.key}" mesajı olmalı, içerik hash'i ${hash.slice(0, 12)} ile başlamalı${op.pin ? ' ve mesaj sabitli olmalı' : ''}.`;
  messageChannelCheck(d, t);
  if (duplicate) d.blockers.push(`"${op.key}" key'i planda iki kez gönderiliyor; her mesaj kendi key'ini kullanmalı.`);
  if (op.contentFile && s.rctx.contents[op.contentFile] === undefined) d.blockers.push(`İçerik dosyası yüklenmemiş: ${op.contentFile}.`);

  const entry = s.lookups.registry[op.key];
  const lookup = entry ? s.lookups.messages[`${entry.channelId}:${entry.messageId}`] : undefined;
  if (entry && lookup?.exists && canDecide(d)) {
    d.target.id = entry.messageId;
    const liveHash = lookup.contentHash ?? entry.contentHash;
    const sameChannel = t.kind === 'existing' && t.ch.id === entry.channelId;
    d.current = { channelId: entry.channelId, messageId: entry.messageId, contentHash: liveHash, pinned: lookup.pinned };
    if (op.pin && !lookup.pinned && liveHash === hash && sameChannel) {
      // Mesaj aynı içerikle zaten gönderilmiş ama sabitli değil (ör. önceki çalıştırmada sabitleme başarısız oldu).
      // Yürütücü ikinci mesaj göndermez, yalnız mevcut mesajı sabitler: plan yeniden çalıştırılınca tamamlanır.
      d.desired = { channelId: op.channelId, key: op.key, contentHash: hash, pinned: true };
      d.summary = `Mesaj sabitle: ${label} (key: ${op.key}; mesaj zaten gönderilmiş, yalnız sabitlenecek)`;
      d.rollbackNote = NOTE.pin;
      d.verification = `${label} kanalındaki "${op.key}" mesajı sabitli olmalı.`;
      d.facts.push({ kind: 'pin', on: true });
      d.required.push('ViewChannel', 'ReadMessageHistory', 'PinMessages');
      d.scope = entry.channelId;
      return;
    }
    d.noop = true;
    if (liveHash !== hash) {
      d.warnings.push(`"${op.key}" mesajı zaten gönderilmiş ama içeriği plandakinden farklı; yeniden gönderilmez. İçeriği güncellemek için message.edit (key: ${op.key}) kullan.`);
    }
    if (!sameChannel) {
      d.warnings.push(`"${op.key}" mesajı başka bir kanalda (${channelName(s, entry.channelId)}); yeni mesaj gönderilmez. Taşımak için eskisini silip yeni bir key kullan.`);
    }
    if (op.pin && !lookup.pinned) d.warnings.push(`"${op.key}" mesajı sabitli değil; sabitlemek için message.pin (key: ${op.key}) ekle.`);
    return;
  }
  if (entry) d.warnings.push(`"${op.key}" için kayıtlı mesaj (${entry.messageId}) artık yok ya da okunamadı; mesaj yeniden gönderilecek.`);
  for (const p of messageLimitProblems(body)) d.blockers.push(`Mesaj sınırı: ${p}.`);
  const everyone = op.allowMentions?.everyone === true;
  d.facts.push({ kind: 'message-send', everyone, roles: op.allowMentions?.roles?.length ?? 0 });
  if (op.pin) d.facts.push({ kind: 'pin', on: true });
  if (!everyone && /@(everyone|here)\b/.test(body.content ?? '')) {
    d.warnings.push('Metinde @everyone/@here geçiyor ama bildirim gitmez (allowMentions.everyone kapalı); bu bilinçli değilse metni düzelt.');
  }
  d.required.push('ViewChannel', 'SendMessages');
  if (body.embeds?.length) d.required.push('EmbedLinks');
  if (op.pin) d.required.push('PinMessages');
  if (everyone) d.required.push('MentionEveryone');
  d.scope = t.kind === 'existing' ? t.ch.id : null;
}

function sameMessageParts(body: MessageBody, lookup: MessageLookup): boolean {
  const cur = normalizeMessage({ content: lookup.content, embeds: lookup.embeds });
  const want = normalizeMessage(body);
  const contentOk = body.content === undefined || cur.content === want.content;
  const embedsOk = body.embeds === undefined || JSON.stringify(cur.embeds) === JSON.stringify(want.embeds);
  return contentOk && embedsOk;
}

function messageEdit(s: State, d: Draft, op: Op<'message.edit'>): void {
  const t = chanTarget(s, op.channelId);
  const label = tLabel(t);
  const mt = msgTarget(s, t, op.messageId, op.key);
  const body = messageBody(op, s.rctx.contents);
  const hash = messageContentHash(body);
  d.desired = { ...body, contentHash: hash };
  d.target = { type: 'message', id: op.messageId ?? (mt.kind === 'existing' ? mt.lookup.messageId : null), name: op.key ?? null };
  d.summary = `Mesaj düzenle: ${label} (${messageRef(op)})`;
  d.rollbackNote = NOTE.edit;
  d.verification = `Mesajın içeriği plandakiyle aynı olmalı (hash ${hash.slice(0, 12)}).`;
  messageChannelCheck(d, t);
  if (op.contentFile && s.rctx.contents[op.contentFile] === undefined) d.blockers.push(`İçerik dosyası yüklenmemiş: ${op.contentFile}.`);
  if (mt.kind === 'missing') d.blockers.push(mt.reason);

  let merged: MessageBody = body;
  if (mt.kind === 'existing') {
    const l = mt.lookup;
    d.current = { messageId: l.messageId, content: l.content, embeds: l.embeds, contentHash: l.contentHash };
    if (!l.authorIsSelf) {
      d.blockers.push(
        'Başka kullanıcının mesajı düzenlenemez (Discord yalnız mesajın sahibine izin verir). İçerik değişecekse bot yeni bir mesaj göndermeli (message.send) ve eskisi sabitten kaldırılmalı.',
      );
    } else if (canDecide(d) && sameMessageParts(body, l)) {
      d.noop = true;
      return;
    }
    merged = { content: body.content ?? l.content ?? undefined, embeds: body.embeds ?? ((l.embeds ?? []) as APIEmbed[]) };
  }
  for (const p of messageLimitProblems(merged)) d.blockers.push(`Mesaj sınırı: ${p}.`);
  d.facts.push({ kind: 'message-edit' });
  d.required.push('ViewChannel', 'ReadMessageHistory');
  if (body.embeds?.length) d.required.push('EmbedLinks');
  d.scope = t.kind === 'existing' ? t.ch.id : null;
}

function messagePin(s: State, d: Draft, op: Op<'message.pin'>): void {
  const t = chanTarget(s, op.channelId);
  const label = tLabel(t);
  const mt = msgTarget(s, t, op.messageId, op.key);
  d.desired = { pinned: true };
  d.target = { type: 'message', id: op.messageId ?? (mt.kind === 'existing' ? mt.lookup.messageId : null), name: op.key ?? null };
  d.summary = `Mesaj sabitle: ${label} (${messageRef(op)})`;
  d.rollbackNote = NOTE.pin;
  d.verification = 'Mesaj sabitlenmiş olmalı.';
  messageChannelCheck(d, t);
  if (mt.kind === 'missing') d.blockers.push(mt.reason);
  if (mt.kind === 'existing') {
    d.current = { pinned: mt.lookup.pinned };
    if (canDecide(d) && mt.lookup.pinned) {
      d.noop = true;
      return;
    }
  }
  if (mt.kind === 'planned' && op.key && s.sentKeys.get(op.key) === true) {
    d.warnings.push(`"${op.key}" mesajı message.send içinde zaten pin: true ile gönderiliyor; ayrı sabitleme gerekmez.`);
  }
  d.facts.push({ kind: 'pin', on: true });
  d.required.push('ViewChannel', 'ReadMessageHistory', 'PinMessages');
  d.scope = t.kind === 'existing' ? t.ch.id : null;
}

function messageUnpin(s: State, d: Draft, op: Op<'message.unpin'>): void {
  const t = chanTarget(s, op.channelId);
  const label = tLabel(t);
  const mt = msgTarget(s, t, op.messageId, undefined);
  d.desired = { pinned: false };
  d.target = { type: 'message', id: op.messageId, name: null };
  d.summary = `Mesajı sabitten kaldır: ${label} (mesaj ${op.messageId})`;
  d.rollbackNote = NOTE.unpin;
  d.verification = 'Mesaj sabitli olmamalı.';
  messageChannelCheck(d, t);
  if (mt.kind === 'missing') d.blockers.push(mt.reason);
  if (mt.kind === 'existing') {
    d.current = { pinned: mt.lookup.pinned };
    if (canDecide(d) && !mt.lookup.pinned) {
      d.noop = true;
      return;
    }
  }
  d.facts.push({ kind: 'pin', on: false });
  d.required.push('ViewChannel', 'ReadMessageHistory', 'PinMessages');
  d.scope = t.kind === 'existing' ? t.ch.id : null;
}

function messageDelete(s: State, d: Draft, op: Op<'message.delete'>): void {
  const t = chanTarget(s, op.channelId);
  const label = tLabel(t);
  const mt = msgTarget(s, t, op.messageId, op.key);
  const own = mt.kind === 'planned' || (mt.kind === 'existing' && mt.lookup.authorIsSelf);
  d.desired = { deleted: true };
  d.target = { type: 'message', id: op.messageId ?? (mt.kind === 'existing' ? mt.lookup.messageId : null), name: op.key ?? null };
  d.summary = `Mesaj sil: ${label} (${messageRef(op)}${mt.kind === 'existing' ? (own ? ', botun mesajı' : ', başka kullanıcının mesajı') : ''})`;
  d.reversibility = 'none';
  d.rollbackNote = NOTE.deleteMessage;
  d.verification = 'Mesaj kanalda artık bulunmamalı.';
  messageChannelCheck(d, t);
  if (mt.kind === 'missing') d.blockers.push(mt.reason);
  if (mt.kind === 'existing') {
    d.current = { messageId: mt.lookup.messageId, authorIsSelf: mt.lookup.authorIsSelf, pinned: mt.lookup.pinned };
    if (mt.lookup.pinned) d.warnings.push('Silinecek mesaj sabitlenmiş.');
  }
  d.facts.push({ kind: 'delete', what: own ? 'own-message' : 'foreign-message' });
  massDeletionFact(s, d);
  d.required.push('ViewChannel', 'ReadMessageHistory');
  if (!own) d.required.push('ManageMessages');
  d.scope = t.kind === 'existing' ? t.ch.id : null;
}

function massDeletionFact(s: State, d: Draft): void {
  if (s.plan.kind === 'change' && s.deleteCount >= MASS_DELETE_LIMIT && s.acks.has('mass-deletion')) {
    d.facts.push({ kind: 'acknowledged', ack: 'mass-deletion', detail: `toplu silme (${s.deleteCount} silme işlemi)` });
  }
}

// ------------------------------------------------------------------ webhook işlemleri

function webhookCreate(s: State, d: Draft, op: Op<'webhook.create'>): void {
  const t = chanTarget(s, op.channelId);
  const label = tLabel(t);
  const type = tType(t);
  d.desired = { channelId: op.channelId, name: op.name };
  d.target = { type: 'webhook', id: null, name: op.name };
  d.summary = `Webhook oluştur: "${op.name}", ${label}`;
  d.rollbackNote = NOTE.createWebhook;
  d.verification = `${label} kanalında "${op.name}" adlı webhook olmalı.`;
  if (type !== null && isCategory(type)) d.blockers.push('Webhook kategoriye eklenemez; bir metin kanalı seçilmeli.');
  if (s.snap.webhooks === null) {
    d.warnings.push('Webhook listesi okunamadı; aynı adlı webhook olup olmadığı kontrol edilemedi.');
  } else if (canDecide(d) && t.kind === 'existing') {
    const match = s.snap.webhooks.find((w) => w.channelId === t.ch.id && w.name === op.name);
    if (match) {
      d.noop = true;
      d.desired['existingId'] = match.id;
      d.target.id = match.id;
      if (op.ref) s.existing.set(op.ref, match.id);
      d.warnings.push(`${label} kanalında "${op.name}" adlı webhook zaten var (ID ${match.id}); yeniden oluşturulmaz.`);
      return;
    }
  }
  d.facts.push({ kind: 'webhook', action: 'create' });
  d.required.push('ManageWebhooks');
  d.scope = t.kind === 'existing' ? t.ch.id : null;
}

function webhookUpdate(s: State, d: Draft, op: Op<'webhook.update'>): void {
  const hook = s.snap.webhooks?.find((w) => w.id === op.id) ?? null;
  const next = op.set.channelId ? chanTarget(s, op.set.channelId) : null;
  const name = hook?.name ?? op.id;
  d.desired = stripUndefined({ name: op.set.name, channelId: op.set.channelId });
  d.current = hook ? stripUndefined({ name: op.set.name !== undefined ? hook.name : undefined, channelId: op.set.channelId ? hook.channelId : undefined }) : null;
  d.target = { type: 'webhook', id: op.id, name: hook?.name ?? null };
  const parts = [op.set.name !== undefined ? `ad: "${op.set.name}"` : '', next ? `kanal: ${tLabel(next)}` : ''].filter(Boolean);
  d.summary = `Webhook güncelle: "${name}" (${parts.join(', ')})`;
  d.verification = `Webhook "${name}" ayarları hedefle aynı olmalı.`;
  if (s.snap.webhooks === null) d.warnings.push('Webhook listesi okunamadı; webhook varlığı doğrulanamadı.');
  else if (!hook) d.blockers.push(`Webhook bulunamadı (${op.id}).`);
  const nextType = next ? tType(next) : null;
  if (nextType !== null && isCategory(nextType)) d.blockers.push('Webhook kategoriye taşınamaz; bir metin kanalı seçilmeli.');
  if (canDecide(d) && hook) {
    const sameName = op.set.name === undefined || op.set.name === hook.name;
    const sameChannel = !op.set.channelId || compareId(s, op.set.channelId) === hook.channelId;
    if (sameName && sameChannel) {
      d.noop = true;
      return;
    }
  }
  d.facts.push({ kind: 'webhook', action: 'update' });
  d.required.push('ManageWebhooks');
  d.scope = hook?.channelId ?? null;
}

function webhookDelete(s: State, d: Draft, op: Op<'webhook.delete'>): void {
  const hook = s.snap.webhooks?.find((w) => w.id === op.id) ?? null;
  d.desired = { deleted: true };
  d.current = hook ? { name: hook.name, channelId: hook.channelId, type: hook.typeName } : null;
  d.target = { type: 'webhook', id: op.id, name: hook?.name ?? null };
  d.summary = `Webhook sil: "${hook?.name ?? op.id}"${hook?.channelName ? `, #${hook.channelName}` : ''}`;
  d.reversibility = 'none';
  d.rollbackNote = NOTE.deleteWebhook;
  d.verification = 'Webhook sunucuda artık bulunmamalı.';
  if (s.snap.webhooks === null) d.warnings.push('Webhook listesi okunamadı; webhook varlığı doğrulanamadı.');
  else if (!hook) d.blockers.push(`Webhook bulunamadı (${op.id}).`);
  if (hook?.type === 2) d.warnings.push('Bu webhook bir kanal takibi; silinince takip edilen kanalın duyuruları gelmez.');
  d.facts.push({ kind: 'delete', what: 'webhook' });
  massDeletionFact(s, d);
  d.required.push('ManageWebhooks');
  d.scope = hook?.channelId ?? null;
}

// ------------------------------------------------------------------ sunucu ayarları

const GUILD_TR: Record<keyof DesiredGuildFields, string> = {
  name: 'sunucu adı',
  description: 'açıklama',
  systemChannelId: 'sistem mesajları kanalı',
  systemChannelFlags: 'sistem mesajı ayarları',
  rulesChannelId: 'kurallar kanalı',
  publicUpdatesChannelId: 'topluluk güncellemeleri kanalı',
  safetyAlertsChannelId: 'güvenlik uyarıları kanalı',
  afkChannelId: 'AFK kanalı',
  afkTimeout: 'AFK süresi',
  verificationLevel: 'doğrulama seviyesi',
  explicitContentFilter: 'müstehcen içerik filtresi',
  defaultMessageNotifications: 'varsayılan bildirim ayarı',
  preferredLocale: 'sunucu dili',
  features: 'sunucu özellikleri',
};

function guildChangeText(s: State, key: keyof DesiredGuildFields, cur: unknown, want: unknown): string {
  const label = GUILD_TR[key];
  if ((GUILD_CHANNEL_FIELDS as readonly string[]).includes(key)) {
    const target = typeof want === 'string' ? tLabel(chanTarget(s, want)) : '(yok)';
    return `${label} ${channelName(s, typeof cur === 'string' ? cur : null)} -> ${target}`;
  }
  if (key === 'features' || key === 'description') return label;
  return `${label} ${String(cur)} -> ${String(want)}`;
}

function guildUpdate(s: State, d: Draft, op: Op<'guild.update'>): void {
  const g = s.snap.guild;
  const want = desiredGuildFields(op, s.rctx);
  const all: Required<DesiredGuildFields> = {
    name: g.name,
    description: g.description,
    systemChannelId: g.systemChannelId,
    systemChannelFlags: g.systemChannelFlags,
    rulesChannelId: g.rulesChannelId,
    publicUpdatesChannelId: g.publicUpdatesChannelId,
    safetyAlertsChannelId: g.safetyAlertsChannelId,
    afkChannelId: g.afkChannelId,
    afkTimeout: g.afkTimeout,
    verificationLevel: g.verificationLevel,
    explicitContentFilter: g.explicitContentFilter,
    defaultMessageNotifications: g.defaultMessageNotifications,
    preferredLocale: g.preferredLocale,
    features: [...g.features].sort(),
  };
  const keys = Object.keys(want) as (keyof DesiredGuildFields)[];
  const changed: (keyof DesiredGuildFields)[] = [];
  const current: Record<string, unknown> = {};
  for (const k of keys) {
    current[k] = all[k];
    const target = compareId(s, want[k]);
    const same =
      k === 'features'
        ? JSON.stringify(target) === JSON.stringify(all.features)
        : k === 'description'
          ? (target ?? '') === (all.description ?? '')
          : target === all[k];
    if (!same) changed.push(k);
  }
  d.current = current;
  d.desired = { ...want };
  d.target = { type: 'guild', id: g.id, name: g.name };
  d.summary = `Sunucu ayarları: ${(changed.length > 0 ? changed : keys).map((k) => guildChangeText(s, k, all[k], want[k])).join(', ')}`;
  d.verification = `Sunucu ayarları hedefle aynı olmalı: ${keys.map((k) => GUILD_TR[k]).join(', ')}.`;
  d.rollbackNote = NOTE.guild;
  for (const f of GUILD_CHANNEL_FIELDS) {
    const value = op.set[f];
    if (!value) continue;
    const t = chanTarget(s, value);
    const type = tType(t);
    const voice = f === 'afkChannelId';
    const fits = voice ? type === ChannelType.GuildVoice : type === ChannelType.GuildText || type === ChannelType.GuildAnnouncement;
    if (type !== null && !fits) d.blockers.push(`${GUILD_TR[f]}: ${tLabel(t)} ${voice ? 'ses' : 'metin ya da duyuru'} kanalı olmalı.`);
  }
  if (canDecide(d) && changed.length === 0) {
    d.noop = true;
    return;
  }

  for (const k of changed) {
    if (k === 'verificationLevel' || k === 'explicitContentFilter') {
      d.facts.push({ kind: 'guild-safety', label: GUILD_TR[k], from: all[k], to: want[k] ?? all[k] });
    } else if (k === 'features') {
      const next = want.features ?? [];
      const added = next.filter((f) => !all.features.includes(f));
      const removed = all.features.filter((f) => !next.includes(f));
      d.facts.push({ kind: 'guild-features', added, removed });
      d.rollbackNote = NOTE.features;
      if (s.acks.has('community-settings')) {
        d.facts.push({ kind: 'acknowledged', ack: 'community-settings', detail: 'sunucu özellikleri değişiyor' });
        d.warnings.push(
          'Sunucu özellikleri değişiyor; "community-settings" onayıyla izin verildi. Discord bu değişiklikle bağlı ayarları (kurallar ve duyuru kanalı, bildirimler) kendisi değiştirebilir.',
        );
      } else {
        d.blockers.push('Sunucu özellikleri (features) değişikliği varsayılan olarak engellidir; bilinçli olarak yapılacaksa plana "acknowledge": ["community-settings"] eklenmeli.');
      }
      if (added.includes('COMMUNITY')) {
        s.communityPlanned = true;
        const missing = [
          (want.rulesChannelId !== undefined ? want.rulesChannelId : all.rulesChannelId) ? '' : 'kurallar kanalı',
          (want.publicUpdatesChannelId !== undefined ? want.publicUpdatesChannelId : all.publicUpdatesChannelId) ? '' : 'topluluk güncellemeleri kanalı',
          (want.verificationLevel ?? all.verificationLevel) >= 1 ? '' : 'doğrulama seviyesi en az 1',
          (want.explicitContentFilter ?? all.explicitContentFilter) === 2 ? '' : 'müstehcen içerik filtresi tüm üyeler (2)',
        ].filter(Boolean);
        if (missing.length > 0) d.blockers.push(`Topluluk özelliğini açmak için şunlar gerekli: ${missing.join(', ')}.`);
      }
    } else {
      d.facts.push({ kind: 'guild-field', label: GUILD_TR[k] });
    }
  }
  d.required.push('ManageGuild');
}

/** Discord çoktan seçmeli onboarding sorusu sınırı (13 reddedildi; açılır listede 13 ve 15 kabul edildi). */
export const ONBOARDING_MULTIPLE_CHOICE_MAX = 12;

function onboardingSet(s: State, d: Draft, op: Op<'onboarding.set'>): void {
  const prompts = op.prompts ?? [];
  const ob = s.snap.onboarding;
  d.desired = stripUndefined({ enabled: op.enabled, mode: op.mode, defaultChannelIds: op.defaultChannelIds, prompts: op.prompts });
  d.current = ob ? { enabled: ob.enabled, mode: ob.mode, defaultChannelIds: ob.defaultChannelIds, prompts: ob.prompts } : null;
  d.target = { type: 'onboarding', id: s.snap.guild.id, name: 'onboarding' };
  const state = op.enabled === undefined ? '' : op.enabled ? ', açık' : ', kapalı';
  d.summary = `Onboarding ayarla: ${prompts.length} soru${op.defaultChannelIds ? `, ${op.defaultChannelIds.length} varsayılan kanal` : ''}${state}`;
  d.rollbackNote = NOTE.onboarding;
  d.verification = 'Onboarding soruları, seçenekleri ve varsayılan kanalları hedefle aynı olmalı.';
  if (!s.snap.guild.isCommunity && !s.communityPlanned) d.blockers.push('Onboarding yalnız Topluluk (Community) sunucularında kullanılabilir; önce Topluluk özelliği açılmalı.');
  if (!ob) d.warnings.push('Mevcut onboarding ayarı okunamadı; önceki durum uygulama anında okunur.');
  for (const p of prompts) {
    // Canlı sunucuda öğrenildi (2026-11-16): Discord çoktan seçmeli soruda 13 seçeneği "Too many options" diye reddetti.
    if (p.type === 'multiple-choice' && p.options.length > ONBOARDING_MULTIPLE_CHOICE_MAX) {
      d.blockers.push(
        `"${p.title}" sorusunda ${p.options.length} seçenek var; Discord çoktan seçmeli soruda en fazla ${ONBOARDING_MULTIPLE_CHOICE_MAX} seçenek kabul ediyor. Soruyu "dropdown" yap ya da seçenekleri böl.`,
      );
    }
    for (const option of p.options) {
      for (const id of option.roleIds) {
        const t = roleTarget(s, id);
        const label = rLabel(t);
        let bits = 0n;
        if (t.kind === 'existing') {
          if (t.role.isEveryone) d.blockers.push(`Onboarding seçeneği "${option.title}" @everyone veremez.`);
          if (t.role.managed) d.blockers.push(`Onboarding seçeneği "${option.title}" entegrasyona bağlı ${label} rolünü veremez.`);
          bits = parseBits(t.role.permissions) & DANGEROUS_BITS;
        } else if (t.kind === 'new') {
          bits = parseBits(plannedRoleView(s, t.def).permissions) & DANGEROUS_BITS;
        }
        if (bits !== 0n) {
          d.blockers.push(
            `Onboarding seçeneği "${option.title}" ${label} rolünü veriyor ama bu rolde yönetim yetkisi var (${permissionText(bits)}); kendi kendine alınan rollerle yetki verilemez.`,
          );
        }
      }
    }
  }
  const defaults = op.defaultChannelIds?.length ?? ob?.defaultChannelIds.length ?? 0;
  if (op.enabled === true && defaults < 7) {
    d.warnings.push('Discord onboarding açıkken en az 7 varsayılan kanal ister (en az 5 tanesinde @everyone mesaj gönderebilmeli); aksi halde istek reddedilebilir.');
  }
  d.facts.push({ kind: 'onboarding' });
  d.required.push('ManageGuild', 'ManageRoles');
}

function welcomeScreenSet(s: State, d: Draft, op: Op<'welcome-screen.set'>): void {
  const ws = s.snap.welcomeScreen;
  const channels = op.welcomeChannels ?? [];
  d.desired = stripUndefined({ enabled: op.enabled, description: op.description, welcomeChannels: op.welcomeChannels });
  d.current = ws ? { description: ws.description, welcomeChannels: ws.welcomeChannels } : null;
  d.target = { type: 'welcome-screen', id: s.snap.guild.id, name: 'karşılama ekranı' };
  const state = op.enabled === undefined ? '' : op.enabled ? ', açık' : ', kapalı';
  d.summary = `Karşılama ekranı ayarla: ${channels.length} kanal${state}`;
  d.rollbackNote = NOTE.welcome;
  d.verification = 'Karşılama ekranının açıklaması ve kanalları hedefle aynı olmalı.';
  if (!s.snap.guild.isCommunity && !s.communityPlanned) d.blockers.push('Karşılama ekranı yalnız Topluluk (Community) sunucularında kullanılabilir.');
  for (const w of channels) {
    const t = chanTarget(s, w.channelId);
    const type = tType(t);
    if (type !== null && (isCategory(type) || isVoiceLike(type))) d.blockers.push(`${tLabel(t)} karşılama ekranında gösterilemez; metin kanalı olmalı.`);
  }
  d.facts.push({ kind: 'welcome-screen' });
  d.required.push('ManageGuild');
}

// ------------------------------------------------------------------ plan düzeyi

function changesPermissions(op: Operation): boolean {
  if (PERMISSION_OPS.has(op.op)) return true;
  if (op.op === 'role.update') return op.set.permissions !== undefined;
  if (op.op === 'channel.update') return op.set.lockPermissions === true;
  if (op.op === 'channel.positions') return op.items.some((item) => item.lockPermissions === true);
  return false;
}

function packagingProblems(s: State, ops: readonly OpAnalysis[]): void {
  if (s.plan.kind !== 'change') return;
  const active = ops.filter((o) => !o.noop);
  const nums = (list: readonly OpAnalysis[]): string => list.map((o) => o.index + 1).join(', ');
  const split = (pred: (o: OpAnalysis) => boolean): [OpAnalysis[], OpAnalysis[]] => [active.filter(pred), active.filter((o) => !pred(o))];

  const [high, notHigh] = split((o) => o.risk === 'high');
  if (high.length > 0 && notHigh.length > 0) {
    s.problems.push(`Yüksek riskli işlemler ayrı bir plana alınmalı: yüksek riskli işlemler (${nums(high)}) diğerleriyle (${nums(notHigh)}) aynı planda.`);
  }
  const [deletes, others] = split((o) => DELETE_OPS.has(o.op.op));
  if (deletes.length > 0 && others.length > 0) {
    s.problems.push(`Silme işlemleri ayrı onay paketi ister: silme işlemleri (${nums(deletes)}) diğerleriyle (${nums(others)}) aynı planda.`);
  }
  const [perms, nonPerms] = split((o) => changesPermissions(o.op));
  if (perms.length >= 3 && nonPerms.length > 0) {
    s.problems.push(`Toplu yetki değişikliği ayrı paket ister: ${perms.length} yetki işlemi (${nums(perms)}) diğer işlemlerle (${nums(nonPerms)}) aynı planda.`);
  }
  if (s.deleteCount >= MASS_DELETE_LIMIT && !s.acks.has('mass-deletion')) {
    s.problems.push(
      `Planda ${s.deleteCount} silme işlemi var; ${MASS_DELETE_LIMIT} ve üzeri silme toplu silme sayılır, bilinçli olarak yapılacaksa plana "acknowledge": ["mass-deletion"] eklenmeli.`,
    );
  }
}

function newDraft(op: Operation): Draft {
  return {
    summary: op.op,
    target: { type: 'guild', id: null, name: null },
    current: null,
    desired: {},
    noop: false,
    structural: false,
    facts: [],
    required: [],
    scope: null,
    blockers: [],
    warnings: [],
    reversibility: 'full',
    rollbackNote: NOTE.update,
    verification: '',
  };
}

function finish(s: State, d: Draft, op: Operation, index: number): OpAnalysis {
  const required = [...new Set(d.required)];
  if (!d.noop) {
    const bits = botBits(s, d.scope);
    const missing = required.filter((name) => !has(bits, P[name]));
    if (missing.length > 0) {
      const ch = d.scope ? s.channels.get(d.scope) : undefined;
      d.blockers.push(`Botun ${ch ? `${chanLabel(ch)} kanalında` : 'sunucu genelinde'} şu yetkisi yok: ${missing.map(labelOf).join(', ')}.`);
    }
  }
  const { risk, reasons } = d.noop ? { risk: 'low' as const, reasons: [NOOP_REASON] } : assessRisk(d.facts);
  return {
    index,
    op,
    summary: d.summary,
    target: d.target,
    current: d.current,
    desired: d.desired,
    noop: d.noop,
    risk,
    riskReasons: reasons,
    requiredPermissions: required,
    blockers: [...new Set(d.blockers)],
    warnings: [...new Set(d.warnings)],
    reversibility: d.noop ? 'full' : d.reversibility,
    rollbackNote: d.noop ? NOTE.noop : d.rollbackNote,
    verification: d.verification,
  };
}

function analyzeOp(s: State, op: Operation, index: number): OpAnalysis {
  const d = newDraft(op);
  checkUses(s, d, op, index);
  switch (op.op) {
    case 'channel.create':
      channelCreate(s, d, op);
      break;
    case 'channel.update':
      channelUpdate(s, d, op);
      break;
    case 'channel.delete':
      channelDelete(s, d, op);
      massDeletionFact(s, d);
      break;
    case 'overwrite.set':
      overwriteSet(s, d, op);
      break;
    case 'overwrite.delete':
      overwriteDelete(s, d, op);
      break;
    case 'channel.positions':
      channelPositions(s, d, op);
      break;
    case 'role.create':
      roleCreate(s, d, op);
      break;
    case 'role.update':
      roleUpdate(s, d, op);
      break;
    case 'role.delete':
      roleDelete(s, d, op);
      massDeletionFact(s, d);
      break;
    case 'role.positions':
      rolePositions(s, d, op);
      break;
    case 'message.send':
      messageSend(s, d, op);
      break;
    case 'message.edit':
      messageEdit(s, d, op);
      break;
    case 'message.pin':
      messagePin(s, d, op);
      break;
    case 'message.unpin':
      messageUnpin(s, d, op);
      break;
    case 'message.delete':
      messageDelete(s, d, op);
      break;
    case 'webhook.create':
      webhookCreate(s, d, op);
      break;
    case 'webhook.update':
      webhookUpdate(s, d, op);
      break;
    case 'webhook.delete':
      webhookDelete(s, d, op);
      break;
    case 'guild.update':
      guildUpdate(s, d, op);
      break;
    case 'onboarding.set':
      onboardingSet(s, d, op);
      break;
    case 'welcome-screen.set':
      welcomeScreenSet(s, d, op);
      break;
  }
  registerDef(s, op, index);
  return finish(s, d, op, index);
}

/** Planın kuru çalıştırması: hiçbir istek göndermez, her işlemi canlı durumla karşılaştırır. */
export function analyzePlan(bundle: PlanBundle, snapshot: Snapshot, lookups: PlanLookups, now: Date = new Date()): DryRunResult {
  const plan = bundle.plan;
  const s: State = {
    plan,
    snap: snapshot,
    lookups,
    rctx: { refs: {}, everyoneRoleId: snapshot.guild.id, contents: bundle.contents },
    everyoneId: snapshot.guild.id,
    botAdmin: snapshot.bot.isAdministrator,
    botTop: snapshot.bot.highestRole?.position ?? 0,
    botRank: snapshot.bot.highestRole?.rank ?? Number.MAX_SAFE_INTEGER,
    channels: new Map(snapshot.channels.map((c) => [c.id, c])),
    roles: new Map(snapshot.roles.map((r) => [r.id, r])),
    allDefs: new Map(),
    defs: new Map(),
    existing: new Map(),
    sentKeys: new Map(),
    nameEdits: new Map(),
    acks: new Set(plan.acknowledge),
    deleteCount: plan.operations.filter((op) => DELETE_OPS.has(op.op)).length,
    deletedChannels: new Set(plan.operations.flatMap((op) => (op.op === 'channel.delete' ? [op.id] : []))),
    communityPlanned: false,
    problems: [],
  };

  if (plan.guildId !== snapshot.guild.id) {
    s.problems.push(`Plan başka bir sunucu için yazılmış: plandaki guildId ${plan.guildId}, bağlı sunucu ${snapshot.guild.name} (${snapshot.guild.id}).`);
  }
  if (plan.kind === 'rollback' && !plan.rollbackOf) s.problems.push('Geri alma planında rollbackOf (geri alınan çalıştırmanın runId değeri) zorunlu.');
  plan.operations.forEach((op, i) => {
    const ref = refOf(op);
    if (!ref) return;
    const first = s.allDefs.get(ref);
    if (first === undefined) s.allDefs.set(ref, i);
    else s.problems.push(`İşlem ${i + 1} (operations[${i}].ref): ref adı "${ref}" daha önce işlem ${first + 1} içinde tanımlandı; ref adları tekil olmalı.`);
  });

  const ops = plan.operations.map((op, i) => analyzeOp(s, op, i));
  packagingProblems(s, ops);

  const active = ops.filter((o) => !o.noop);
  const totals = {
    ops: ops.length,
    noop: ops.length - active.length,
    low: active.filter((o) => o.risk === 'low').length,
    medium: active.filter((o) => o.risk === 'medium').length,
    high: active.filter((o) => o.risk === 'high').length,
    blocked: ops.filter((o) => o.blockers.length > 0).length,
  };
  return {
    schemaVersion: 1,
    planId: plan.id,
    planTitle: plan.title,
    planFile: bundle.file,
    planHash: bundle.hash,
    confirmCode: bundle.hash.slice(0, 8),
    guildId: snapshot.guild.id,
    guildName: snapshot.guild.name,
    createdAt: isoLocal(now),
    stateFingerprint: computeStateFingerprint(bundle, snapshot, lookups),
    ops,
    totals,
    highRisk: totals.high > 0,
    problems: s.problems,
    valid: s.problems.length === 0 && totals.blocked === 0,
  };
}
