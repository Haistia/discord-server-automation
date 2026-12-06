import type { APIMessage } from 'discord.js';
import type { DiscordApi } from '../discord/api.ts';
import { isCategory, isVoiceLike, typeName } from '../discord/channelTypes.ts';
import { describeError, isDiscordError } from '../discord/errors.ts';
import { bitsToNames, diffBits, labelOf, parseBits } from '../discord/permissions.ts';
import { channelPath } from '../inventory/inspector.ts';
import type { ChannelInfo, PermissionOverwriteInfo, RoleInfo, Snapshot } from '../inventory/types.ts';
import { roleNameKey } from '../planner/analyze.ts';
import {
  desiredChannelCreate,
  desiredChannelFields,
  desiredGuildFields,
  desiredOverwrite,
  desiredRoleFields,
  messageBody,
  normalizeMessage,
  requireId,
  resolveId,
  resolveTarget,
  type DesiredChannelFields,
  type DesiredGuildFields,
  type DesiredOverwrite,
  type DesiredRoleFields,
  type ResolveCtx,
} from '../planner/desired.ts';
import { isRef, type Operation } from '../planner/schema.ts';
import type { PlanBundle, RunJournal, RunStep, ValidationCheck, ValidationReport } from '../planner/types.ts';
import type { MessageRegistry } from '../state/messageRegistry.ts';
import { isoLocal, stableStringify } from '../util/fs.ts';

/**
 * Doğrulama motoru. Uygulamadan (ya da geri almadan) sonra canlı durumu yeniden okur ve her
 * adımın gerçekten gerçekleştiğini kanıtlar; Discord'un 200 yanıtı tek başına kanıt sayılmaz.
 * Hedef değerler planlayıcı ve yürütücüyle aynı kaynaktan (desired.ts) hesaplanır.
 *
 * - Her adım için tek bir ValidationCheck üretilir; bir kontrolün hatası raporu durdurmaz.
 * - Başarısız ya da çalıştırılmamış adımlar başarısız kontrol sayılır: yarım kalan bir
 *   çalıştırma hiçbir zaman "tamam" görünmez.
 * - Aynı çalıştırmada bir alanı sonradan yeniden değiştiren (ya da nesneyi silen) bir adım varsa
 *   önceki adımda o alan karşılaştırılmaz; son hâli sonraki adımda doğrulanır ve notta yazılır.
 * - Konum işlemlerinde Discord konumları yeniden numaralandırabildiği için göreli sıra karşılaştırılır.
 * - Başka kullanıcıların mesaj içeriği rapora yazılmaz; yalnız botun kendi mesajı karşılaştırılır.
 */

export interface ValidateParams {
  api: DiscordApi;
  journal: RunJournal;
  /** Uygulamadan sonra alınmış taze anlık görüntü. */
  snapshot: Snapshot;
  registry: MessageRegistry;
  /** contentFile / descriptionFile yolu -> metin (mesaj içeriğini karşılaştırmak için). */
  contents?: Record<string, string>;
}

type Op<K extends Operation['op']> = Extract<Operation, { op: K }>;
type MessageOp = Op<'message.send'> | Op<'message.edit'> | Op<'message.pin'> | Op<'message.unpin'> | Op<'message.delete'>;
type CreateOp = Op<'channel.create'> | Op<'role.create'> | Op<'webhook.create'>;
type SyncOp = Exclude<Operation, MessageOp>;

/** Tek bir alanın karşılaştırması. Bir adımın kontrolü bunlardan oluşur. */
interface Fact {
  /** Üzerine yazma tespiti için hiyerarşik anahtar: "ch:<id>:name", "ch:<id>:ow:<hedef>", "role:<id>" ... */
  key: string;
  /** expected / actual nesnesindeki alan adı. */
  field: string;
  /** Notlarda kullanılan Türkçe ad. */
  label: string;
  expected: unknown;
  actual: unknown;
  ok: boolean;
  note: string | null;
}

/** applied: uygulandı, noop: zaten hedefteydi, plan: çalıştırma yok, plan canlı durumla karşılaştırılıyor. */
type Mode = 'applied' | 'noop' | 'plan';

interface Item {
  /** Çalışma sırası (journal.steps / plan.operations içindeki konum). */
  pos: number;
  /** Plandaki sıra (kullanıcıya gösterilen). */
  index: number;
  summary: string;
  op: Operation;
  step: RunStep | null;
  /** null: adım uygulanmadı (failed / not-run). */
  mode: Mode | null;
}

interface Env {
  snap: Snapshot;
  /** refs yerel bir kopyadır; plan modunda bulunan nesneler buraya eklenir. */
  rc: ResolveCtx;
  api: DiscordApi | null;
  registry: MessageRegistry | null;
  /** Uygulanan adımların değiştirdiği anahtarlar, çalışma sırasıyla. */
  touches: { pos: number; index: number; keys: string[] }[];
  /** Oluşturma adımlarının işaret ettiği nesne ID'si (pos -> id). */
  located: Map<number, string | null>;
}

interface StepCtx {
  env: Env;
  pos: number;
  index: number;
  summary: string;
  step: RunStep | null;
  mode: Mode;
}

// ------------------------------------------------------------------ giriş noktaları

/** Bir çalıştırma kaydının (apply ya da rollback) her adımını canlı durumla doğrular. */
export async function validateRun(p: ValidateParams): Promise<ValidationReport> {
  const { journal, snapshot } = p;
  const env = makeEnv(snapshot, { refs: { ...journal.refs }, everyoneRoleId: journal.guildId, contents: p.contents ?? {} }, p.api, p.registry);
  const items = journal.steps.map(
    (step, pos): Item => ({
      pos,
      index: step.index,
      summary: step.summary,
      op: step.op,
      step,
      mode: step.status === 'applied' ? 'applied' : step.status === 'skipped-noop' ? 'noop' : null,
    }),
  );
  const guard = guildMismatch(journal.guildId, snapshot, p.api);
  if (!guard) prepare(items, env);
  const checks: ValidationCheck[] = [];
  for (const it of items) {
    if (guard) {
      checks.push(errorCheck(it, guard));
    } else if (it.mode === null) {
      checks.push(notApplied(it));
    } else {
      const sc = ctxOf(it, it.mode, env);
      try {
        const facts = isMessageOp(it.op) ? await messageFacts(it.op, sc) : syncFacts(it.op, sc);
        checks.push(assemble(sc, facts));
      } catch (err) {
        checks.push(errorCheck(it, describeError(err)));
      }
    }
  }
  return finish(checks);
}

/**
 * Çalıştırma olmadan: canlı durum planın her işleminin hedefiyle zaten aynı mı?
 * Oluşturma işlemleri refs'ten ya da ad/tür/kategori eşleşmesiyle bulunur.
 * Mesaj işlemleri bu modda kontrol edilmez (mesaj ID'si çalıştırma kaydında) ve geçmiş sayılmaz.
 */
export function validateStateAgainstPlan(bundle: PlanBundle, snapshot: Snapshot, refs: Record<string, string>): ValidationReport {
  const guildId = bundle.plan.guildId;
  const env = makeEnv(snapshot, { refs: { ...refs }, everyoneRoleId: guildId, contents: bundle.contents }, null, null);
  const items = bundle.plan.operations.map(
    (op, pos): Item => ({ pos, index: pos, summary: planSummary(op, snapshot), op, step: null, mode: 'plan' }),
  );
  const guard = guildMismatch(guildId, snapshot, null);
  if (!guard) prepare(items, env);
  const checks = items.map((it): ValidationCheck => {
    if (guard) return errorCheck(it, guard);
    const sc = ctxOf(it, 'plan', env);
    try {
      return assemble(sc, isMessageOp(it.op) ? [notCheckedFact(sc)] : syncFacts(it.op, sc));
    } catch (err) {
      return errorCheck(it, describeError(err));
    }
  });
  return finish(checks);
}

// ------------------------------------------------------------------ çerçeve

function makeEnv(snap: Snapshot, rc: ResolveCtx, api: DiscordApi | null, registry: MessageRegistry | null): Env {
  return { snap, rc, api, registry, touches: [], located: new Map() };
}

function ctxOf(it: Item, mode: Mode, env: Env): StepCtx {
  return { env, pos: it.pos, index: it.index, summary: it.summary, step: it.step, mode };
}

function finish(checks: ValidationCheck[]): ValidationReport {
  return { checkedAt: isoLocal(), ok: checks.length > 0 && checks.every((c) => c.ok), checks };
}

function errorCheck(it: Item, note: string): ValidationCheck {
  return { index: it.index, summary: it.summary, ok: false, expected: null, actual: null, note };
}

function notApplied(it: Item): ValidationCheck {
  const status = it.step?.status ?? 'not-run';
  const error = it.step?.error ?? null;
  const note =
    status === 'failed'
      ? `Adım başarısız oldu, bu değişiklik uygulanmadı${error ? `: ${error}` : ''}`
      : 'Adım çalıştırılmadı, bu değişiklik uygulanmadı';
  return { index: it.index, summary: it.summary, ok: false, expected: { status: 'applied' }, actual: { status, error }, note };
}

function guildMismatch(guildId: string, snap: Snapshot, api: DiscordApi | null): string | null {
  const other = [snap.guild.id, api?.guildId].find((id) => id !== undefined && id !== guildId);
  return other ? `Doğrulama yapılmadı: okunan durum başka bir sunucuya ait (${other}), beklenen sunucu ${guildId}` : null;
}

function isMessageOp(op: Operation): op is MessageOp {
  return op.op === 'message.send' || op.op === 'message.edit' || op.op === 'message.pin' || op.op === 'message.unpin' || op.op === 'message.delete';
}

/**
 * Ön geçiş: oluşturulan nesneleri bulur (plan modunda refs'i doldurur) ve her adımın
 * değiştirdiği anahtarları çıkarır; böylece sonradan üzerine yazılan alanlar bilinir.
 */
function prepare(items: Item[], env: Env): void {
  for (const it of items) {
    if (it.mode === null) continue;
    const sc = ctxOf(it, it.mode, env);
    try {
      if (it.op.op === 'channel.create' || it.op.op === 'role.create' || it.op.op === 'webhook.create') env.located.set(it.pos, locate(it.op, sc));
      env.touches.push({ pos: it.pos, index: it.index, keys: touchKeys(it.op, sc) });
    } catch {
      // Çözülemeyen referans: bu adımın kendi kontrolü hatayı ayrıca raporlar.
    }
  }
}

function locate(op: CreateOp, sc: StepCtx): string | null {
  const refs = sc.env.rc.refs;
  let id = sc.step?.createdId ?? (op.ref ? refs[op.ref] : undefined) ?? null;
  if (!id && sc.mode !== 'applied') id = findExisting(op, sc.env);
  if (id && op.ref && !refs[op.ref]) refs[op.ref] = id;
  return id;
}

/** Zaten var olan nesneyi kimliğiyle bulur (noop ve plan modu için). */
function findExisting(op: CreateOp, env: Env): string | null {
  const { snap, rc } = env;
  switch (op.op) {
    case 'channel.create': {
      const d = desiredChannelCreate(op, rc);
      return snap.channels.find((c) => c.type === d.type && c.name === d.name && c.parentId === d.parentId)?.id ?? null;
    }
    case 'role.create':
      // Planlayıcının "zaten var" kuralıyla aynı: harf ve Türkçe I/İ/ı farkı gözetilmez.
      return snap.roles.find((r) => !r.isEveryone && roleNameKey(r.name) === roleNameKey(op.name))?.id ?? null;
    case 'webhook.create': {
      const channelId = resolveId(rc, op.channelId);
      return snap.webhooks?.find((w) => w.name === op.name && w.channelId === channelId)?.id ?? null;
    }
  }
}

function setKeys(prefix: string, obj: object, skip: readonly string[] = []): string[] {
  return Object.entries(obj as Record<string, unknown>)
    .filter(([k, v]) => v !== undefined && !skip.includes(k))
    .map(([k]) => `${prefix}:${k}`);
}

/** Bu adımın değiştirdiği anahtarlar (fact anahtarlarıyla aynı biçim). Oluşturmalar yeni nesnedir, anahtar üretmez. */
function touchKeys(op: Operation, sc: StepCtx): string[] {
  const rc = sc.env.rc;
  switch (op.op) {
    case 'channel.update': {
      const id = requireId(rc, op.id);
      // lockPermissions kategori değişmese de izinleri yeniden yazar (yerinde eşitleme).
      return [...setKeys(`ch:${id}`, op.set, ['lockPermissions']), ...(op.set.lockPermissions ? [`ch:${id}:ow`] : [])];
    }
    case 'channel.delete':
      return [`ch:${op.id}`];
    case 'overwrite.set':
    case 'overwrite.delete':
      return [`ch:${requireId(rc, op.channelId)}:ow:${resolveTarget(rc, op.target) ?? op.target}`];
    case 'channel.positions':
      return op.items.flatMap((item) => {
        const k = `ch:${requireId(rc, item.id)}`;
        return [`${k}:position`, ...(item.parentId !== undefined ? [`${k}:parentId`] : []), ...(item.lockPermissions && item.parentId ? [`${k}:ow`] : [])];
      });
    case 'role.update':
      return setKeys(`role:${requireId(rc, op.id)}`, desiredRoleFields(op));
    case 'role.delete':
      return [`role:${op.id}`];
    case 'role.positions':
      return op.items.map((item) => `role:${requireId(rc, item.id)}:position`);
    case 'webhook.update':
      return setKeys(`wh:${op.id}`, op.set);
    case 'webhook.delete':
      return [`wh:${op.id}`];
    case 'guild.update':
      return setKeys('guild', op.set);
    case 'onboarding.set':
      return setKeys('onboarding', { enabled: op.enabled, mode: op.mode, defaultChannelIds: op.defaultChannelIds, prompts: op.prompts });
    case 'welcome-screen.set':
      return setKeys('welcome', { enabled: op.enabled, description: op.description, welcomeChannels: op.welcomeChannels });
    case 'message.edit':
    case 'message.pin':
    case 'message.unpin':
    case 'message.delete': {
      const messageId = sc.mode === 'plan' ? null : messageIdOf(op, sc);
      if (!messageId) return [];
      const base = `ch:${requireId(rc, op.channelId)}:msg:${messageId}`;
      if (op.op === 'message.delete') return [base];
      if (op.op !== 'message.edit') return [`${base}:pinned`];
      return [
        ...(op.content !== undefined || op.contentFile !== undefined ? [`${base}:content`] : []),
        ...(op.embeds !== undefined ? [`${base}:embeds`] : []),
      ];
    }
    default:
      return [];
  }
}

const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(`${b}:`) || b.startsWith(`${a}:`);

/** Bu anahtarı daha sonra değiştiren son adımın plan sırası; yoksa null. */
function supersededBy(sc: StepCtx, key: string): number | null {
  for (let i = sc.env.touches.length - 1; i >= 0; i--) {
    const t = sc.env.touches[i];
    if (!t || t.pos <= sc.pos) break;
    if (t.keys.some((k) => overlaps(k, key))) return t.index;
  }
  return null;
}

const REF_PATTERN = /^\$ref:[a-z0-9][a-z0-9_-]{0,40}$/;

function unresolvedRefs(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    if (REF_PATTERN.test(value)) out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) unresolvedRefs(v, out);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) unresolvedRefs(v, out);
  }
  return out;
}

function assemble(sc: StepCtx, facts: Fact[]): ValidationCheck {
  const expected: Record<string, unknown> = {};
  const actual: Record<string, unknown> = {};
  const notes: string[] = [];
  let ok = true;
  for (const f of facts) {
    const later = supersededBy(sc, f.key);
    if (later !== null) {
      notes.push(`${f.label}: ${later + 1}. adım bunu sonradan değiştirdi ya da sildi, son hâli o adımda kontrol edilir`);
      continue;
    }
    expected[f.field] = f.expected;
    actual[f.field] = f.actual;
    const refs = unresolvedRefs(f.expected);
    if (refs.length > 0) {
      ok = false;
      notes.push(`Referans çözülemedi: ${[...new Set(refs)].join(', ')} (oluşturma adımı başarısız olmuş ya da nesne bulunamamış olabilir)`);
      continue;
    }
    if (!f.ok) ok = false;
    if (f.note) notes.push(f.note);
  }
  if (facts.length === 0) notes.push('Karşılaştırılacak alan yok');
  return { index: sc.index, summary: sc.summary, ok, expected, actual, note: notes.length > 0 ? notes.join('; ') : null };
}

// ------------------------------------------------------------------ karşılaştırma yardımcıları

const same = (a: unknown, b: unknown): boolean => stableStringify(a) === stableStringify(b);

function show(value: unknown): string {
  if (value === null || value === undefined || value === '') return 'boş';
  if (typeof value === 'boolean') return value ? 'açık' : 'kapalı';
  if (typeof value === 'string') return `"${value}"`;
  if (typeof value === 'number' || typeof value === 'bigint') return value.toString();
  return JSON.stringify(value);
}

function fact(key: string, field: string, label: string, expected: unknown, actual: unknown, ok: boolean, note: string | null = null): Fact {
  return { key, field, label, expected, actual, ok, note };
}

function cmp(key: string, field: string, label: string, expected: unknown, actual: unknown, fmt: (v: unknown) => string = show): Fact {
  const ok = same(expected, actual);
  return fact(key, field, label, expected, actual, ok, ok ? null : `${label} farklı: beklenen ${fmt(expected)}, Discord'da ${fmt(actual)}`);
}

const findChannel = (snap: Snapshot, id: string): ChannelInfo | undefined => snap.channels.find((c) => c.id === id);

const channelLabel = (snap: Snapshot, id: string): string => (isRef(id) ? id : channelPath(snap, id));

const parentLabel = (snap: Snapshot, v: unknown): string => (typeof v === 'string' ? channelLabel(snap, v) : 'kategorisiz');

function roleLabel(snap: Snapshot, id: string): string {
  if (id === snap.guild.id) return '@everyone';
  if (isRef(id)) return id;
  const role = snap.roles.find((r) => r.id === id);
  return role ? `@${role.name}` : id;
}

function permList(bits: bigint): string {
  const names = bitsToNames(bits);
  return names.length > 0 ? names.map(labelOf).join(', ') : 'hiçbiri';
}

function missingChannel(id: string, field = 'exists'): Fact {
  return fact(`ch:${id}:exists`, field, 'Kanal', true, false, false, `Kanal bulunamadı (${id}); silinmiş olabilir`);
}

function missingRole(id: string, field = 'exists'): Fact {
  return fact(`role:${id}:exists`, field, 'Rol', true, false, false, `Rol bulunamadı (${id}); silinmiş olabilir`);
}

function notFoundCreated(sc: StepCtx, what: string): Fact {
  const note =
    sc.mode === 'applied'
      ? `${what} oluşturuldu görünüyor ama ID'si çalıştırma kaydında yok; varlığı kanıtlanamadı`
      : `${what} sunucuda bulunamadı (henüz oluşturulmamış ya da adı farklı)`;
  return fact(`new:${sc.pos}`, 'exists', what, true, false, false, note);
}

// ------------------------------------------------------------------ izin kayıtları

interface OwView {
  id: string;
  type: 'role' | 'member';
  allow: string;
  deny: string;
}

function ow1(o: DesiredOverwrite | PermissionOverwriteInfo): OwView {
  return { id: o.id, type: o.type, allow: parseBits(o.allow).toString(), deny: parseBits(o.deny).toString() };
}

/** Sıradan bağımsız karşılaştırma için kanonik, sıralı liste. */
function owList(list: readonly (DesiredOverwrite | PermissionOverwriteInfo)[]): OwView[] {
  return list.map(ow1).sort((a, b) => a.id.localeCompare(b.id) || a.type.localeCompare(b.type));
}

const targetLabel = (snap: Snapshot, o: { id: string; type: string }): string => (o.type === 'member' ? `üye ${o.id}` : roleLabel(snap, o.id));

function overwriteDiff(want: OwView, have: OwView): string {
  const kind = (t: string): string => (t === 'role' ? 'rol' : 'üye');
  const parts: string[] = [];
  if (want.type !== have.type) parts.push(`hedef türü beklenen ${kind(want.type)}, Discord'da ${kind(have.type)}`);
  if (want.allow !== have.allow) parts.push(`izin verilenler beklenen [${permList(parseBits(want.allow))}], Discord'da [${permList(parseBits(have.allow))}]`);
  if (want.deny !== have.deny) parts.push(`reddedilenler beklenen [${permList(parseBits(want.deny))}], Discord'da [${permList(parseBits(have.deny))}]`);
  return parts.join(', ');
}

function overwritesFact(
  snap: Snapshot,
  key: string,
  field: string,
  context: string,
  wanted: readonly (DesiredOverwrite | PermissionOverwriteInfo)[],
  present: readonly PermissionOverwriteInfo[],
): Fact {
  const want = owList(wanted);
  const have = owList(present);
  const ok = same(want, have);
  if (ok) return fact(key, field, 'İzinler', want, have, true);
  const problems: string[] = [];
  for (const w of want) {
    const h = have.find((x) => x.id === w.id);
    if (!h) problems.push(`${targetLabel(snap, w)} için izin kaydı yok`);
    else if (!same(w, h)) problems.push(`${targetLabel(snap, w)}: ${overwriteDiff(w, h)}`);
  }
  for (const h of have) if (!want.some((w) => w.id === h.id)) problems.push(`${targetLabel(snap, h)} için beklenmeyen izin kaydı var`);
  return fact(key, field, 'İzinler', want, have, false, `${context}: ${problems.join('; ')}`);
}

/** Kanal izinleri kategorisininkiyle birebir aynı mı (syncWithCategory / lockPermissions). */
function syncFact(snap: Snapshot, ch: ChannelInfo, parentId: string | null, field = 'overwrites'): Fact {
  const key = `ch:${ch.id}:ow`;
  const parent = parentId ? findChannel(snap, parentId) : undefined;
  if (!parent) {
    return fact(key, field, 'İzinler', 'kategoriyle aynı', null, false, 'Kategori bulunamadığı için izinlerin kategoriyle eşitlendiği doğrulanamadı');
  }
  return overwritesFact(snap, key, field, `İzinler ${parent.name} kategorisiyle aynı değil`, parent.permissionOverwrites, ch.permissionOverwrites);
}

// ------------------------------------------------------------------ kanal

const CHANNEL_LABELS: Record<keyof DesiredChannelFields, string> = {
  name: 'Kanal adı',
  topic: 'Konu',
  nsfw: 'Yaş sınırı (NSFW)',
  rateLimitPerUser: 'Yavaş mod (sn)',
  bitrate: 'Bit hızı',
  userLimit: 'Kullanıcı sınırı',
  parentId: 'Kategori',
  position: 'Konum',
};

function channelFieldFacts(snap: Snapshot, ch: ChannelInfo, d: DesiredChannelFields): Fact[] {
  const k = `ch:${ch.id}`;
  const L = CHANNEL_LABELS;
  const facts: Fact[] = [];
  if (d.name !== undefined) {
    const ok = ch.name === d.name;
    facts.push(fact(`${k}:name`, 'name', L.name, d.name, ch.name, ok, ok ? null : `Kanal adı farklı: beklenen "${d.name}", Discord'daki ad "${ch.name}"`));
  }
  if (d.topic !== undefined) facts.push(cmp(`${k}:topic`, 'topic', L.topic, d.topic || null, ch.topic || null));
  if (d.nsfw !== undefined) facts.push(cmp(`${k}:nsfw`, 'nsfw', L.nsfw, d.nsfw, ch.nsfw));
  if (d.rateLimitPerUser !== undefined) facts.push(cmp(`${k}:rateLimitPerUser`, 'rateLimitPerUser', L.rateLimitPerUser, d.rateLimitPerUser, ch.rateLimitPerUser ?? 0));
  if (d.bitrate !== undefined) facts.push(cmp(`${k}:bitrate`, 'bitrate', L.bitrate, d.bitrate, ch.bitrate));
  if (d.userLimit !== undefined) facts.push(cmp(`${k}:userLimit`, 'userLimit', L.userLimit, d.userLimit, ch.userLimit ?? 0));
  if (d.parentId !== undefined) facts.push(cmp(`${k}:parentId`, 'parentId', L.parentId, d.parentId, ch.parentId, (v) => parentLabel(snap, v)));
  if (d.position !== undefined) {
    const ok = ch.position === d.position;
    const note = ok
      ? null
      : `Konum farklı: beklenen ${d.position}, Discord'da ${ch.position} (Discord konumları yeniden numaralandırmış olabilir; sıralama için channel.positions daha güvenilir)`;
    facts.push(fact(`${k}:position`, 'position', L.position, d.position, ch.position, ok, note));
  }
  return facts;
}

function channelCreateFacts(op: Op<'channel.create'>, sc: StepCtx): Fact[] {
  const { snap, rc } = sc.env;
  const d = desiredChannelCreate(op, rc);
  const id = sc.env.located.get(sc.pos) ?? null;
  if (!id) return [notFoundCreated(sc, 'Kanal')];
  const ch = findChannel(snap, id);
  if (!ch) return [fact(`ch:${id}:exists`, 'exists', 'Kanal', true, false, false, `Oluşturulan kanal (${id}) sunucuda bulunamadı`)];
  const facts: Fact[] = [
    cmp(`ch:${id}:type`, 'type', 'Kanal türü', d.type, ch.type, (v) => (typeof v === 'number' ? typeName(v) : show(v))),
    ...channelFieldFacts(snap, ch, {
      name: d.name,
      parentId: d.parentId,
      // Plan konu belirtmediyse konu istenmemiştir: zaten var olan (noop) kanalın konusu hata sayılmaz.
      ...(op.topic !== undefined ? { topic: d.topic } : {}),
      ...(op.nsfw !== undefined ? { nsfw: d.nsfw } : {}),
      ...(d.rateLimitPerUser !== null ? { rateLimitPerUser: d.rateLimitPerUser } : {}),
      ...(d.bitrate !== null ? { bitrate: d.bitrate } : {}),
      ...(d.userLimit !== null ? { userLimit: d.userLimit } : {}),
    }),
  ];
  if (d.overwrites === 'sync') facts.push(syncFact(snap, ch, d.parentId));
  else if (d.overwrites) facts.push(overwritesFact(snap, `ch:${id}:ow`, 'overwrites', 'İzinler beklenen gibi değil', d.overwrites, ch.permissionOverwrites));
  // İzin belirtilmeden kategoride açılan kanal kategorinin izinlerini almalı; planlayıcı riski buna göre hesapladı
  // (gizli kategorideki yeni kanal gizli sayıldı). Yalnız yeni oluşturulan kanalda: noop kanalın izinlerini plan istemedi.
  else if (d.parentId && sc.mode === 'applied') facts.push(syncFact(snap, ch, d.parentId));
  return facts;
}

function channelUpdateFacts(op: Op<'channel.update'>, sc: StepCtx): Fact[] {
  const { snap, rc } = sc.env;
  const id = requireId(rc, op.id);
  const ch = findChannel(snap, id);
  if (!ch) return [missingChannel(id)];
  const d = desiredChannelFields(op, rc, ch.type);
  const facts = channelFieldFacts(snap, ch, d);
  // parentId yoksa kanal bulunduğu kategoriyle eşitlenir (yerinde eşitleme); bu da kanıtlanmalı.
  if (op.set.lockPermissions) facts.push(syncFact(snap, ch, d.parentId !== undefined ? d.parentId : ch.parentId));
  return facts;
}

function overwriteSetFacts(op: Op<'overwrite.set'>, sc: StepCtx): Fact[] {
  const { snap, rc } = sc.env;
  const channelId = requireId(rc, op.channelId);
  const want = ow1(desiredOverwrite(op, rc));
  const ch = findChannel(snap, channelId);
  if (!ch) return [missingChannel(channelId)];
  const found = ch.permissionOverwrites.find((o) => o.id === want.id);
  const have = found ? ow1(found) : null;
  const ok = have !== null && same(want, have);
  const where = channelPath(snap, channelId);
  const who = targetLabel(snap, want);
  const note = ok ? null : have ? `${who} izni beklenen gibi değil (${where}): ${overwriteDiff(want, have)}` : `${who} için izin kaydı yok (${where})`;
  return [fact(`ch:${channelId}:ow:${want.id}`, 'overwrite', 'İzin kaydı', want, have, ok, note)];
}

function overwriteDeleteFacts(op: Op<'overwrite.delete'>, sc: StepCtx): Fact[] {
  const { snap, rc } = sc.env;
  const channelId = requireId(rc, op.channelId);
  const target = resolveTarget(rc, op.target) ?? op.target;
  const ch = findChannel(snap, channelId);
  const found = ch?.permissionOverwrites.find((o) => o.id === target);
  const have = found ? ow1(found) : null;
  const note = !ch
    ? 'Kanal artık yok; izin kaydı da yok'
    : have
      ? `${targetLabel(snap, have)} için izin kaydı hâlâ duruyor (${channelPath(snap, channelId)})`
      : null;
  return [fact(`ch:${channelId}:ow:${target}`, 'overwrite', 'İzin kaydı', { id: target, exists: false }, have, have === null, note)];
}

// ------------------------------------------------------------------ sıralama

interface Placed {
  id: string;
  label: string;
  /** Yalnız aynı gruptaki öğelerin sırası anlamlıdır (kanallarda: aynı kategori ve aynı tür grubu). */
  group: string;
  want: number;
  have: number;
}

const channelGroup = (ch: ChannelInfo): string =>
  `${ch.parentId ?? '-'}:${isCategory(ch.type) ? 'kategori' : isVoiceLike(ch.type) ? 'ses' : 'metin'}`;

/**
 * Göreli sıra karşılaştırması. dir=1: küçük konum önce gelir (kanallar), dir=-1: büyük konum
 * üstte durur (roller). Eşit konumda Discord gibi küçük ID önce sayılır. Grubunda tek kalan
 * öğede kıyaslanacak komşu olmadığından mutlak konum karşılaştırılır.
 */
function orderFact(key: string, label: string, placed: readonly Placed[], dir: 1 | -1): Fact {
  const first = (a: Placed, b: Placed): boolean => dir * a.have < dir * b.have || (a.have === b.have && BigInt(a.id) < BigInt(b.id));
  const groups = new Map<string, Placed[]>();
  for (const p of placed) groups.set(p.group, [...(groups.get(p.group) ?? []), p]);
  const expected: { id: string; position: number }[] = [];
  const actual: { id: string; position: number }[] = [];
  const problems: string[] = [];
  let relative = false;
  for (const list of groups.values()) {
    const want = [...list].sort((a, b) => dir * (a.want - b.want));
    const have = [...list].sort((a, b) => (first(a, b) ? -1 : first(b, a) ? 1 : 0));
    expected.push(...want.map((p) => ({ id: p.id, position: p.want })));
    actual.push(...have.map((p) => ({ id: p.id, position: p.have })));
    if (list.length === 1) {
      for (const p of list) if (p.want !== p.have) problems.push(`${p.label}: konum beklenen ${p.want}, Discord'da ${p.have}`);
      continue;
    }
    relative = true;
    if (list.some((a) => list.some((b) => dir * a.want < dir * b.want && !first(a, b)))) {
      problems.push(`beklenen sıra ${want.map((p) => p.label).join(', ')}; Discord'daki sıra ${have.map((p) => p.label).join(', ')}`);
    }
  }
  const ok = problems.length === 0;
  const note = !ok
    ? `${label} beklenen gibi değil: ${problems.join('; ')}`
    : relative
      ? 'Discord konumları yeniden numaralandırabildiği için mutlak değerler değil, listelenen öğelerin göreli sırası karşılaştırıldı'
      : null;
  return fact(key, 'order', label, expected, actual, ok, note);
}

function channelPositionsFacts(op: Op<'channel.positions'>, sc: StepCtx): Fact[] {
  const { snap, rc } = sc.env;
  const facts: Fact[] = [];
  const placed: Placed[] = [];
  for (const item of op.items) {
    const id = requireId(rc, item.id);
    const ch = findChannel(snap, id);
    if (!ch) {
      facts.push(missingChannel(id, `${id}.exists`));
      continue;
    }
    const where = channelPath(snap, id);
    if (item.parentId !== undefined) {
      const parentId = resolveId(rc, item.parentId) ?? item.parentId;
      facts.push(cmp(`ch:${id}:parentId`, `${id}.parentId`, `${where} kategorisi`, parentId, ch.parentId, (v) => parentLabel(snap, v)));
      if (item.lockPermissions && parentId) facts.push(syncFact(snap, ch, parentId, `${id}.overwrites`));
    }
    if (supersededBy(sc, `ch:${id}:position`) === null) placed.push({ id, label: where, group: channelGroup(ch), want: item.position, have: ch.position });
  }
  facts.push(orderFact(`order:${sc.pos}`, 'Kanal sırası', placed, 1));
  return facts;
}

function rolePositionsFacts(op: Op<'role.positions'>, sc: StepCtx): Fact[] {
  const { snap, rc } = sc.env;
  const facts: Fact[] = [];
  const placed: Placed[] = [];
  for (const item of op.items) {
    const id = requireId(rc, item.id);
    const role = snap.roles.find((r) => r.id === id);
    if (!role) {
      facts.push(missingRole(id, `${id}.exists`));
      continue;
    }
    if (supersededBy(sc, `role:${id}:position`) === null) placed.push({ id, label: `@${role.name}`, group: 'roller', want: item.position, have: role.position });
  }
  facts.push(orderFact(`order:${sc.pos}`, 'Rol sırası', placed, -1));
  return facts;
}

// ------------------------------------------------------------------ rol

function permissionsFact(k: string, expected: string, actual: string): Fact {
  const want = parseBits(expected);
  const have = parseBits(actual);
  if (want === have) return fact(`${k}:permissions`, 'permissions', 'Rol yetkileri', want.toString(), have.toString(), true);
  const { added: missing, removed: extra } = diffBits(have, want);
  const parts = [...(missing !== 0n ? [`eksik: ${permList(missing)}`] : []), ...(extra !== 0n ? [`fazla: ${permList(extra)}`] : [])];
  return fact(`${k}:permissions`, 'permissions', 'Rol yetkileri', want.toString(), have.toString(), false, `Rol yetkileri farklı (${parts.join('; ')})`);
}

/** foldedName: zaten var sayılan role.create; ad, planlayıcı gibi harf farkı gözetilmeden karşılaştırılır. */
function roleFacts(role: RoleInfo, d: DesiredRoleFields, foldedName = false): Fact[] {
  const k = `role:${role.id}`;
  const facts: Fact[] = [];
  if (d.name !== undefined) {
    if (foldedName) {
      const ok = roleNameKey(d.name) === roleNameKey(role.name);
      facts.push(fact(`${k}:name`, 'name', 'Rol adı', d.name, role.name, ok, ok ? null : `Rol adı farklı: beklenen ${show(d.name)}, Discord'da ${show(role.name)}`));
    } else {
      facts.push(cmp(`${k}:name`, 'name', 'Rol adı', d.name, role.name));
    }
  }
  if (d.colorHex !== undefined) facts.push(cmp(`${k}:colorHex`, 'colorHex', 'Rol rengi', d.colorHex.toLowerCase(), role.colorHex.toLowerCase()));
  if (d.hoist !== undefined) facts.push(cmp(`${k}:hoist`, 'hoist', 'Üyeleri ayrı gösterme', d.hoist, role.hoist));
  if (d.mentionable !== undefined) facts.push(cmp(`${k}:mentionable`, 'mentionable', 'Herkesin bahsedebilmesi', d.mentionable, role.mentionable));
  if (d.permissions !== undefined) facts.push(permissionsFact(k, d.permissions, role.permissions));
  if (d.unicodeEmoji !== undefined) facts.push(cmp(`${k}:unicodeEmoji`, 'unicodeEmoji', 'Rol emojisi', d.unicodeEmoji, role.unicodeEmoji));
  return facts;
}

// ------------------------------------------------------------------ webhook

function webhooksUnreadable(id: string): Fact {
  return fact(`wh:${id}:exists`, 'exists', 'Webhook', 'okunabilir liste', null, false, "Webhook listesi okunamadı (Webhook'ları Yönet yetkisi eksik olabilir)");
}

function webhookFacts(op: Op<'webhook.create'> | Op<'webhook.update'>, sc: StepCtx): Fact[] {
  const { snap, rc } = sc.env;
  const id = op.op === 'webhook.create' ? (sc.env.located.get(sc.pos) ?? null) : op.id;
  if (!snap.webhooks) return [webhooksUnreadable(id ?? `yeni-${sc.pos}`)];
  if (!id) return [notFoundCreated(sc, 'Webhook')];
  const hook = snap.webhooks.find((w) => w.id === id);
  if (!hook) return [fact(`wh:${id}:exists`, 'exists', 'Webhook', true, false, false, `Webhook bulunamadı (${id})`)];
  const want = op.op === 'webhook.create' ? { name: op.name, channelId: op.channelId } : op.set;
  const facts: Fact[] = [];
  if (want.name !== undefined) facts.push(cmp(`wh:${id}:name`, 'name', 'Webhook adı', want.name, hook.name));
  if (want.channelId !== undefined) {
    const channelId = resolveId(rc, want.channelId) ?? want.channelId;
    facts.push(cmp(`wh:${id}:channelId`, 'channelId', 'Webhook kanalı', channelId, hook.channelId, (v) => (typeof v === 'string' ? channelLabel(snap, v) : 'yok')));
  }
  return facts;
}

// ------------------------------------------------------------------ sunucu, onboarding, karşılama ekranı

const GUILD_LABELS: Record<keyof DesiredGuildFields, string> = {
  name: 'Sunucu adı',
  description: 'Sunucu açıklaması',
  systemChannelId: 'Sistem mesajları kanalı',
  systemChannelFlags: 'Sistem mesajı ayarları',
  rulesChannelId: 'Kurallar kanalı',
  publicUpdatesChannelId: 'Topluluk güncellemeleri kanalı',
  safetyAlertsChannelId: 'Güvenlik uyarıları kanalı',
  afkChannelId: 'AFK kanalı',
  afkTimeout: 'AFK zaman aşımı (sn)',
  verificationLevel: 'Doğrulama seviyesi',
  explicitContentFilter: 'Hassas içerik filtresi',
  defaultMessageNotifications: 'Varsayılan bildirim ayarı',
  preferredLocale: 'Tercih edilen dil',
  features: 'Sunucu özellikleri',
};

/** Discord'un API ile açılıp kapatılabilen özellikleri; listede yoksa kapalı olmaları beklenir. */
const MUTABLE_FEATURES = ['COMMUNITY', 'DISCOVERABLE', 'INVITES_DISABLED', 'RAID_ALERTS_DISABLED'];

function featuresFact(want: readonly string[], have: readonly string[]): Fact {
  const missing = want.filter((f) => !have.includes(f));
  const stillOn = MUTABLE_FEATURES.filter((f) => !want.includes(f) && have.includes(f));
  const extra = have.filter((f) => !want.includes(f) && !MUTABLE_FEATURES.includes(f));
  const notes: string[] = [];
  if (missing.length > 0) notes.push(`istenen özellik açık değil: ${missing.join(', ')}`);
  if (stillOn.length > 0) notes.push(`planda olmayan değiştirilebilir özellik hâlâ açık: ${stillOn.join(', ')}`);
  if (extra.length > 0) notes.push(`Discord'un kendi eklediği, plandan değiştirilemeyen özellikler de var (sorun değil): ${extra.join(', ')}`);
  return fact('guild:features', 'features', GUILD_LABELS.features, [...want], [...have], missing.length === 0 && stillOn.length === 0, notes.length > 0 ? `Sunucu özellikleri: ${notes.join('; ')}` : null);
}

function guildFacts(op: Op<'guild.update'>, sc: StepCtx): Fact[] {
  const { snap, rc } = sc.env;
  const d = desiredGuildFields(op, rc);
  const facts: Fact[] = [];
  for (const field of Object.keys(d) as (keyof DesiredGuildFields)[]) {
    if (field === 'features') {
      facts.push(featuresFact(d.features ?? [], snap.guild.features));
      continue;
    }
    const norm = (v: unknown): unknown => (field === 'description' ? v || null : v);
    const fmt = field.endsWith('ChannelId') ? (v: unknown): string => (typeof v === 'string' ? channelLabel(snap, v) : 'yok') : show;
    facts.push(cmp(`guild:${field}`, field, GUILD_LABELS[field], norm(d[field]), norm(snap.guild[field]), fmt));
  }
  return facts;
}

const PROMPT_TYPES = { 'multiple-choice': 0, dropdown: 1 } as const;

function onboardingFacts(op: Op<'onboarding.set'>, sc: StepCtx): Fact[] {
  const { snap, rc } = sc.env;
  const o = snap.onboarding;
  if (!o) return [fact('onboarding:read', 'onboarding', 'Onboarding', 'okunabilir', null, false, 'Onboarding ayarları okunamadı')];
  const ids = (list: readonly string[]): string[] => list.map((id) => resolveId(rc, id) ?? id).sort();
  const facts: Fact[] = [];
  if (op.enabled !== undefined) facts.push(cmp('onboarding:enabled', 'enabled', 'Onboarding', op.enabled, o.enabled));
  if (op.mode !== undefined) facts.push(cmp('onboarding:mode', 'mode', 'Onboarding modu', op.mode, o.mode));
  if (op.defaultChannelIds) {
    const fmt = (v: unknown): string => (Array.isArray(v) && v.length > 0 ? v.map((id) => (typeof id === 'string' ? channelLabel(snap, id) : show(id))).join(', ') : 'boş');
    facts.push(cmp('onboarding:defaultChannelIds', 'defaultChannelIds', 'Onboarding varsayılan kanalları', ids(op.defaultChannelIds), [...o.defaultChannelIds].sort(), fmt));
  }
  if (op.prompts) {
    const want = op.prompts.map((p) => ({
      title: p.title,
      type: PROMPT_TYPES[p.type],
      singleSelect: p.singleSelect,
      required: p.required,
      inOnboarding: p.inOnboarding,
      options: p.options.map((x) => ({ title: x.title, roleIds: ids(x.roleIds), channelIds: ids(x.channelIds) })),
    }));
    const have = o.prompts.map((p) => ({
      title: p.title,
      type: p.type,
      singleSelect: p.singleSelect,
      required: p.required,
      inOnboarding: p.inOnboarding,
      options: p.options.map((x) => ({ title: x.title, roleIds: [...x.roleIds].sort(), channelIds: [...x.channelIds].sort() })),
    }));
    const ok = same(want, have);
    const note = ok
      ? null
      : want.length !== have.length
        ? `Onboarding soru sayısı farklı: beklenen ${want.length}, Discord'da ${have.length}`
        : `Onboarding soruları beklenen gibi değil: ${want
            .filter((p, i) => !same(p, have[i]))
            .map((p) => `"${p.title}"`)
            .join(', ')}`;
    facts.push(fact('onboarding:prompts', 'prompts', 'Onboarding soruları', want, have, ok, note));
  }
  return facts;
}

function welcomeFacts(op: Op<'welcome-screen.set'>, sc: StepCtx): Fact[] {
  const { snap, rc } = sc.env;
  const facts: Fact[] = [];
  if (op.enabled !== undefined) {
    // Discord açık karşılama ekranını WELCOME_SCREEN_ENABLED özelliğiyle bildirir.
    facts.push(cmp('welcome:enabled', 'enabled', 'Karşılama ekranı', op.enabled, snap.guild.features.includes('WELCOME_SCREEN_ENABLED')));
  }
  if (op.description === undefined && op.welcomeChannels === undefined) return facts;
  const w = snap.welcomeScreen;
  if (!w) {
    facts.push(fact('welcome:read', 'welcomeScreen', 'Karşılama ekranı', 'okunabilir', null, false, 'Karşılama ekranı okunamadı (sunucu Topluluk değil ya da yetki eksik)'));
    return facts;
  }
  if (op.description !== undefined) facts.push(cmp('welcome:description', 'description', 'Karşılama açıklaması', op.description || null, w.description || null));
  if (op.welcomeChannels) {
    // Emoji yalnız planda belirtildiyse karşılaştırılır (Discord özel emojide adı kendisi doldurur).
    const want = op.welcomeChannels.map((c) => ({
      channelId: resolveId(rc, c.channelId) ?? c.channelId,
      description: c.description,
      ...(c.emojiId !== undefined ? { emojiId: c.emojiId } : {}),
      ...(c.emojiName !== undefined ? { emojiName: c.emojiName } : {}),
    }));
    const have = w.welcomeChannels.map((c, i) => {
      const ref = want[i];
      return {
        channelId: c.channelId,
        description: c.description,
        ...(ref && 'emojiId' in ref ? { emojiId: c.emojiId } : {}),
        ...(ref && 'emojiName' in ref ? { emojiName: c.emojiName } : {}),
      };
    });
    const fmt = (v: unknown): string =>
      Array.isArray(v) && v.length > 0
        ? (v as { channelId: string; description: string }[]).map((c) => `${channelLabel(snap, c.channelId)} ("${c.description}")`).join(', ')
        : 'boş';
    facts.push(cmp('welcome:welcomeChannels', 'welcomeChannels', 'Karşılama kanalları', want, have, fmt));
  }
  return facts;
}

function syncFacts(op: SyncOp, sc: StepCtx): Fact[] {
  const { snap, rc } = sc.env;
  switch (op.op) {
    case 'channel.create':
      return channelCreateFacts(op, sc);
    case 'channel.update':
      return channelUpdateFacts(op, sc);
    case 'channel.delete': {
      const ch = findChannel(snap, op.id);
      return [fact(`ch:${op.id}:exists`, 'exists', 'Kanal', false, Boolean(ch), !ch, ch ? `Kanal hâlâ duruyor: ${channelPath(snap, op.id)}` : null)];
    }
    case 'overwrite.set':
      return overwriteSetFacts(op, sc);
    case 'overwrite.delete':
      return overwriteDeleteFacts(op, sc);
    case 'channel.positions':
      return channelPositionsFacts(op, sc);
    case 'role.create':
    case 'role.update': {
      const d = desiredRoleFields(op);
      const id = op.op === 'role.create' ? (sc.env.located.get(sc.pos) ?? null) : requireId(rc, op.id);
      if (!id) return [notFoundCreated(sc, 'Rol')];
      const role = snap.roles.find((r) => r.id === id);
      return role ? roleFacts(role, d, op.op === 'role.create' && sc.mode !== 'applied') : [missingRole(id)];
    }
    case 'role.delete': {
      const role = snap.roles.find((r) => r.id === op.id);
      return [fact(`role:${op.id}:exists`, 'exists', 'Rol', false, Boolean(role), !role, role ? `Rol hâlâ duruyor: @${role.name}` : null)];
    }
    case 'role.positions':
      return rolePositionsFacts(op, sc);
    case 'webhook.create':
    case 'webhook.update':
      return webhookFacts(op, sc);
    case 'webhook.delete': {
      if (!snap.webhooks) return [webhooksUnreadable(op.id)];
      const hook = snap.webhooks.find((w) => w.id === op.id);
      return [fact(`wh:${op.id}:exists`, 'exists', 'Webhook', false, Boolean(hook), !hook, hook ? `Webhook hâlâ duruyor: ${hook.name ?? op.id}` : null)];
    }
    case 'guild.update':
      return guildFacts(op, sc);
    case 'onboarding.set':
      return onboardingFacts(op, sc);
    case 'welcome-screen.set':
      return welcomeFacts(op, sc);
  }
}

// ------------------------------------------------------------------ mesaj

function snowflakeIn(value: unknown, ...keys: string[]): string | null {
  if (!value || typeof value !== 'object') return null;
  for (const key of keys) {
    const v = (value as Record<string, unknown>)[key];
    if (typeof v === 'string' && /^\d{17,20}$/.test(v)) return v;
  }
  return null;
}

/**
 * Adımın ilgilendiği mesajın ID'si. Gönderimde: createdId (ya da API yanıtı); zaten gönderilmiş
 * (noop) mesajda kayıt defteri. Diğerlerinde: plandaki messageId, kayıt defteri, adımın önceki hâli.
 */
function messageIdOf(op: MessageOp, sc: StepCtx): string | null {
  const { step, mode } = sc;
  const registry = sc.env.registry;
  if (op.op === 'message.send') {
    return step?.createdId ?? snowflakeIn(step?.after, 'id') ?? (mode === 'noop' ? (registry?.get(op.key)?.messageId ?? null) : null);
  }
  const key = op.op === 'message.unpin' ? undefined : op.key;
  return op.messageId ?? (key ? registry?.get(key)?.messageId : undefined) ?? snowflakeIn(step?.before, 'messageId', 'id');
}

function notCheckedFact(sc: StepCtx): Fact {
  return fact(
    `plan:${sc.pos}`,
    'message',
    'Mesaj',
    null,
    null,
    false,
    "Mesaj işlemleri plan modunda kontrol edilmez: mesaj ID'si ve içeriği yalnız bir çalıştırma kaydıyla (runId) doğrulanabilir",
  );
}

function pinFact(base: string, want: boolean, have: boolean): Fact {
  const ok = want === have;
  return fact(`${base}:pinned`, 'pinned', 'Sabitleme', want, have, ok, ok ? null : want ? 'Mesaj sabitlenmemiş' : 'Mesaj hâlâ sabitli');
}

function contentFacts(op: Op<'message.send'> | Op<'message.edit'>, base: string, msg: APIMessage, contents: Record<string, string>): Fact[] {
  const files = [op.contentFile, ...(op.embeds ?? []).map((e) => e.descriptionFile)].filter((f): f is string => typeof f === 'string');
  const missing = files.filter((f) => contents[f] === undefined);
  if (missing.length > 0) {
    return [fact(`${base}:content`, 'content', 'Mesaj içeriği', { files: missing }, null, false, `İçerik dosyası yüklenmediği için içerik karşılaştırılamadı: ${missing.join(', ')}`)];
  }
  const body = messageBody(op, contents);
  const want = normalizeMessage(body);
  const have = normalizeMessage(msg);
  // Düzenlemede yalnız gönderilen alanlar değişir; gönderimde mesajın tamamı karşılaştırılır.
  const full = op.op === 'message.send';
  const facts: Fact[] = [];
  if (full || body.content !== undefined) {
    let i = 0;
    while (i < want.content.length && i < have.content.length && want.content[i] === have.content[i]) i++;
    const ok = want.content === have.content;
    const note = ok ? null : `Mesaj içeriği farklı: beklenen ${want.content.length} karakter, Discord'da ${have.content.length} karakter (ilk fark ${i + 1}. karakterde)`;
    facts.push(fact(`${base}:content`, 'content', 'Mesaj içeriği', want.content, have.content, ok, note));
  }
  if (full || body.embeds !== undefined) {
    const ok = same(want.embeds, have.embeds);
    const note = ok ? null : `Embed içeriği farklı (beklenen ${want.embeds.length} embed, Discord'da ${have.embeds.length})`;
    facts.push(fact(`${base}:embeds`, 'embeds', 'Embed içeriği', want.embeds, have.embeds, ok, note));
  }
  return facts;
}

function registryFact(base: string, key: string, channelId: string, messageId: string, registry: MessageRegistry | null): Fact {
  const entry = registry?.get(key);
  const want = { key, channelId, messageId };
  const have = entry ? { key: entry.key, channelId: entry.channelId, messageId: entry.messageId } : null;
  const ok = same(want, have);
  const note = ok
    ? null
    : entry
      ? `Kayıt defterindeki "${key}" başka bir mesajı gösteriyor (${entry.channelId}/${entry.messageId})`
      : `Kayıt defterinde "${key}" yok; plan yeniden uygulanırsa mesaj ikinci kez gönderilebilir`;
  return fact(`${base}:registry`, 'registry', 'Kayıt defteri', want, have, ok, note);
}

async function messageFacts(op: MessageOp, sc: StepCtx): Promise<Fact[]> {
  const { snap, rc, api, registry } = sc.env;
  if (!api) return [notCheckedFact(sc)];
  const channelId = requireId(rc, op.channelId);
  const messageId = messageIdOf(op, sc);
  if (!messageId) {
    return [fact(`msg:${sc.pos}`, 'messageId', 'Mesaj', 'bilinen bir mesaj ID', null, false, "Mesaj ID'si belirlenemedi (çalıştırma kaydında ve kayıt defterinde yok)")];
  }
  const base = `ch:${channelId}:msg:${messageId}`;
  const existsKey = `${base}:exists`;
  // Mesaj (ya da kanalı) sonraki bir adımda silindiyse okumaya gerek yok; not assemble'da yazılır.
  if (supersededBy(sc, existsKey) !== null) return [fact(existsKey, 'exists', 'Mesaj', null, null, true)];

  let msg: APIMessage | null = null;
  let channelGone = false;
  try {
    msg = await api.getMessage(channelId, messageId);
  } catch (err) {
    if (isDiscordError(err, 10003)) channelGone = true;
    else if (!isDiscordError(err, 10008)) throw err;
  }

  if (op.op === 'message.delete') {
    const note = msg ? `Mesaj hâlâ duruyor (${channelPath(snap, channelId)})` : channelGone ? 'Kanal da silinmiş; mesaj yok' : null;
    return [fact(existsKey, 'exists', 'Mesaj', false, msg !== null, msg === null, note)];
  }
  if (!msg) {
    const note = channelGone ? `Kanal bulunamadı (${channelId}); mesaj da yok` : `Mesaj bulunamadı (${messageId}, ${channelPath(snap, channelId)})`;
    return [fact(existsKey, 'exists', 'Mesaj', true, false, false, note)];
  }
  if (op.op === 'message.pin' || op.op === 'message.unpin') return [pinFact(base, op.op === 'message.pin', msg.pinned)];

  const self = msg.author.id === snap.bot.userId;
  const facts: Fact[] = [fact(`${base}:author`, 'authorIsSelf', 'Mesaj yazarı', true, self, self, self ? null : 'Mesajın yazarı bot değil; içerik karşılaştırılmadı')];
  if (!self) return facts;
  facts.push(...contentFacts(op, base, msg, rc.contents));
  if (op.op === 'message.send') {
    if (op.pin) facts.push(pinFact(base, true, msg.pinned));
    facts.push(registryFact(base, op.key, channelId, messageId, registry));
  }
  return facts;
}

// ------------------------------------------------------------------ plan modu özetleri

const OP_TR: Record<Operation['op'], string> = {
  'channel.create': 'Kanal oluştur',
  'channel.update': 'Kanal güncelle',
  'channel.delete': 'Kanal sil',
  'overwrite.set': 'Kanal izni ayarla',
  'overwrite.delete': 'Kanal iznini kaldır',
  'channel.positions': 'Kanal sırasını değiştir',
  'role.create': 'Rol oluştur',
  'role.update': 'Rol güncelle',
  'role.delete': 'Rol sil',
  'role.positions': 'Rol sırasını değiştir',
  'message.send': 'Mesaj gönder',
  'message.edit': 'Mesaj düzenle',
  'message.pin': 'Mesaj sabitle',
  'message.unpin': 'Mesaj sabitini kaldır',
  'message.delete': 'Mesaj sil',
  'webhook.create': 'Webhook oluştur',
  'webhook.update': 'Webhook güncelle',
  'webhook.delete': 'Webhook sil',
  'guild.update': 'Sunucu ayarlarını güncelle',
  'onboarding.set': 'Onboarding ayarla',
  'welcome-screen.set': 'Karşılama ekranını ayarla',
};

function planSummary(op: Operation, snap: Snapshot): string {
  const verb = OP_TR[op.op];
  const ch = (id: string): string => channelLabel(snap, id);
  const hook = (id: string): string => snap.webhooks?.find((w) => w.id === id)?.name ?? id;
  switch (op.op) {
    case 'channel.create':
      return `${verb}: ${op.name}`;
    case 'channel.update':
    case 'channel.delete':
      return `${verb}: ${ch(op.id)}`;
    case 'overwrite.set':
    case 'overwrite.delete':
      return `${verb}: ${ch(op.channelId)} / ${op.target === '@everyone' ? '@everyone' : roleLabel(snap, op.target)}`;
    case 'channel.positions':
    case 'role.positions':
      return `${verb} (${op.items.length} öğe)`;
    case 'role.create':
      return `${verb}: @${op.name}`;
    case 'role.update':
    case 'role.delete':
      return `${verb}: ${roleLabel(snap, op.id)}`;
    case 'webhook.create':
      return `${verb}: ${op.name} (${ch(op.channelId)})`;
    case 'webhook.update':
    case 'webhook.delete':
      return `${verb}: ${hook(op.id)}`;
    case 'message.send':
      return `${verb}: ${op.key} (${ch(op.channelId)})`;
    case 'message.unpin':
      return `${verb}: ${op.messageId} (${ch(op.channelId)})`;
    case 'message.edit':
    case 'message.pin':
    case 'message.delete':
      return `${verb}: ${op.key ?? op.messageId ?? '?'} (${ch(op.channelId)})`;
    default:
      return verb;
  }
}
